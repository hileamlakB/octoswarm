/**
 * Local web server for the tracker UI. Binds to 127.0.0.1 unless given another host (containers
 * pass 0.0.0.0 and publish the port on the host's loopback).
 *
 *   GET /api/info                 product name, mode and whether projects are served
 *   GET /api/runs                 runs found in the repo and any extra run directories
 *   GET /api/runs/:id/state       the latest run state as a snapshot (state/snapshot.ts), with an ETag;
 *                                 `?lite=1` its first screen only (liteSnapshotOf; the whole snapshot
 *                                 for small runs); `?at=<n>` the state after the first n events,
 *                                 `?seq=<s>` after the event with that seq
 *   GET /api/runs/:id/range       `?from=<n>&to=<m>`: events [n, m) with long text clipped, for replay
 *   GET /api/runs/:id/agents/:agentId   one agent of the latest state, with its full transcript and brief
 *   GET /api/runs/:id/events      Server-Sent Events: `history` batches, `ready`, then live events;
 *                                 `?after=<seq>` (or Last-Event-ID) only events after that seq, `?agent=<id>`
 *                                 that agent's and its subagents' events, `?tail=<n>` at most n history events
 *   GET /api/runs/:id/manifest    run manifest
 *   GET /api/runs/:id/result      what the run produced (branch, commits, diff, how to run)
 *   GET /api/runs/:id/answers     answers waiting in the run's inbox
 *   POST /api/runs/:id/answers    answer a blocked task or question ({ target, text, action })
 *   POST /api/runs/:id/steer      message a running agent ({ agentId, text, interrupt })
 *   GET /api/runs/:id/artifacts/:artifactId/(original|thumb|playable|download)
 *                                 a screenshot, video or report an agent attached (artifacts.ts)
 *   GET /api/projects             every project and its latest run (multi-project mode)
 *   GET /api/projects/stream      Server-Sent Events: an `overview` whenever any project changes
 *   GET /api/projects/:id         one project; a loop folder adds sessions, commits and log tail
 *   GET /api/projects/:id/runs    the project's runs
 *   GET /api/projects/:id/log     loop folder: Server-Sent Events of driver.log and the newest
 *                                 transcript as `lines` batches, then live
 *   /api/projects/:id/runs/:run/(state|range|agents/:agentId|events|manifest|result|answers|steer|artifacts/...)
 *                                 as /api/runs/:run/...
 *   POST /api/projects/:id/runs/:run/(stop|resume|tasks), /auth, /api/auth, /api/launch/...
 *                                 starting and stopping runs; serve --allow-launch only (launch.ts)
 *   GET /*                        built UI (single-page app)
 *
 * POST is for the tracker page only: the Host and Origin must be this loopback server and the
 * request must carry the per-launch token from /api/info, so another web page (including one
 * that rebinds its DNS to 127.0.0.1) cannot post answers or messages. These checks stop browsers,
 * not other clients: on a non-loopback host anyone who can reach the port can read runs and,
 * unless the server is read-only, post answers and messages.
 */
import { createReadStream, existsSync, openSync, readSync, closeSync, statSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, resolve } from "node:path";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { cachedRunSummary, listRuns, runIsLive, runPaths, type RunSummary } from "../state/run-store.js";
import { AnswerError, readInbox, submitAnswer } from "../answers/inbox.js";
import { SteerError, submitSteer } from "../steering/inbox.js";
import { HumanMessageError } from "../human/messages.js";
import { pendingHumanAcks, submitHumanAck } from "../human/inbox.js";
import { pendingRequestActions, submitRequestAction } from "../requests/inbox.js";
import { RequestError } from "../requests/requests.js";
import type { AnswerAction } from "../events/types.js";
import { PRODUCT_NAME, PRODUCT_TITLE, PRODUCT_VERSION } from "../name.js";
import { logger } from "../log.js";
import { EventLogUnreadableError, parseEventLine } from "../events/log.js";
import type { RunEvent } from "../events/types.js";
import { integrationCheckout, runResult } from "../result/result.js";
import { runFolds, type RunFold } from "../state/run-fold.js";
import { acceptedEncoding, encode, eventStream, type Encoding, type StreamWriter } from "./compression.js";
import { slimEvent } from "../state/snapshot.js";
import type { ProjectsSource } from "../projects/source.js";
import { driverLogLine, transcriptLines, type LogLine } from "../projects/log-lines.js";
import { FileTail, newestFile } from "../projects/tail.js";
import type { Launcher } from "./launch.js";
import { ArtifactIndex, serveArtifact } from "./artifacts.js";

