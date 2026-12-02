/**
 * Starting, resuming and stopping runs from the dashboard, and adding tasks to them.
 *
 * Off unless `serve --allow-launch` (or OCTOSWARM_ALLOW_LAUNCH=1): these endpoints start processes
 * that spend money and run code. When on, every request must
 *  - be addressed to a loopback name (no DNS rebinding) and, from a browser, come from this
 *    server's own page (Origin and Sec-Fetch-Site checks against CSRF);
 *  - carry the per-server token: the session cookie set by the one-time sign-in link or by
 *    POST /api/auth, or `Authorization: Bearer <token>` for scripts;
 *  - name a repository inside a served root (`--root`, `--launch-root`) or a served project.
 *
 * A run starts exactly as `octoswarm run` does, because it is `octoswarm run`: a detached child
 * process of the same CLI, with the goal and the chosen settings in files under
 * `.octoswarm/launches/<id>/`. It outlives the server, and `octoswarm resume` (by hand or from a
 * supervisor) picks up the same settings from the run's manifest. Who started it goes into the
 * run's events. Env and key values never leave the server: settings come back as model names and
 * gate commands only, and output tails are redacted.
 *
 *   GET  /auth?code=...                 one-time sign-in link printed by serve; sets the cookie
 *   POST /api/auth                      { token } -> sets the cookie
 *   POST /api/auth/signout
 *   GET  /api/launch/projects           folders a run can start in
 *   GET  /api/launch/repo?path=         a folder's settings, suggested gates, models, goal files
 *   GET  /api/launch/file?path=&file=   a goal file's text
 *   POST /api/launch                    start a run
 *   POST /api/projects/:id/runs/:run/(stop|resume|tasks)
 */
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { hostname, userInfo } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { resolveCommand } from "../agents/binaries.js";
import { KNOWN_MODELS } from "../catalog/catalog.js";
import { CONFIG_FILENAMES, ConfigError, DEFAULT_COMMANDS, DEFAULT_CONFIG, mergeConfig, type Config } from "../config/config.js";
import { loadDotenv } from "../config/env.js";
import { suggestGates } from "../config/suggest-gates.js";
import { readEvents } from "../events/log.js";
import { PLANNER_TARGET, type LaunchActor, type TaskRequest } from "../events/types.js";
import { currentBranch, excludePatterns, git, isClean, repoRoot } from "../git/git.js";
import { logger } from "../log.js";
import { PRODUCT_NAME, STATE_DIR } from "../name.js";
import { foldEvents } from "../state/run-state.js";
import { readManifest, runIsLive, runPaths, runsDir } from "../state/run-store.js";
import { submitStop, waitForStopTaken } from "../steering/control.js";
import { SteerError, submitSteer } from "../steering/inbox.js";

export interface LaunchSettings {
  enabled: boolean;
  /** Folders runs may start in, besides served projects: `--root` and `--launch-root` dirs. */
  roots: string[];
  /** The CLI script to run (`process.argv[1]` of serve). */
  cli: string;
  /** Served projects: their folders are allowed too, and a new run's project is added. */
  projects?: { paths(): string[]; addPath(path: string): string | undefined };
}

export const SESSION_COOKIE = `${PRODUCT_NAME}_session`;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_GOAL_BYTES = 1024 * 1024;
const MAX_GATES = 20;
const MAX_WORKERS = 12;
const RUNNER = /^[a-z][a-z-]*:[^\s:][^\s]*$/;
const START_TIMEOUT_MS = 60_000;
const STOP_TAKEN_MS = 5_000;
const LOG_TAIL_BYTES = 4_000;
const GOAL_FILE_SKIP = new Set(["node_modules", "dist", "build", "out", "vendor", "target", "coverage"]);
const SECRET_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH/i;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(body));
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

function hostOnly(host: string): string {
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : (host.split(":")[0] ?? "");
}

function loopbackHost(req: IncomingMessage): boolean {
  const host = req.headers.host;
  return host !== undefined && LOOPBACK.has(hostOnly(host));
}

function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) out[part.slice(0, index).trim()] = part.slice(index + 1).trim();
  }
  return out;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        resolveBody(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function realpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function inside(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : `${parent}${sep}`);
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new HttpError(400, `${field} is longer than ${max} characters`);
  return trimmed || undefined;
}

