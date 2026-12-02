/**
 * Which MCP servers an agent sees. "isolated" (the default): Octoswarm's coordination server, the
 * servers the project itself configures, and the global servers named in `mcpAllow`. "inherit":
 * whatever the CLI loads for the user, including global servers and plugins.
 *
 * Each CLI is isolated per launch with its own mechanism; the user's global files are only read:
 * - Claude Code: `--strict-mcp-config`, with the project's `.mcp.json` passed explicitly. Hides
 *   user/local servers, plugin servers and claude.ai connectors (verified with 2.1.302).
 * - Codex: `-c mcp_servers.<name>.enabled=false` for each configured global server (from
 *   `codex mcp list --json`; Codex rejects overrides for unknown names), `--disable apps` and
 *   `--disable plugins`.
 * - Cursor: no flag exists, and the CLI reads `os.homedir()/.cursor/mcp.json` and plugins. The
 *   agent gets a private HOME of symlinks to the real one without `.cursor/mcp.json`, Cursor's
 *   plugins or Claude Code's plugins (see cursorHome). Logins (keychain, `~/.config`) and
 *   everything else resolve through the links.
 * - Gemini CLI: `--allowed-mcp-server-names` (also filters extension servers).
 * - OpenCode: an `enabled: false` entry per global server in `OPENCODE_CONFIG_CONTENT`.
 */
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentRunRequest, CommandSpec } from "./adapter.js";
import type { EnvMap } from "../config/env.js";

const execFileAsync = promisify(execFile);

export type McpMode = "isolated" | "inherit";
export const MCP_MODES: readonly McpMode[] = ["isolated", "inherit"];
export type McpBackend = "claude-code" | "codex" | "cursor" | "gemini-cli" | "opencode";

export interface McpSettings {
  mcp?: McpMode;
  mcpAllow?: string[];
}

/** Server names only; definitions can hold credentials and are never reported. */
export interface McpView {
  mode: McpMode;
  /** Servers the project configures (loaded in both modes). */
  project: string[];
  /** Global servers loaded because `mcpAllow` names them. */
  allowed: string[];
  /** Global servers and server sources the agents do not see. Empty in inherit mode. */
  hidden: string[];
  /** Global servers the agents see in inherit mode. */
  inherited: string[];
  /** `mcpAllow` names no global config defines. */
  missing: string[];
}

interface Discovery {
  /** Global server definitions by name, when the CLI's config file holds them. */
  globals: Record<string, unknown>;
  /** Sources hidden as a whole in isolated mode, such as plugins. */
  sources: string[];
  project: string[];
}

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}

/** Strips JSONC comments and trailing commas outside strings. */
function stripJsonc(text: string): string {
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (char === '"') {
      const start = index;
      for (index++; index < text.length && text[index] !== '"'; index++) if (text[index] === "\\") index++;
      out += text.slice(start, index + 1);
    } else if (char === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") index++;
      out += "\n";
    } else if (char === "/" && text[index + 1] === "*") {
      index = text.indexOf("*/", index + 2);
      if (index < 0) break;
      index++;
    } else out += char;
  }
  return out.replace(/,(\s*[}\]])/g, "$1");
}

/** A missing or unreadable file is an empty config: discovery must never block a launch on a typo elsewhere. */
async function readJson(path: string): Promise<Json> {
  try { return object(JSON.parse(stripJsonc(await readFile(path, "utf8")))) ?? {}; }
  catch { return {}; }
}

async function readText(path: string): Promise<string> {
  try { return await readFile(path, "utf8"); } catch { return ""; }
}

async function entries(path: string): Promise<string[]> {
  try { return await readdir(path); } catch { return []; }
}

function homeOf(env: EnvMap): string {
  return env.HOME || homedir();
}

/** `[mcp_servers.<name>]` / `[mcp_servers.<name>.env]` tables and `mcp_servers.<name>.key = ...` lines. */
export function tomlServerNames(text: string): string[] {
  const names = new Set<string>();
  const key = String.raw`("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)`;
  const patterns = [new RegExp(String.raw`^\s*\[\s*mcp_servers\s*\.\s*${key}`, "gm"), new RegExp(String.raw`^\s*mcp_servers\s*\.\s*${key}\s*\.`, "gm")];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const raw = match[1]!;
      names.add(raw.startsWith('"') ? JSON.parse(raw) as string : raw.startsWith("'") ? raw.slice(1, -1) : raw);
    }
  }
  return [...names];
}