export interface ServerOptions {
  port: number;
  /** Interface to bind (default 127.0.0.1). */
  host?: string;
  /** Never hand out the answer token and refuse every POST. */
  readOnly?: boolean;
  uiDir: string;
  /** Repository whose `.octoswarm/runs` are listed. */
  repo?: string;
  /** Extra run directories (replays, examples). */
  runDirs?: string[];
  mode: "live" | "replay";
  /** Serve every project in the catalog, with the projects overview as the home page. */
  catalog?: ProjectsSource;
  /** How often the projects stream rescans (default 2s). */
  pollMs?: number;
  /** Starting, stopping and resuming runs and adding tasks (serve --allow-launch); see launch.ts. */
  launcher?: Launcher;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

const HISTORY_BATCH = 500;
/** Most events one replay range request returns. */
const MAX_RANGE = 5_000;
/** JSON bodies at least this long are compressed for clients that accept it. */
const GZIP_FROM_BYTES = 32 * 1024;
/** Runs with at most this many agents get the whole snapshot for `?lite=1`: one request instead of two. */
const LITE_FROM_AGENTS = 150;
/** Part of every snapshot ETag, so a restarted (possibly upgraded) server never matches an old one. */
const BOOT_TAG = Date.now().toString(36);
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".map", ".txt"]);
const TAIL_INTERVAL_MS = 300;
const OVERVIEW_POLL_MS = 2_000;
const HEARTBEAT_MS = 15_000;
const LOG_POLL_MS = 500;
const DRIVER_HISTORY_BYTES = 256 * 1024;
const TRANSCRIPT_HISTORY_BYTES = 768 * 1024;

const MAX_ANSWER_BYTES = 256 * 1024;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const WILDCARD = new Set(["0.0.0.0", "::", "[::]"]);
export const DEFAULT_HOST = "127.0.0.1";

/** True when `host` only accepts connections from this machine. */
export function isLoopbackBind(host: string): boolean {
  return LOOPBACK.has(host) || host === "::1" || /^127\./.test(host);
}

/** The URL to print for a bound address: a wildcard bind is reached through localhost. */
export function displayUrl(host: string, port: number): string {
  if (WILDCARD.has(host)) return `http://localhost:${port}`;
  return `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${port}`;
}
export const TOKEN_HEADER = "x-octoswarm-token";

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A JSON body, compressed (off the main thread) when it is large and the client accepts it. */
function sendJsonText(req: IncomingMessage, res: ServerResponse, json: string, status = 200): void {
  const headers = { "content-type": "application/json", "cache-control": "no-store", vary: "accept-encoding" };
  const encoding = json.length < GZIP_FROM_BYTES ? "identity" : acceptedEncoding(req);
  if (encoding === "identity") {
    res.writeHead(status, headers);
    res.end(json);
    return;
  }
  encode(json, encoding, "fast").then(
    (body) => {
      res.writeHead(status, { ...headers, "content-encoding": encoding });
      res.end(body);
    },
    () => {
      res.writeHead(status, headers);
      res.end(json);
    },
  );
}

interface SnapshotBody {
  count: number;
  etag: string;
  json: string;
  encoded: Map<Encoding, Promise<Buffer>>;
}

function intParam(url: URL, name: string): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  return Number.isFinite(value) ? Math.floor(value) : undefined;
}

function hostname(host: string): string {
  return host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0] ?? "";
}

/** The request is addressed to a loopback name, not to some domain that resolves to 127.0.0.1. */
function loopbackHost(req: IncomingMessage): boolean {
  const host = req.headers.host;
  return host !== undefined && LOOPBACK.has(hostname(host));
}

/** The request comes from a page served by this server: its Origin is the loopback host it was sent to. */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (!origin || !loopbackHost(req)) return false;
  try {
    const url = new URL(origin);
    return url.protocol === "http:" && url.host === req.headers.host;
  } catch {
    return false;
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_ANSWER_BYTES) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

type RunResource = "events" | "manifest" | "result" | "answers" | "steer" | "inbox" | "requests" | "state" | "range" | "agent";
const RUN_RESOURCE = "events|manifest|result|answers|steer|inbox|requests|state|range|agents/[^/]+";

/** The resource and, for `agents/:agentId`, the agent. */
function runResource(segment: string): { resource: RunResource; agentId?: string } {
  return segment.startsWith("agents/") ? { resource: "agent", agentId: decodeURIComponent(segment.slice("agents/".length)) } : { resource: segment as RunResource };
}