function stringList(value: unknown, field: string, max: number): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new HttpError(400, `${field} must be a list of strings`);
  const list = (value as string[]).map((item) => item.trim()).filter(Boolean);
  if (list.length > max) throw new HttpError(400, `${field} has more than ${max} entries`);
  for (const item of list) if (item.length > 2000) throw new HttpError(400, `${field} has an entry longer than 2000 characters`);
  return list;
}

function deepMerge(base: Record<string, unknown>, over: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = out[key];
    out[key] = isObject(current) && isObject(value) ? deepMerge(current, value) : value;
  }
  return out;
}

/** The repo's config file as written (not merged with defaults), and where it is. */
function rawConfig(repo: string): { raw: Record<string, unknown>; path?: string } {
  for (const name of CONFIG_FILENAMES) {
    const path = join(repo, name);
    if (!existsSync(path)) continue;
    try {
      const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (isObject(raw)) return { raw, path };
    } catch (error) {
      throw new HttpError(400, `Invalid JSON in ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { raw: {} };
}

function gateText(gate: Config["gates"][number]): string {
  return gate.type === "has-commits" ? "has-commits" : gate.run;
}

/** Secret values the server knows of (its env and the repo's .env), to strip from anything it returns. */
function secretValues(repo?: string): string[] {
  const values = new Set<string>();
  const add = (env: Record<string, string | undefined>): void => {
    for (const [name, value] of Object.entries(env)) if (value && value.length >= 6 && SECRET_NAME.test(name)) values.add(value);
  };
  add(process.env);
  if (repo) {
    try {
      add(loadDotenv(join(repo, ".env")));
    } catch {
      // An unreadable .env has nothing to redact.
    }
  }
  return [...values].sort((a, b) => b.length - a.length);
}

export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join("[redacted]");
  return out.replace(/\b(sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,})/g, "[redacted]");
}

function tail(path: string, secrets: readonly string[]): string {
  if (!existsSync(path)) return "";
  const text = readFileSync(path, "utf8");
  return redact(text.slice(-LOG_TAIL_BYTES), secrets).trim();
}

function newLaunchId(): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

/** Text files a goal might live in (prompt .md files and the like), nearest first. */
function goalFiles(repo: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (found.length >= 200 || depth > 3) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const name of names) {
      if (name.startsWith(".") || GOAL_FILE_SKIP.has(name)) continue;
      const path = join(dir, name);
      let stats;
      try {
        stats = statSync(path);
      } catch {
        continue;
      }
      if (stats.isDirectory()) subdirs.push(path);
      else if (/\.(md|markdown|txt)$/i.test(name) && stats.size <= MAX_GOAL_BYTES && found.length < 200) found.push(relative(repo, path));
    }
    for (const sub of subdirs) walk(sub, depth + 1);
  };
  walk(repo, 0);
  return found;
}

/** Models the form offers: known ones per backend, those that passed a probe recently, and the repo's own. */
function modelChoices(config: Config): { backend: string; installed: boolean; models: { model: string; verified: boolean }[] }[] {
  const verified = new Set<string>();
  const cache = join(process.env.OCTOSWARM_HOME ?? join(userInfo().homedir, `.${PRODUCT_NAME}`), "probe-cache.json");
  try {
    const entries = JSON.parse(readFileSync(cache, "utf8")) as Record<string, number>;
    for (const key of Object.keys(entries)) {
      const match = /^([a-z-]+)@[^:]*:(.+)$/.exec(key);
      if (match) verified.add(`${match[1]}:${match[2]}`);
    }
  } catch {
    // No probe cache yet.
  }
  const byBackend = new Map<string, Set<string>>();
  const add = (backend: string, model: string): void => {
    if (!byBackend.has(backend)) byBackend.set(backend, new Set());
    byBackend.get(backend)?.add(model);
  };
  for (const [backend, models] of Object.entries(KNOWN_MODELS)) for (const model of models) add(backend, model);
  for (const runner of verified) add(runner.slice(0, runner.indexOf(":")), runner.slice(runner.indexOf(":") + 1));
  for (const role of Object.values(config.roles)) add(role.backend, role.model);
  return [...byBackend.entries()].map(([backend, models]) => ({
    backend,
    installed: resolveCommand(config.backends[backend]?.command ?? DEFAULT_COMMANDS[backend] ?? backend, { PATH: process.env.PATH ?? "" }) !== undefined,
    models: [...models].map((model) => ({ model, verified: verified.has(`${backend}:${model}`) })),
  }));
}

export interface LaunchRequest {
  path: string;
  goal?: string;
  goalFile?: string;
  title?: string;
  planner?: string;
  workers?: { model: string; description?: string }[];
  gates?: string[];
  completionGates?: string[];
  overrides?: Record<string, unknown>;
}

export class Launcher {
  /** Signs in browsers (pasted into the dashboard) and scripts (Bearer). Printed by serve. */
  readonly token = randomBytes(24).toString("hex");
  private code?: string = randomBytes(16).toString("hex");
  private readonly sessions = new Set<string>();

  constructor(private readonly settings: LaunchSettings) {}

  get enabled(): boolean {
    return this.settings.enabled;
  }

  /** The one-time sign-in path printed by serve; empty once used. */
  signInPath(): string | undefined {
    return this.code ? `/auth?code=${this.code}` : undefined;
  }

  info(req: IncomingMessage): { enabled: boolean; signedIn: boolean } {
    return { enabled: this.settings.enabled, signedIn: this.settings.enabled && loopbackHost(req) && this.authenticated(req) };
  }

  handles(path: string): boolean {
    return path === "/auth" || path.startsWith("/api/auth") || path === "/api/launch" || path.startsWith("/api/launch/");
  }

  private authenticated(req: IncomingMessage): boolean {
    const auth = req.headers.authorization;
    if (typeof auth === "string" && auth.startsWith("Bearer ") && safeEqual(auth.slice(7).trim(), this.token)) return true;
    const session = cookies(req)[SESSION_COOKIE];
    return session !== undefined && this.sessions.has(session);
  }

  private newSession(): string {
    const session = randomBytes(24).toString("hex");
    this.sessions.add(session);
    return session;
  }

  private sessionCookie(session: string): string {
    return `${SESSION_COOKIE}=${session}; Path=/; HttpOnly; SameSite=Strict`;
  }

  /** Browser and transport checks every launch request passes, signed in or not. */
  private checkRequest(req: IncomingMessage, post: boolean): void {
    if (!this.settings.enabled) throw new HttpError(403, `Starting runs from the dashboard is off. Start it with \`${PRODUCT_NAME} serve --allow-launch\`.`);
    if (!loopbackHost(req)) throw new HttpError(403, "Open the dashboard at 127.0.0.1 or localhost to start runs.");
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let same = false;
      try {
        const url = new URL(origin);
        same = url.protocol === "http:" && url.host === req.headers.host;
      } catch {
        same = false;
      }
      if (!same) throw new HttpError(403, "cross-origin request refused");
    }
    const site = req.headers["sec-fetch-site"];
    if (typeof site === "string" && site !== "same-origin" && site !== "none") throw new HttpError(403, "cross-site request refused");
    if (post && !(req.headers["content-type"] ?? "").startsWith("application/json")) throw new HttpError(415, "expected application/json");
  }

  private authorize(req: IncomingMessage, post: boolean): void {
    this.checkRequest(req, post);
    if (!this.authenticated(req)) throw new HttpError(401, `Sign in with the token \`${PRODUCT_NAME} serve\` printed.`);
  }

  private actor(req: IncomingMessage, launchId?: string, command?: string): LaunchActor {
    const agent = req.headers["user-agent"];
    return {
      via: "dashboard",
      user: userInfo().username,
      host: hostname(),
      client: req.socket.remoteAddress,
      ...(typeof agent === "string" ? { userAgent: agent.slice(0, 200) } : {}),
      ...(launchId ? { launchId } : {}),
      ...(command ? { command } : {}),
    };
  }

  private fail(res: ServerResponse, error: unknown): void {
    if (error instanceof HttpError) return sendJson(res, error.status, { error: error.message });
    if (error instanceof SteerError || error instanceof ConfigError) return sendJson(res, 400, { error: error.message });
    const message = error instanceof Error ? error.message : String(error);
    logger.error("Launch request failed", { error: redact(message, secretValues()) });
    sendJson(res, 500, { error: redact(message, secretValues()) });
  }

  /** The auth and launch endpoints (see the header). */
  handle(path: string, req: IncomingMessage, res: ServerResponse, url: URL): void {
    this.route(path, req, res, url).catch((error: unknown) => this.fail(res, error));
  }

  private async route(path: string, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    if (path === "/auth") return this.signInWithCode(req, res, url);
    if (path === "/api/auth") {
      if (req.method !== "POST") throw new HttpError(405, "POST { token }");
      this.checkRequest(req, true);
      const body = await readBody(req);
      const token = isObject(body) && typeof body.token === "string" ? body.token.trim() : "";
      if (!token || !safeEqual(token, this.token)) throw new HttpError(401, "That token is not this dashboard's.");
      return sendJson(res, 200, { signedIn: true }, { "set-cookie": this.sessionCookie(this.newSession()) });
    }
    if (path === "/api/auth/signout") {
      if (req.method !== "POST") throw new HttpError(405, "POST");
      this.checkRequest(req, true);
      const session = cookies(req)[SESSION_COOKIE];
      if (session) this.sessions.delete(session);
      return sendJson(res, 200, { signedIn: false }, { "set-cookie": `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0` });
    }
    if (path === "/api/launch") {
      if (req.method !== "POST") throw new HttpError(405, "POST a launch request");
      this.authorize(req, true);
      return sendJson(res, 200, await this.launch(req, await readBody(req)));
    }
    this.authorize(req, false);
    if (path === "/api/launch/projects") return sendJson(res, 200, this.candidates());
    if (path === "/api/launch/repo") return sendJson(res, 200, await this.repoInfo(url.searchParams.get("path") ?? ""));
    if (path === "/api/launch/file") {
      const repo = await this.resolveRepo(url.searchParams.get("path") ?? "");
      const file = this.goalFile(repo, url.searchParams.get("file") ?? "");
      return sendJson(res, 200, { file: relative(repo, file), text: readFileSync(file, "utf8") });
    }
    throw new HttpError(404, "not found");
  }

  private signInWithCode(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const code = url.searchParams.get("code") ?? "";
    const valid = this.settings.enabled && loopbackHost(req) && this.code !== undefined && safeEqual(code, this.code);
    if (!valid) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      res.end(`This sign-in link was already used or is not valid. Sign in from the dashboard with the token ${PRODUCT_NAME} serve printed.\n`);
      return;
    }
    this.code = undefined;
    res.writeHead(302, { location: "/", "set-cookie": this.sessionCookie(this.newSession()), "cache-control": "no-store" });
    res.end();
  }

  /** Allowed parents: the served roots and launch roots, and every served project. */
  private allowed(): string[] {
    const dirs = [...this.settings.roots, ...(this.settings.projects?.paths() ?? [])];
    return [...new Set(dirs.map((dir) => realpath(resolve(dir))).filter((dir): dir is string => dir !== undefined))];
  }

  /** A git repository's top level inside an allowed folder, or an error saying why not. */
  async resolveRepo(input: string): Promise<string> {
    if (!input.trim()) throw new HttpError(400, "Pick a project folder.");
    if (!isAbsolute(input)) throw new HttpError(400, "The folder must be an absolute path.");
    const real = realpath(input);
    if (!real || !statSync(real).isDirectory()) throw new HttpError(400, `Not a folder: ${input}`);
    let top: string;
    try {
      top = realpath(await repoRoot(real)) ?? real;
    } catch {
      throw new HttpError(400, `${input} is not inside a git repository.`);
    }
    if (top.split(sep).includes(STATE_DIR)) throw new HttpError(400, `${input} is inside ${PRODUCT_NAME}'s own state; pick the project itself.`);
    if (!this.allowed().some((dir) => inside(top, dir))) {
      throw new HttpError(403, `${top} is outside the folders this dashboard serves. Restart serve with --launch-root ${top} (or a parent) to allow it.`);
    }
    return top;
  }

  private goalFile(repo: string, file: string): string {
    if (!file.trim()) throw new HttpError(400, "Pick a file.");
    const path = realpath(resolve(repo, file));
    if (!path || !inside(path, repo) || path === repo) throw new HttpError(400, `${file} is not a file in the project.`);
    const stats = statSync(path);
    if (!stats.isFile()) throw new HttpError(400, `${file} is not a file.`);
    if (stats.size > MAX_GOAL_BYTES) throw new HttpError(400, `${file} is larger than ${MAX_GOAL_BYTES / 1024} KB.`);
    return path;
  }

  /** Git repositories under the roots (one level deep) and served projects. */
  private candidates(): { path: string; name: string; hasRuns: boolean }[] {
    const found = new Set<string>();
    for (const root of this.settings.roots) {
      const dir = realpath(resolve(root));
      if (!dir) continue;
      if (existsSync(join(dir, ".git"))) found.add(dir);
      let names: string[] = [];
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.startsWith(".")) continue;
        const path = join(dir, name);
        if (existsSync(join(path, ".git"))) found.add(path);
      }
    }
    for (const path of this.settings.projects?.paths() ?? []) {
      const real = realpath(path);
      if (real && existsSync(join(real, ".git"))) found.add(real);
    }
    return [...found].sort().map((path) => ({ path, name: basename(path), hasRuns: existsSync(runsDir(path)) }));
  }

  private async repoInfo(input: string): Promise<unknown> {
    const repo = await this.resolveRepo(input);
    const { raw, path } = rawConfig(repo);
    let config: Config;
    try {
      config = mergeConfig(DEFAULT_CONFIG, raw);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    const pool = config.workerPool.flatMap((name) => {
      const role = config.roles[name];
      return role ? [{ model: `${role.backend}:${role.model}`, description: role.description }] : [];
    });
    const planner = config.explicit.includes("planner") ? `${config.roles.planner.backend}:${config.roles.planner.model}` : undefined;
    const hasCommits = await git(repo, ["rev-parse", "--verify", "HEAD"]).then(
      () => true,
      () => false,
    );
    return {
      repo,
      name: basename(repo),
      branch: hasCommits ? await currentBranch(repo) : undefined,
      hasCommits,
      clean: hasCommits ? await isClean(repo) : true,
      config: {
        source: path ? relative(repo, path) : undefined,
        planner,
        workers: pool,
        gates: raw.gates !== undefined ? config.gates.map(gateText) : undefined,
        completionGates: raw.completionGates !== undefined ? config.completionGates.map(gateText) : undefined,
      },
      suggested: suggestGates(repo),
      models: modelChoices(config),
      goalFiles: goalFiles(repo),
    };
  }

  private parseLaunch(body: unknown): LaunchRequest {
    if (!isObject(body)) throw new HttpError(400, "expected a JSON object");
    const path = optionalString(body.path, "path", 4096);
    if (!path) throw new HttpError(400, "Pick a project folder.");
    const goal = typeof body.goal === "string" && body.goal.trim() ? body.goal : undefined;
    const goalFile = optionalString(body.goalFile, "goalFile", 4096);
    if (!goal && !goalFile) throw new HttpError(400, "Write a goal or pick a goal file.");
    if (goal && goalFile) throw new HttpError(400, "Send a goal or a goal file, not both.");
    if (goal && Buffer.byteLength(goal) > MAX_GOAL_BYTES) throw new HttpError(400, `The goal is larger than ${MAX_GOAL_BYTES / 1024} KB.`);
    const planner = optionalString(body.planner, "planner", 200);
    if (planner && !RUNNER.test(planner)) throw new HttpError(400, `planner must be "backend:model", got ${JSON.stringify(planner)}`);
    let workers: LaunchRequest["workers"];
    if (body.workers !== undefined && body.workers !== null) {
      if (!Array.isArray(body.workers)) throw new HttpError(400, "workers must be a list");
      if (body.workers.length > MAX_WORKERS) throw new HttpError(400, `At most ${MAX_WORKERS} worker models.`);
      workers = body.workers.map((entry: unknown, index: number) => {
        if (!isObject(entry)) throw new HttpError(400, `workers[${index}] must be an object`);
        const model = optionalString(entry.model, `workers[${index}].model`, 200);
        if (!model || !RUNNER.test(model)) throw new HttpError(400, `workers[${index}].model must be "backend:model"`);
        return { model, description: optionalString(entry.description, `workers[${index}].description`, 500) };
      });
    }
    const gates = stringList(body.gates, "gates", MAX_GATES);
    const completionGates = stringList(body.completionGates, "completionGates", MAX_GATES);
    if (completionGates?.includes("has-commits")) throw new HttpError(400, "has-commits is a merge gate; completion gates are commands.");
    if (body.overrides !== undefined && body.overrides !== null && !isObject(body.overrides)) throw new HttpError(400, "overrides must be a JSON object");
    return {
      path,
      goal,
      goalFile,
      title: optionalString(body.title, "title", 120),
      planner,
      workers,
      gates,
      completionGates,
      overrides: isObject(body.overrides) ? body.overrides : undefined,
    };
  }

  /** The run's config: the repo's file with the form's choices over it; validated like a config file. */
  private launchConfig(repo: string, input: LaunchRequest): Record<string, unknown> {
    let config = rawConfig(repo).raw;
    if (input.overrides) config = deepMerge(config, input.overrides);
    if (input.planner) {
      const index = input.planner.indexOf(":");
      config = deepMerge(config, { roles: { planner: { backend: input.planner.slice(0, index), model: input.planner.slice(index + 1) } } });
    }
    if (input.workers?.length) config.workerPool = input.workers.map((worker) => (worker.description ? { model: worker.model, description: worker.description } : worker.model));
    if (input.gates) config.gates = input.gates;
    if (input.completionGates) config.completionGates = input.completionGates;
    try {
      mergeConfig(DEFAULT_CONFIG, config);
    } catch (error) {
      throw new HttpError(400, error instanceof Error ? error.message : String(error));
    }
    return config;
  }

  private async launch(req: IncomingMessage, body: unknown): Promise<{ launchId: string; projectId?: string; runId: string; repo: string }> {
    const input = this.parseLaunch(body);
    const repo = await this.resolveRepo(input.path);
    const config = this.launchConfig(repo, input);
    const goal = input.goalFile ? readFileSync(this.goalFile(repo, input.goalFile), "utf8") : (input.goal as string);
    if (!goal.trim()) throw new HttpError(400, "The goal file is empty.");
    const launchId = newLaunchId();
    const dir = join(repo, STATE_DIR, "launches", launchId);
    mkdirSync(dir, { recursive: true });
    await excludePatterns(repo, [`/${STATE_DIR}/launches/`]);
    const configPath = join(dir, "config.json");
    const goalPath = join(dir, "goal.md");
    writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
    writeFileSync(goalPath, goal);
    const args = ["run", "--repo", repo, "--config", configPath, "--goal-file", goalPath, ...(input.title ? ["--title", input.title] : []), "--no-ui"];
    const { child, output } = this.spawnCli(dir, args, this.actor(req, launchId, `${PRODUCT_NAME} ${args.join(" ")}`), "run", input.goalFile ? { goalFile: input.goalFile } : {});
    const runId = await this.waitForRun(repo, configPath, child, output);
    const projectId = this.settings.projects?.addPath(repo);
    logger.info("Run started from the dashboard", { run: runId, repo, launch: launchId, client: req.socket.remoteAddress });
    return { launchId, projectId, runId, repo };
  }

  /**
   * Starts the CLI detached, its output in `<dir>/output.log`, and records the launch (and who
   * asked) in `<dir>/launch.json`, which the CLI copies into the run's events.
   */
  private spawnCli(dir: string, args: string[], actor: LaunchActor, kind: "run" | "resume", extra: Record<string, unknown> = {}) {
    const record = join(dir, "launch.json");
    writeFileSync(record, `${JSON.stringify({ kind, launchId: actor.launchId, createdAt: new Date().toISOString(), actor, ...extra }, null, 2)}\n`);
    const output = join(dir, "output.log");
    const fd = openSync(output, "a");
    try {
      const child = spawn(process.execPath, [this.settings.cli, ...args, "--launch-record", record], { detached: true, stdio: ["ignore", fd, fd], env: process.env });
      child.unref();
      return { child, output };
    } finally {
      closeSync(fd);
    }
  }

  private exitWatcher(child: ReturnType<typeof spawn>): () => number | null | undefined {
    let code: number | null | undefined;
    child.once("exit", (exit, signal) => {
      code = exit ?? (signal ? -1 : null);
    });
    child.once("error", () => {
      code = -1;
    });
    return () => code;
  }

  private async waitForRun(repo: string, configPath: string, child: ReturnType<typeof spawn>, output: string): Promise<string> {
    const exited = this.exitWatcher(child);
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const runs = existsSync(runsDir(repo)) ? readdirSync(runsDir(repo)) : [];
      for (const runId of runs) {
        const paths = runPaths(join(runsDir(repo), runId));
        if (!existsSync(paths.manifest) || !existsSync(paths.events)) continue;
        try {
          if (readManifest(paths).configPath === configPath) return runId;
        } catch {
          // Being written.
        }
      }
      if (exited() !== undefined) throw new HttpError(500, `The run did not start.\n${tail(output, secretValues(repo))}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    }
    throw new HttpError(504, `The run has not started after ${START_TIMEOUT_MS / 1000}s; see ${output}.`);
  }

  /** Stop, resume and add-task requests on one run. */
  runAction(action: "stop" | "resume" | "tasks", dir: string, req: IncomingMessage, res: ServerResponse): void {
    (async () => {
      if (req.method !== "POST") throw new HttpError(405, "POST");
      this.authorize(req, true);
      const body = await readBody(req);
      if (action === "stop") return sendJson(res, 200, await this.stop(dir, req, isObject(body) && body.immediate === true));
      if (action === "resume") return sendJson(res, 200, await this.resume(dir, req));
      return sendJson(res, 200, this.addTask(dir, req, body));
    })().catch((error: unknown) => this.fail(res, error));
  }

  private async stop(dir: string, req: IncomingMessage, immediate: boolean): Promise<{ stopping: boolean; via: "orchestrator" | "signal" }> {
    const paths = runPaths(dir);
    if (!runIsLive(paths)) throw new HttpError(409, "The run is not running.");
    const by = this.actor(req);
    const request = submitStop(dir, { immediate, by });
    logger.info("Stop requested from the dashboard", { run: basename(dir), immediate, client: req.socket.remoteAddress });
    if (await waitForStopTaken(dir, request.id, STOP_TAKEN_MS)) return { stopping: true, via: "orchestrator" };
    // An orchestrator from before control requests ignores them; a signal stops it the same way Ctrl-C does.
    const pid = Number(readFileSync(paths.lock, "utf8").trim());
    if (!Number.isInteger(pid) || pid <= 0) throw new HttpError(409, "The run is not running.");
    process.kill(pid, "SIGTERM");
    if (immediate) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 300));
      process.kill(pid, "SIGTERM");
    }
    return { stopping: true, via: "signal" };
  }

  private async resume(dir: string, req: IncomingMessage): Promise<{ launchId: string; live: boolean }> {
    const paths = runPaths(dir);
    if (runIsLive(paths)) throw new HttpError(409, "The run is already running.");
    const state = foldEvents(readEvents(paths.events));
    if (state.status === "completed") throw new HttpError(409, "The run is complete; start a new run for more work.");
    const repo = state.repo;
    if (!repo || !existsSync(repo)) throw new HttpError(409, "The run's repository is gone.");
    await this.resolveRepo(repo);
    const launchId = newLaunchId();
    const launchDir = join(repo, STATE_DIR, "launches", launchId);
    mkdirSync(launchDir, { recursive: true });
    await excludePatterns(repo, [`/${STATE_DIR}/launches/`]);
    const args = ["resume", state.runId, "--repo", repo, "--no-ui"];
    const { child, output } = this.spawnCli(launchDir, args, this.actor(req, launchId, `${PRODUCT_NAME} ${args.join(" ")}`), "resume", { runId: state.runId });
    const exited = this.exitWatcher(child);
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (runIsLive(paths)) {
        logger.info("Run resumed from the dashboard", { run: state.runId, launch: launchId, client: req.socket.remoteAddress });
        return { launchId, live: true };
      }
      if (exited() !== undefined) throw new HttpError(500, `The run did not resume.\n${tail(output, secretValues(repo))}`);
      await new Promise((resolveWait) => setTimeout(resolveWait, 200));
    }
    throw new HttpError(504, `The run has not resumed after ${START_TIMEOUT_MS / 1000}s; see ${output}.`);
  }

  private addTask(dir: string, req: IncomingMessage, body: unknown): unknown {
    if (!isObject(body)) throw new HttpError(400, "expected { title, description, model?, priority?, mode }");
    const task: TaskRequest = {
      title: typeof body.title === "string" ? body.title : "",
      description: typeof body.description === "string" ? body.description : "",
      ...(typeof body.model === "string" && body.model.trim() ? { model: body.model.trim() } : {}),
      ...(body.priority === "high" ? { priority: "high" as const } : {}),
      mode: body.mode === "direct" ? "direct" : "planner",
    };
    const { request, live } = submitSteer(dir, { agentId: PLANNER_TARGET, text: "", source: "ui", task, by: this.actor(req) });
    logger.info("Task requested from the dashboard", { run: basename(dir), mode: task.mode, client: req.socket.remoteAddress });
    return { ...request, live };
  }
}