/** Disabled for isolated Codex agents as features, not per server. */
const CODEX_FEATURES = ["--disable", "apps", "--disable", "plugins"];

/**
 * Configured servers, listed with apps and plugins off as the agent runs: their servers (such as
 * `codex_app`) are not config entries, and Codex rejects `-c` overrides for unknown servers.
 */
async function codexGlobals(cwd: string, env: EnvMap, command: string): Promise<string[]> {
  try {
    const pending = execFileAsync(command, [...CODEX_FEATURES, "mcp", "list", "--json"], { cwd, env, timeout: 10_000, maxBuffer: 4 * 1024 * 1024 });
    pending.child.stdin?.end();
    const listed = JSON.parse((await pending).stdout) as unknown;
    if (Array.isArray(listed)) return listed.map((item) => object(item)?.name).filter((name): name is string => typeof name === "string");
  } catch {
    // Older CLIs: fall back to the user config file, whose servers certainly exist.
  }
  return tomlServerNames(await readText(join(env.CODEX_HOME || join(homeOf(env), ".codex"), "config.toml")));
}

function geminiSystemSettingsPath(env: EnvMap): string {
  return env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? (process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json"
    : process.platform === "win32" ? "C:\\ProgramData\\gemini-cli\\settings.json" : "/etc/gemini-cli/settings.json");
}