export class TrackerServer {
  private server?: Server;
  /** Per-launch secret the tracker page sends with every answer. */
  readonly token = randomBytes(24).toString("hex");
  private readonly artifactIndex = new ArtifactIndex();

  constructor(private readonly options: ServerOptions) {}

  runs(): RunSummary[] {
    const fromRepo = this.options.repo ? listRuns(this.options.repo, { skipUnreadable: true, cached: true }) : [];
    const extra = (this.options.runDirs ?? []).flatMap((dir) => {
      try {
        return cachedRunSummary(resolve(dir)) ?? [];
      } catch (error) {
        if (!(error instanceof EventLogUnreadableError)) throw error;
        return [];
      }
    });
    return [...extra, ...fromRepo];
  }

  private runDir(runId: string): string | undefined {
    return this.runs().find((run) => run.runId === runId)?.dir;
  }

  private readonly runDirCache = new Map<string, string>();

  /** A run's directory for media requests, remembered: a page of thumbnails must not fold every run each time. */
  private artifactRunDir(runId: string): string | undefined {
    const cached = this.runDirCache.get(runId);
    if (cached && existsSync(join(cached, "events.jsonl"))) return cached;
    const dir = this.runDir(runId);
    if (dir) this.runDirCache.set(runId, dir);
    return dir;
  }

  /** Set once listening. */
  url?: string;

  async listen(): Promise<string> {
    const host = this.options.host ?? DEFAULT_HOST;
    this.server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((resolveListen, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(this.options.port, host.replace(/^\[|\]$/g, ""), () => resolveListen());
    });
    const address = this.server.address();
    const port = typeof address === "object" && address ? address.port : this.options.port;
    this.url = displayUrl(host, port);
    if (!isLoopbackBind(host)) {
      logger.warn("Tracker listening beyond loopback: anyone who can reach this port can read run data", {
        host,
        port,
        answers: this.answersEnabled() ? "enabled (the Origin and token checks stop browsers, not other clients)" : "disabled (read-only)",
      });
    }
    return this.url;
  }

  private answersEnabled(): boolean {
    return this.options.mode === "live" && !this.options.readOnly;
  }