async function discover(backend: McpBackend, cwd: string, env: EnvMap, command: string): Promise<Discovery> {
  const home = homeOf(env);
  const servers = (config: Json, key = "mcpServers"): Json => object(config[key]) ?? {};
  if (backend === "claude-code") {
    const configDir = env.CLAUDE_CONFIG_DIR;
    const user = await readJson(configDir ? join(configDir, ".claude.json") : join(home, ".claude.json"));
    const local = servers(object(object(user.projects)?.[cwd]) ?? {});
    const settings = await readJson(join(configDir ?? join(home, ".claude"), "settings.json"));
    const plugins = Object.entries(object(settings.enabledPlugins) ?? {}).filter(([, on]) => on).map(([name]) => `plugin servers (${name})`);
    return { globals: { ...local, ...servers(user) }, sources: [...plugins, "claude.ai connectors, if any"], project: Object.keys(servers(await readJson(join(cwd, ".mcp.json")))) };
  }
  if (backend === "codex") {
    const project = tomlServerNames(await readText(join(cwd, ".codex", "config.toml")));
    const names = await codexGlobals(cwd, env, command);
    return { globals: Object.fromEntries(names.filter((name) => !project.includes(name)).map((name) => [name, {}])), sources: ["apps (connectors)", "plugins"], project };
  }
  if (backend === "cursor") {
    const plugins = ["account plugins (~/.cursor/plugins)", ...((await entries(join(home, ".claude", "plugins"))).length > 0 ? ["Claude Code plugins (~/.claude/plugins)"] : [])];
    return { globals: servers(await readJson(join(home, ".cursor", "mcp.json"))), sources: plugins, project: Object.keys(servers(await readJson(join(cwd, ".cursor", "mcp.json")))) };
  }
  if (backend === "gemini-cli") {
    const globals: Json = { ...servers(await readJson(geminiSystemSettingsPath(env))), ...servers(await readJson(join(home, ".gemini", "settings.json"))) };
    for (const extension of await entries(join(home, ".gemini", "extensions"))) {
      Object.assign(globals, servers(await readJson(join(home, ".gemini", "extensions", extension, "gemini-extension.json"))));
    }
    return { globals, sources: [], project: Object.keys(servers(await readJson(join(cwd, ".gemini", "settings.json")))) };
  }
  const configHome = env.XDG_CONFIG_HOME || join(home, ".config");
  const globals: Json = {};
  for (const name of ["config.json", "opencode.json", "opencode.jsonc"]) Object.assign(globals, servers(await readJson(join(configHome, "opencode", name)), "mcp"));
  if (env.OPENCODE_CONFIG) Object.assign(globals, servers(await readJson(env.OPENCODE_CONFIG), "mcp"));
  const project = new Set<string>();
  for (const path of [join(cwd, "opencode.json"), join(cwd, "opencode.jsonc"), join(cwd, ".opencode", "opencode.json"), join(cwd, ".opencode", "opencode.jsonc")]) {
    for (const name of Object.keys(servers(await readJson(path), "mcp"))) project.add(name);
  }
  // Inline per-run config is the caller's explicit choice for this launch.
  try { for (const name of Object.keys(servers(object(JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")) ?? {}, "mcp"))) project.add(name); } catch { /* validated by the adapter */ }
  return { globals, sources: [], project: [...project] };
}

function view(mode: McpMode, found: Discovery, allow: string[], coordination?: string): McpView {
  const project = found.project.filter((name) => name !== coordination);
  const globalNames = Object.keys(found.globals).filter((name) => name !== coordination && !project.includes(name));
  if (mode === "inherit") return { mode, project, allowed: [], hidden: [], inherited: [...globalNames, ...found.sources], missing: [] };
  return {
    mode,
    project,
    allowed: globalNames.filter((name) => allow.includes(name)),
    hidden: [...globalNames.filter((name) => !allow.includes(name)), ...found.sources],
    inherited: [],
    missing: allow.filter((name) => !globalNames.includes(name) && !project.includes(name)),
  };
}

/** What a backend's agents will see in `cwd`, for `doctor`. */
export async function describeMcp(backend: McpBackend, settings: McpSettings, cwd: string, env: EnvMap, command: string, coordination?: string): Promise<McpView> {
  return view(settings.mcp ?? "isolated", await discover(backend, cwd, env, command), settings.mcpAllow ?? [], coordination);
}

function list(names: string[]): string {
  return names.length > 0 ? names.join(", ") : "none";
}

/** One doctor line: names only. */
export function formatMcpView(view: McpView, coordination: string): string {
  if (view.mode === "inherit") return `inherit: ${coordination} (coordination), project: ${list(view.project)}, global: ${list(view.inherited)}`;
  const missing = view.missing.length > 0 ? `; mcpAllow names not configured: ${view.missing.join(", ")}` : "";
  return `isolated: ${coordination} (coordination), project: ${list(view.project)}, allowed: ${list(view.allowed)}; hidden: ${list(view.hidden)}${missing}`;
}

async function privateFile(directory: string, name: string, content: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, name);
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

/**
 * Entries of the real HOME the Cursor agent must not see. Cursor reads `~/.cursor/mcp.json`, its
 * account's plugins (downloaded into `~/.cursor/plugins` on start) and Claude Code plugins
 * (`~/.claude/plugins`); plugins bring their own MCP servers (CLI 2026.10.16).
 */
const CURSOR_HIDDEN: Record<string, string[]> = { ".cursor": ["mcp.json", "plugins"], ".claude": ["plugins"] };

/** Mirrors `real` into `target` as links, leaving out `hidden`. */
async function linkEntries(real: string, target: string, hidden: string[] = []): Promise<void> {
  for (const entry of await entries(real)) if (!hidden.includes(entry)) await symlink(join(real, entry), join(target, entry));
}

/**
 * A HOME whose entries link to the real ones. `.cursor` and `.claude` are real directories linking
 * every entry but the hidden ones; each hidden `plugins` is an empty read-only directory, because
 * Cursor would otherwise download the account's plugins again. Removing the HOME with `rm -r`
 * unlinks the links and never follows them.
 */
export async function cursorHome(realHome: string, directory: string, allowed: Json): Promise<string> {
  const home = join(directory, "cursor-home");
  await rm(home, { recursive: true, force: true });
  await mkdir(home, { recursive: true, mode: 0o700 });
  const realEntries = await entries(realHome);
  await linkEntries(realHome, home, Object.keys(CURSOR_HIDDEN));
  for (const [name, hidden] of Object.entries(CURSOR_HIDDEN)) {
    if (name !== ".cursor" && !realEntries.includes(name)) continue;
    await mkdir(join(home, name), { mode: 0o700 });
    await linkEntries(join(realHome, name), join(home, name), hidden);
    if (hidden.includes("plugins")) await mkdir(join(home, name, "plugins"), { mode: 0o500 });
  }
  if (Object.keys(allowed).length > 0) await privateFile(join(home, ".cursor"), "mcp.json", `${JSON.stringify({ mcpServers: allowed }, null, 2)}\n`);
  return home;
}

/** Codex splits `-c` keys on dots; quoting keeps other characters literal. */
function codexKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

/** Matches the global entry's transport so the merged OpenCode entry stays valid; it never starts. */
function opencodeDisabled(definition: unknown): Json {
  return object(definition)?.type === "remote"
    ? { type: "remote", url: "http://127.0.0.1:9/octoswarm-disabled", enabled: false }
    : { type: "local", command: ["octoswarm-disabled"], enabled: false };
}

export interface IsolatedLaunch {
  spec: CommandSpec;
  request: AgentRunRequest;
  view: McpView;
  cleanup: () => Promise<void>;
}

/** Applies the backend's MCP setting to one launch. Inherit mode returns the launch unchanged. */
export async function isolateMcp(backend: McpBackend, spec: CommandSpec, request: AgentRunRequest, settings: McpSettings): Promise<IsolatedLaunch> {
  const mode = settings.mcp ?? "isolated";
  const coordination = request.coordination?.serverName;
  const found = mode === "isolated" ? await discover(backend, request.cwd, request.env, spec.command) : { globals: {}, sources: [], project: [] };
  const mcpView = view(mode, found, settings.mcpAllow ?? [], coordination);
  const none = { spec, request, view: mcpView, cleanup: async () => {} };
  if (mode === "inherit") return none;
  const allowed = Object.fromEntries(mcpView.allowed.map((name) => [name, found.globals[name]]));
  const args = [...spec.args];
  let env = { ...spec.env };
  let next = request;
  let directory: string | undefined;
  let temporary = false;
  const workspace = async (): Promise<string> => {
    if (directory) return directory;
    if (request.coordination) directory = request.coordination.configDir;
    else { directory = await mkdtemp(join(tmpdir(), "octoswarm-mcp-")); temporary = true; }
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  };
  if (backend === "claude-code") {
    const configs: string[] = [];
    if (mcpView.project.length > 0) configs.push(join(request.cwd, ".mcp.json"));
    if (mcpView.allowed.length > 0) configs.push(await privateFile(await workspace(), "claude-allowed-mcp.json", `${JSON.stringify({ mcpServers: allowed }, null, 2)}\n`));
    args.unshift("--strict-mcp-config", ...(configs.length > 0 ? ["--mcp-config", ...configs] : []));
  } else if (backend === "codex") {
    const disabled = mcpView.hidden.filter((name) => name in found.globals);
    // After `exec`, or after `exec resume <id>`, whose subcommand takes the same options.
    args.splice(args[1] === "resume" ? 3 : 1, 0, ...disabled.flatMap((name) => ["-c", `mcp_servers.${codexKey(name)}.enabled=false`]), ...CODEX_FEATURES);
  } else if (backend === "cursor") {
    env = { ...env, HOME: await cursorHome(homeOf(request.env), await workspace(), allowed) };
  } else if (backend === "gemini-cli") {
    const names = [...(coordination ? [coordination] : []), ...mcpView.project, ...mcpView.allowed];
    // An empty list means "no filter" to Gemini; a name no server has allows none.
    args.unshift("--allowed-mcp-server-names", ...(names.length > 0 ? names : ["octoswarm-none"]));
  } else {
    const disabled = mcpView.hidden.filter((name) => name in found.globals);
    if (disabled.length > 0) {
      const inline = object(JSON.parse(request.env.OPENCODE_CONFIG_CONTENT ?? "{}")) ?? {};
      const mcp = object(inline.mcp) ?? {};
      const content = JSON.stringify({ ...inline, mcp: { ...Object.fromEntries(disabled.map((name) => [name, opencodeDisabled(found.globals[name])])), ...mcp } });
      next = { ...request, env: { ...request.env, OPENCODE_CONFIG_CONTENT: content } };
      env = { ...env, OPENCODE_CONFIG_CONTENT: content };
    }
  }
  const cleanup = async (): Promise<void> => {
    if (!directory) return;
    if (temporary) await rm(directory, { recursive: true, force: true });
    else await rm(join(directory, "cursor-home"), { recursive: true, force: true });
  };
  return { spec: { ...spec, args, env }, request: next, view: mcpView, cleanup };
}