  async close(): Promise<void> {
    this.stopOverview();
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolveClose) => this.server?.close(() => resolveClose()));
  }

  private handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path === "/api/info") {
      const token = this.answersEnabled() && loopbackHost(req) ? this.token : undefined;
      const launch = this.options.launcher?.info(req) ?? { enabled: false, signedIn: false };
      sendJson(res, 200, { product: PRODUCT_NAME, title: PRODUCT_TITLE, version: PRODUCT_VERSION, mode: this.options.mode, token, readOnly: this.options.readOnly === true, projects: this.options.catalog !== undefined, launch });
      return;
    }
    if (path === "/auth" || path.startsWith("/api/auth") || path === "/api/launch" || path.startsWith("/api/launch/")) {
      if (this.options.launcher) this.options.launcher.handle(path, req, res, url);
      else sendJson(res, 403, { error: `Starting runs from the dashboard is off. Start it with \`${PRODUCT_NAME} serve --allow-launch\`.` });
      return;
    }
    if (path === "/api/runs") {
      sendJson(res, 200, this.runs());
      return;
    }
    if (path.startsWith("/api/projects")) {
      this.handleProjects(path, req, res, url);
      return;
    }
    const artifact = /^\/api\/runs\/([^/]+)\/artifacts\/([\w-]+)\/([a-z]+)$/.exec(path);
    if (artifact) {
      const dir = this.artifactRunDir(decodeURIComponent(artifact[1] as string));
      if (!dir) return sendJson(res, 404, { error: "run not found" });
      return serveArtifact(this.artifactIndex, dir, artifact[2] as string, artifact[3] as string, req, res);
    }
    const match = new RegExp(`^/api/runs/([^/]+)/(${RUN_RESOURCE})$`).exec(path);
    if (match) {
      this.handleRun(this.runDir(decodeURIComponent(match[1] as string)), runResource(match[2] as string), req, res, url);
      return;
    }
    this.serveStatic(path, req, res);
  }

  private handleProjects(path: string, req: IncomingMessage, res: ServerResponse, url: URL): void {
    const catalog = this.options.catalog;
    if (!catalog) return sendJson(res, 404, { error: "this tracker serves one repository; start it with `serve` for projects" });
    if (path === "/api/projects") return sendJsonText(req, res, JSON.stringify(catalog.overview()));
    if (path === "/api/projects/stream") return this.streamOverview(req, res);
    const artifact = /^\/api\/projects\/([^/]+)\/runs\/([^/]+)\/artifacts\/([\w-]+)\/([a-z]+)$/.exec(path);
    if (artifact) {
      const dir = catalog.runDir(decodeURIComponent(artifact[1] as string), decodeURIComponent(artifact[2] as string));
      if (!dir) return sendJson(res, 404, { error: "run not found" });
      return serveArtifact(this.artifactIndex, dir, artifact[3] as string, artifact[4] as string, req, res);
    }
    const match = new RegExp(`^/api/projects/([^/]+)(?:/runs(?:/([^/]+)/(${RUN_RESOURCE}|stop|resume|tasks))?|/log)?$`).exec(path);
    if (!match) return sendJson(res, 404, { error: "not found" });
    const projectId = decodeURIComponent(match[1] as string);
    if (path.endsWith("/log")) {
      const files = catalog.loopLogFiles(projectId);
      return files ? this.streamLoopLog(files, req, res) : sendJson(res, 404, { error: "not a loop folder" });
    }
    const action = match[3];
    if (action === "stop" || action === "resume" || action === "tasks") {
      const dir = catalog.runDir(projectId, decodeURIComponent(match[2] as string));
      if (!dir) return sendJson(res, 404, { error: "run not found" });
      if (!this.options.launcher || this.options.mode !== "live") return sendJson(res, 403, { error: `Starting runs from the dashboard is off. Start it with \`${PRODUCT_NAME} serve --allow-launch\`.` });
      return this.options.launcher.runAction(action, dir, req, res);
    }
    if (match[3]) {
      this.handleRun(catalog.runDir(projectId, decodeURIComponent(match[2] as string)), runResource(match[3]), req, res, url);
      return;
    }
    if (path.endsWith("/runs")) {
      const runs = catalog.runs(projectId);
      return runs ? sendJsonText(req, res, JSON.stringify(runs)) : sendJson(res, 404, { error: "project not found" });
    }
    catalog.detail(projectId).then(
      (detail) => (detail ? sendJson(res, 200, detail) : sendJson(res, 404, { error: "project not found" })),
      (error: unknown) => sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) }),
    );
  }

  private overviewClients = new Set<StreamWriter>();
  private overviewTimer?: NodeJS.Timeout;
  private overviewKey?: string;
  private lastBeat = 0;

  /** The overview as JSON, and whether it changed since the last call (ignoring wall-time ticks). */
  private overviewPayload(): { json: string; changed: boolean } {
    const overview = (this.options.catalog as ProjectsSource).overview();
    const key = JSON.stringify(overview.projects, (name, value: unknown) => (name === "wallMs" ? undefined : value));
    const changed = key !== this.overviewKey;
    this.overviewKey = key;
    return { json: JSON.stringify(overview), changed };
  }

  /** One stream for every project: a full `overview` on connect and whenever anything changes. */
  private streamOverview(req: IncomingMessage, res: ServerResponse): void {
    const stream = eventStream(req, res, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    stream.write(`event: overview\ndata: ${this.overviewPayload().json}\n\n`);
    this.overviewClients.add(stream);
    this.options.catalog?.start?.();
    this.overviewTimer ??= setInterval(() => this.pollOverview(), this.options.pollMs ?? OVERVIEW_POLL_MS);
    req.on("close", () => {
      stream.end();
      this.overviewClients.delete(stream);
      if (this.overviewClients.size === 0) this.stopOverview();
    });
  }

  private pollOverview(): void {
    let message: string | undefined;
    try {
      const { json, changed } = this.overviewPayload();
      if (changed) message = `event: overview\ndata: ${json}\n\n`;
    } catch (error) {
      logger.error("Could not refresh the projects overview", { error: error instanceof Error ? error.message : String(error) });
    }
    if (!message && Date.now() - this.lastBeat > HEARTBEAT_MS) message = ": keepalive\n\n";
    if (!message) return;
    this.lastBeat = Date.now();
    for (const client of this.overviewClients) client.write(message);
  }

  private stopOverview(): void {
    this.options.catalog?.stop?.();
    clearInterval(this.overviewTimer);
    this.overviewTimer = undefined;
    this.overviewKey = undefined;
  }

  /** A loop folder's driver log and its newest transcript, switching when a new session starts. */
  private streamLoopLog(files: { driver: string; transcripts: string }, req: IncomingMessage, res: ServerResponse): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    let count = 0;
    const send = (lines: LogLine[]): void => {
      if (lines.length > 0) res.write(`event: lines\ndata: ${JSON.stringify(lines)}\n\n`);
    };
    const driver = new FileTail(files.driver, DRIVER_HISTORY_BYTES);
    let transcript: FileTail | undefined;
    const openTranscript = (): void => {
      const file = newestFile(files.transcripts, ".jsonl");
      if (!file || file === transcript?.file) return;
      transcript = new FileTail(file, TRANSCRIPT_HISTORY_BYTES);
      send([{ key: `s${count++}`, level: "status", source: "agent", text: `transcript ${file.slice(files.transcripts.length + 1)}` }]);
    };
    const poll = (): void => {
      send(driver.read().map((line) => driverLogLine(line, `d${count++}`)));
      openTranscript();
      if (transcript) send(transcript.read().flatMap((line) => transcriptLines(line, `t${count++}`)));
    };
    poll();
    res.write(`event: ready\ndata: ${count}\n\n`);
    const timer = setInterval(() => {
      try {
        poll();
      } catch (error) {
        logger.warn("Loop log tail failed", { error: error instanceof Error ? error.message : String(error) });
      }
    }, LOG_POLL_MS);
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), HEARTBEAT_MS);
    req.on("close", () => {
      clearInterval(timer);
      clearInterval(heartbeat);
    });
  }

  private handleRun(dir: string | undefined, { resource, agentId }: { resource: RunResource; agentId?: string }, req: IncomingMessage, res: ServerResponse, url: URL): void {
    if (!dir) return sendJson(res, 404, { error: "run not found" });
    if (resource === "state" || resource === "range" || resource === "agent") {
      this.serveFold(runPaths(dir).events, resource, agentId, req, res, url).catch((error: unknown) => {
        logger.error("Could not read the run state", { dir, resource, error: error instanceof Error ? error.message : String(error) });
        if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      });
      return;
    }
    if (resource === "answers") {
      if (req.method === "POST") void this.postAnswer(dir, req, res);
      else sendJson(res, 200, { pending: readInbox(dir), live: runIsLive(runPaths(dir)) });
      return;
    }
    if (resource === "inbox") {
      if (req.method === "POST") void this.postHumanAck(dir, req, res);
      else sendJson(res, 200, { pendingAcks: [...pendingHumanAcks(dir)], live: runIsLive(runPaths(dir)) });
      return;
    }
    if (resource === "requests") {
      if (req.method === "POST") void this.postRequestAction(dir, req, res);
      else sendJson(res, 200, { pending: [...pendingRequestActions(dir).values()].map((action) => ({ requestId: action.requestId, action: action.action })), live: runIsLive(runPaths(dir)) });
      return;
    }
    if (resource === "steer") {
      if (req.method === "POST") void this.postSteer(dir, req, res);
      else sendJson(res, 405, { error: "POST a message: { agentId, text, interrupt }" });
      return;
    }
    if (resource === "result") {
      const { state } = runFolds.get(runPaths(dir).events);
      runResult(state, integrationCheckout(state.repo, state.runId)).then(
        (result) => sendJson(res, 200, result),
        (error: unknown) => {
          logger.error("Could not build run result", { run: state.runId, error: error instanceof Error ? error.message : String(error) });
          sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
        },
      );
      return;
    }
    if (resource === "manifest") {
      const manifest = runPaths(dir).manifest;
      if (!existsSync(manifest)) sendJson(res, 404, { error: "manifest not found" });
      else sendJson(res, 200, JSON.parse(readFileSync(manifest, "utf8")));
      return;
    }
    this.streamEvents(runPaths(dir).events, req, res, {
      follow: url.searchParams.get("follow") !== "0",
      after: Math.max(intParam(url, "after") ?? 0, Number(req.headers["last-event-id"]) || 0) || undefined,
      agent: url.searchParams.get("agent") ?? undefined,
      tail: intParam(url, "tail"),
    });
  }

  /** The latest or an earlier state, a range of events, or one agent, from the run's shared fold. */
  private async serveFold(file: string, resource: "state" | "range" | "agent", agentId: string | undefined, req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const fold = runFolds.get(file);
    if (resource === "agent") {
      const agent = agentId ? fold.state.agents[agentId] : undefined;
      if (!agent) return sendJson(res, 404, { error: "agent not found" });
      return sendJsonText(req, res, JSON.stringify(agent));
    }
    if (resource === "range") {
      const from = Math.max(0, intParam(url, "from") ?? 0);
      const to = Math.min(fold.count, intParam(url, "to") ?? fold.count, from + MAX_RANGE);
      return sendJsonText(req, res, JSON.stringify({ from, total: fold.count, events: fold.events(from, to).map(slimEvent) }));
    }
    const seq = intParam(url, "seq");
    const at = seq !== undefined ? fold.indexAfterSeq(seq) : intParam(url, "at");
    if (at !== undefined) return sendJsonText(req, res, await fold.snapshotAt(at));
    const lite = url.searchParams.get("lite") === "1" && Object.keys(fold.state.agents).length > LITE_FROM_AGENTS;
    await this.sendSnapshot(req, res, fold, lite ? "lite" : "full");
    // The page asks for the whole snapshot right after the first screen: start encoding it now.
    if (lite) setImmediate(() => void this.snapshotBody(fold, "full", acceptedEncoding(req)).catch(() => undefined));
  }

  private snapshotBodies = new WeakMap<RunFold, Map<"full" | "lite", SnapshotBody>>();

  private snapshotEntry(fold: RunFold, variant: "full" | "lite"): SnapshotBody {
    let bodies = this.snapshotBodies.get(fold);
    if (!bodies) {
      bodies = new Map();
      this.snapshotBodies.set(fold, bodies);
    }
    let body = bodies.get(variant);
    if (!body || body.count !== fold.count) {
      const json = variant === "lite" ? fold.liteSnapshot() : fold.snapshot();
      body = { count: fold.count, etag: `"${variant}-${fold.count}-${fold.byteOffset(fold.count)}-${BOOT_TAG}"`, json, encoded: new Map() };
      bodies.set(variant, body);
    }
    return body;
  }

  /** The latest snapshot (or its first screen) in `encoding`, encoded once per state. */
  private async snapshotBody(fold: RunFold, variant: "full" | "lite", encoding: Encoding): Promise<{ entry: SnapshotBody; data: string | Buffer; encoding: Encoding }> {
    const entry = this.snapshotEntry(fold, variant);
    if (encoding === "identity" || entry.json.length < GZIP_FROM_BYTES) return { entry, data: entry.json, encoding: "identity" };
    let encoded = entry.encoded.get(encoding);
    if (!encoded) {
      encoded = encode(entry.json, encoding, "fast");
      entry.encoded.set(encoding, encoded);
      encoded.catch(() => entry.encoded.delete(encoding));
    }
    return { entry, data: await encoded, encoding };
  }

  /** A latest snapshot, or 304 when the client has this state already. */
  private async sendSnapshot(req: IncomingMessage, res: ServerResponse, fold: RunFold, variant: "full" | "lite"): Promise<void> {
    const entry = this.snapshotEntry(fold, variant);
    const headers: Record<string, string | number> = { "content-type": "application/json", "cache-control": "no-cache", vary: "accept-encoding", etag: entry.etag };
    if (req.headers["if-none-match"] === entry.etag) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
    let body: { data: string | Buffer; encoding: Encoding };
    try {
      body = await this.snapshotBody(fold, variant, acceptedEncoding(req));
    } catch {
      body = { data: entry.json, encoding: "identity" };
    }
    if (body.encoding !== "identity") headers["content-encoding"] = body.encoding;
    headers["content-length"] = Buffer.byteLength(body.data);
    res.writeHead(200, headers);
    res.end(body.data);
  }

  /** Origin, Host, tracker token and content type of a POST from the tracker page; the reason it fails, if it does. */
  private refusePost(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.options.mode !== "live") return (sendJson(res, 403, { error: "this tracker is replaying a recorded run" }), true);
    if (this.options.readOnly) return (sendJson(res, 403, { error: "this tracker is read-only" }), true);
    if (!sameOrigin(req)) return (sendJson(res, 403, { error: "cross-origin request refused" }), true);
    const token = req.headers[TOKEN_HEADER];
    if (typeof token !== "string" || !safeEqual(token, this.token)) return (sendJson(res, 403, { error: "missing or wrong tracker token" }), true);
    if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return (sendJson(res, 415, { error: "expected application/json" }), true);
    return false;
  }

  /** Puts a message to a running agent in the run's inbox through the same path as `octoswarm steer`. */
  private async postSteer(dir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.refusePost(req, res)) return;
    let body: { agentId?: unknown; text?: unknown; interrupt?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
    }
    if (typeof body.agentId !== "string" || typeof body.text !== "string" || (body.interrupt !== undefined && typeof body.interrupt !== "boolean")) {
      return sendJson(res, 400, { error: "expected { agentId, text, interrupt? }" });
    }
    try {
      const { request, live } = submitSteer(dir, { agentId: body.agentId, text: body.text, interrupt: body.interrupt === true, source: "ui" });
      sendJson(res, 200, { ...request, live });
    } catch (error) {
      if (!(error instanceof SteerError)) {
        logger.error("Could not store a message", { error: error instanceof Error ? error.message : String(error) });
        return sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      sendJson(res, 400, { error: error.message });
    }
  }

  /** Marks agents' messages to the human read through the same path as `octoswarm inbox ack`. */
  private async postHumanAck(dir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.refusePost(req, res)) return;
    let body: { ids?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
    }
    const ids = body.ids;
    if (ids !== "all" && !(Array.isArray(ids) && ids.length > 0 && ids.every((id) => typeof id === "string"))) return sendJson(res, 400, { error: 'expected { ids: ["h1", ...] | "all" }' });
    try {
      const { request, live } = submitHumanAck(dir, ids as string[] | "all", "ui");
      sendJson(res, 200, { messageIds: request?.messageIds ?? [], live });
    } catch (error) {
      if (!(error instanceof HumanMessageError)) {
        logger.error("Could not store an ack", { error: error instanceof Error ? error.message : String(error) });
        return sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      sendJson(res, 400, { error: error.message });
    }
  }

  /**
   * Fulfils (with a note) or declines a resource request through the same path as `octoswarm request`.
   * Files and secrets never go through the dashboard: they are installed with the CLI.
   */
  private async postRequestAction(dir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.refusePost(req, res)) return;
    let body: { requestId?: unknown; action?: unknown; note?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
    }
    const { requestId, action, note } = body;
    if (typeof requestId !== "string" || (action !== "fulfill" && action !== "decline") || (note !== undefined && typeof note !== "string")) {
      return sendJson(res, 400, { error: 'expected { requestId: "r1", action: "fulfill" | "decline", note: "..." }' });
    }
    if (action === "fulfill" && !note?.trim()) return sendJson(res, 400, { error: "Say what you did in a note. Files and secrets are installed with: octoswarm request fulfill <id> --from-file <path>" });
    try {
      const { live } = submitRequestAction(dir, { requestId, action, ...(note ? { note } : {}) }, "ui");
      sendJson(res, 200, { requestId, action, live });
    } catch (error) {
      if (!(error instanceof RequestError)) {
        logger.error("Could not store a request action", { error: error instanceof Error ? error.message : String(error) });
        return sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      sendJson(res, 400, { error: error.message });
    }
  }

  /** Puts an answer in the run's inbox through the same path as `octoswarm answer`. */
  private async postAnswer(dir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.refusePost(req, res)) return;
    let body: { target?: unknown; text?: unknown; action?: unknown };
    try {
      body = JSON.parse(await readBody(req)) as typeof body;
    } catch (error) {
      return sendJson(res, 400, { error: error instanceof Error ? error.message : "invalid body" });
    }
    if (typeof body.target !== "string" || typeof body.text !== "string" || typeof body.action !== "string") {
      return sendJson(res, 400, { error: "expected { target, text, action }" });
    }
    try {
      const { request, live } = submitAnswer(dir, { target: body.target, text: body.text, action: body.action as AnswerAction, source: "ui" });
      sendJson(res, 200, { ...request, live });
    } catch (error) {
      if (!(error instanceof AnswerError)) {
        logger.error("Could not store an answer", { error: error instanceof Error ? error.message : String(error) });
        return sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
      }
      sendJson(res, 400, { error: error.message });
    }
  }

  private streamEvents(file: string, req: IncomingMessage, res: ServerResponse, options: { follow: boolean; after?: number; agent?: string; tail?: number }): void {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
    let offset = 0;
    let partial = "";
    let lastSeq = 0;
    if (options.after !== undefined && options.after > 0) {
      const fold = runFolds.get(file);
      offset = fold.byteOffset(fold.indexAfterSeq(options.after));
      lastSeq = options.after;
    } else if (options.tail !== undefined && options.agent === undefined) {
      const fold = runFolds.get(file);
      offset = fold.byteOffset(Math.max(0, fold.count - options.tail));
    }
    // One agent and the subagents it starts; lines that cannot mention them are not parsed.
    const included = options.agent !== undefined ? new Set([options.agent]) : undefined;
    const quoted = included ? [JSON.stringify(options.agent)] : [];
    const mentioned = (line: string): boolean => !included || quoted.some((id) => line.includes(id));
    const accepted = (event: RunEvent): boolean => {
      if (!included) return true;
      if (event.type === "agent_spawned" && event.parentId && included.has(event.parentId) && !included.has(event.agentId)) {
        included.add(event.agentId);
        quoted.push(JSON.stringify(event.agentId));
      }
      const agentId = "agentId" in event ? (event as { agentId?: string }).agentId : undefined;
      return agentId !== undefined && included.has(agentId);
    };
    // Resuming by Last-Event-ID is exact only without a filter (a filter's subagents are found on the way).
    const ids = !included;

    // Torn records are dropped (or their glued event kept); a log rewritten shorter by repair is re-read, skipping what was sent.
    const readNew = (): { seq: number; record: string }[] => {
      if (!existsSync(file)) return [];
      const size = statSync(file).size;
      if (size < offset) {
        offset = 0;
        partial = "";
      }
      if (size <= offset) return [];
      const fd = openSync(file, "r");
      const buffer = Buffer.alloc(size - offset);
      readSync(fd, buffer, 0, buffer.length, offset);
      closeSync(fd);
      offset = size;
      const text = partial + buffer.toString("utf8");
      const lines = text.split("\n");
      partial = lines.pop() ?? "";
      const fresh: { seq: number; record: string }[] = [];
      for (const line of lines) {
        if (!line.trim() || !mentioned(line)) continue;
        const { event, text: record } = parseEventLine(line);
        if (!event || (typeof event.seq === "number" && event.seq <= lastSeq)) continue;
        if (typeof event.seq === "number") lastSeq = event.seq;
        if (accepted(event)) fresh.push({ seq: event.seq, record: record! });
      }
      return fresh;
    };

    let history = readNew();
    if (options.tail !== undefined && history.length > options.tail) history = history.slice(-Math.max(0, options.tail));
    for (let i = 0; i < history.length; i += HISTORY_BATCH) {
      const batch = history.slice(i, i + HISTORY_BATCH);
      res.write(`event: history\n${ids ? `id: ${batch.at(-1)?.seq}\n` : ""}data: [${batch.map((item) => item.record).join(",")}]\n\n`);
    }
    res.write(`event: ready\ndata: ${history.length}\n\n`);
    if (!options.follow) {
      res.end();
      return;
    }
    const timer = setInterval(() => {
      runFolds.touch(file);
      for (const item of readNew()) res.write(`${ids ? `id: ${item.seq}\n` : ""}data: ${item.record}\n\n`);
    }, TAIL_INTERVAL_MS);
    const heartbeat = setInterval(() => res.write(": keepalive\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(timer);
      clearInterval(heartbeat);
    });
  }

  private staticBodies = new Map<string, { mtimeMs: number; encoded: Map<Encoding, Promise<Buffer>> }>();

  private serveStatic(path: string, req: IncomingMessage, res: ServerResponse): void {
    const root = resolve(this.options.uiDir);
    const requested = normalize(join(root, decodeURIComponent(path)));
    const inside = requested.startsWith(root);
    const file = inside && existsSync(requested) && statSync(requested).isFile() ? requested : join(root, "index.html");
    if (!existsSync(file)) {
      res.writeHead(500, { "content-type": "text/plain" });
      res.end(`UI build not found in ${root}. Run "pnpm build".`);
      logger.error("UI build missing", { dir: root });
      return;
    }
    // Built files under assets/ carry a content hash in their name; the page itself must be revalidated.
    const headers: Record<string, string> = {
      "content-type": MIME[extname(file)] ?? "application/octet-stream",
      "cache-control": file.startsWith(join(root, "assets") + "/") ? "public, max-age=31536000, immutable" : "no-cache",
    };
    const encoding = COMPRESSIBLE.has(extname(file)) ? acceptedEncoding(req) : "identity";
    if (encoding === "identity") {
      res.writeHead(200, headers);
      createReadStream(file).pipe(res);
      return;
    }
    const mtimeMs = statSync(file).mtimeMs;
    let cached = this.staticBodies.get(file);
    if (!cached || cached.mtimeMs !== mtimeMs) {
      cached = { mtimeMs, encoded: new Map() };
      this.staticBodies.set(file, cached);
    }
    let encoded = cached.encoded.get(encoding);
    if (!encoded) {
      encoded = encode(readFileSync(file), encoding, "small");
      cached.encoded.set(encoding, encoded);
      const entry = cached;
      encoded.catch(() => entry.encoded.delete(encoding));
    }
    encoded.then(
      (body) => {
        res.writeHead(200, { ...headers, "content-encoding": encoding, vary: "accept-encoding", "content-length": String(body.length) });
        res.end(body);
      },
      () => {
        res.writeHead(200, headers);
        createReadStream(file).pipe(res);
      },
    );
  }
}
