/** Session-only MCP configuration. Never changes authentication or global CLI files. */
import { execFile } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readlink, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { AgentEventSink, AgentRunRequest, CommandSpec, StreamParser } from "./adapter.js";
import { runCliAgent } from "./process.js";
import { isolateMcp, type McpSettings } from "./mcp-isolation.js";
import { COORDINATION_TOOLS, type AgentMcpLaunch } from "../coordination/index.js";

const execFileAsync = promisify(execFile);
export type CoordinationBackend = "claude-code" | "codex" | "cursor" | "gemini-cli" | "opencode";
const sources: Record<CoordinationBackend, string> = {
  "claude-code": "https://code.claude.com/docs/en/mcp",
  codex: "https://developers.openai.com/codex/mcp/",
  cursor: "https://cursor.com/docs/cli/mcp",
  "gemini-cli": "https://geminicli.com/docs/reference/configuration/",
  opencode: "https://opencode.ai/docs/config/",
};

/** `--help` output by executable and arguments; a probe in flight is shared by concurrent launches. */
const helpCache = new Map<string, Promise<string>>();
/** Per-try timeouts: a loaded machine can take well over 10 s to start a Node CLI. */
export const HELP_PROBE_TIMEOUTS_MS = [10_000, 30_000, 60_000];

/** Not tied to one launch's signal: other launches may be waiting on the same probe. */
async function probeHelp(command: string, args: string[], request: AgentRunRequest, timeouts: readonly number[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      const result = await execFileAsync(command, args, { env: request.env, cwd: request.cwd, timeout: timeouts[attempt], maxBuffer: 1024 * 1024 });
      return result.stdout + result.stderr;
    } catch (error) {
      // A missing or non-executable file will not appear on a retry; a timeout or a kill may pass.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EACCES" || attempt + 1 >= timeouts.length) throw error;
    }
  }
}

function untilAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error("aborted"));
    else signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

/** Probe the actual executable, rather than guessing a minimum version number. */
export async function assertCoordinationCapability(backend: CoordinationBackend, command: string, request: AgentRunRequest, timeouts: readonly number[] = HELP_PROBE_TIMEOUTS_MS): Promise<void> {
  const prefix = backend === "codex" ? ["exec"] : backend === "opencode" ? ["run"] : [];
  const args = [...prefix, "--help"];
  const key = JSON.stringify([command, args]);
  let help: string;
  try {
    let probe = helpCache.get(key);
    if (!probe) {
      probe = probeHelp(command, args, request, timeouts);
      helpCache.set(key, probe);
      probe.catch(() => helpCache.delete(key));
    }
    help = await Promise.race([probe, untilAborted(request.signal)]);
  } catch {
    throw new Error(`${backend} coordination capability could not be verified: ${command} ${prefix.join(" ")} --help failed. Install a supported CLI and retry. See ${sources[backend]}`);
  }
  const required = backend === "claude-code" ? ["--mcp-config"]
    : backend === "codex" ? ["--config", "--json"]
    : backend === "cursor" ? ["--approve-mcps"]
    : backend === "gemini-cli" ? ["stream-json", "--approval-mode", ...(request.readOnly || !request.allowSubagents ? ["--policy"] : []), ...(request.readOnly ? ["plan"] : [])]
    : ["--format", "--agent", ...(!request.readOnly ? ["--auto"] : [])];
  const missing = required.filter((flag) => !help.includes(flag));
  if (missing.length) throw new Error(`${backend} coordination is unsupported by this executable: ${command} ${prefix.join(" ")} --help does not advertise ${missing.join(", ")}. Upgrade the CLI and retry. See ${sources[backend]}`);
}

async function privateFile(directory: string, name: string, content: string): Promise<string> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await chmod(directory, 0o700);
  const path = join(directory, name);
  await writeFile(path, content, { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a JSON configuration object");
  return value as Record<string, unknown>;
}
async function readConfig(path: string): Promise<Record<string, unknown>> {
  try { return object(JSON.parse(await readFile(path, "utf8"))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Cannot preserve existing configuration at ${path}: expected valid JSON`, { cause: error });
  }
}
function table(value: unknown): Record<string, unknown> { return value === undefined ? {} : object(value); }
function json(value: unknown): string { return `${JSON.stringify(value, null, 2)}\n`; }

interface CursorOriginal { path: string; content?: string; link?: string; mode?: number; index?: string }
interface CursorRecovery extends CursorOriginal {
  kind: "octoswarm-cursor-mcp";
  pid: number;
  cli?: CursorOriginal;
}
async function captureCursorOriginal(path: string): Promise<CursorOriginal> {
  const original: CursorOriginal = {path};
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink()) original.link = await readlink(path);
    else { original.content = (await readFile(path)).toString("base64"); original.mode = info.mode & 0o777; }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  try {
    const { stdout } = await execFileAsync("git", ["ls-files", "--stage", "-z", "--", `.cursor/${path.endsWith("/cli.json") ? "cli.json" : "mcp.json"}`], {cwd:dirname(dirname(path))});
    original.index = stdout;
  } catch (error) {
    // Unit fixtures may be outside git. Actual worktrees must have a readable index.
    if (!(error as {stderr?:string}).stderr?.includes("not a git repository")) throw error;
  }
  return original;
}

/** Remove only our exact staged symlink, restoring the pre-launch index entry verbatim. */
async function restoreCursorIndex(original: CursorOriginal, generated: string): Promise<void> {
  if (original.index === undefined) return;
  const cwd = dirname(dirname(original.path));
  const relative = `.cursor/${original.path.endsWith("/cli.json") ? "cli.json" : "mcp.json"}`;
  const {stdout} = await execFileAsync("git",["ls-files","--stage","-z","--",relative],{cwd});
  const entries = stdout.split("\0").filter(Boolean);
  if (entries.length !== 1) return;
  const match = /^120000 ([0-9a-f]+) 0\t/.exec(entries[0]!);
  if (!match) return;
  const blob = await execFileAsync("git",["cat-file","blob",match[1]!],{cwd});
  if (blob.stdout !== generated) return;
  const removal = `0 ${"0".repeat(match[1]!.length)}\t${relative}\0`;
  const update = execFileAsync("git",["update-index","-z","--index-info"],{cwd});
  update.child.stdin?.end(removal + original.index);
  await update;
}

async function restoreCursorOriginal(original: CursorOriginal): Promise<void> {
  await rm(original.path, {force:true});
  if (original.link !== undefined) await symlink(original.link, original.path);
  else if (original.content !== undefined) {
    await writeFile(original.path, Buffer.from(original.content,"base64"), {mode:original.mode});
    if (original.mode !== undefined) await chmod(original.path, original.mode);
  }
}
const recoveryName = "cursor-project-recovery.json";

function processIsAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

/** A marker survives partial installation and partial restoration. Compare before replacing. */
async function recoverCursorRecord(marker: string, recovery: CursorRecovery, allowLiveOwner: boolean): Promise<void> {
  if (recovery.kind !== "octoswarm-cursor-mcp" || !recovery.path.endsWith("/.cursor/mcp.json")) throw new Error(`Invalid Cursor MCP recovery metadata at ${marker}`);
  if (!allowLiveOwner && processIsAlive(recovery.pid)) throw new Error(`Cursor MCP settings at ${recovery.path} belong to a live Octoswarm process (${recovery.pid}); stop that run before retrying.`);
  const originals = [recovery, ...(recovery.cli ? [recovery.cli] : [])];
  const restore: CursorOriginal[] = [];
  for (const original of originals) {
    const generated = join(dirname(marker), original === recovery ? "cursor-mcp.json" : "cursor-cli.json");
    await restoreCursorIndex(original, generated);
    try {
      const info = await lstat(original.path);
      if (info.isSymbolicLink()) {
        const current = await readlink(original.path);
        if (resolve(dirname(original.path), current) === generated) { restore.push(original); continue; }
        if (current === original.link) continue; // Already restored, or never replaced.
      } else if (original.content !== undefined && (await readFile(original.path)).toString("base64") === original.content && (info.mode & 0o777) === original.mode) continue;
      throw new Error(`Cursor configuration changed at ${original.path}; original settings are saved in ${marker}. Restore them before retrying.`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (original.link !== undefined || original.content !== undefined) restore.push(original);
    }
  }
  // Validate every path first; preserve concurrent edits and the recovery record on failure.
  for (const original of restore) await restoreCursorOriginal(original);
  await rm(marker, { force:true });
}

/** Restore only our own links, never overwrite a concurrent user edit. Also used on resume. */
export async function recoverCursorCoordination(cwd: string, allowLiveOwner = false): Promise<void> {
  for (const filename of ["mcp.json", "cli.json"]) {
    const path = join(cwd, ".cursor", filename);
    let target: string;
    try { target = resolve(dirname(path), await readlink(path)); }
    catch (error) { if (["ENOENT", "EINVAL"].includes((error as NodeJS.ErrnoException).code ?? "")) continue; throw error; }
    if (!target.endsWith("/cursor-mcp.json") && !target.endsWith("/cursor-cli.json")) continue;
    const marker = join(dirname(target), recoveryName);
    let recovery: CursorRecovery;
    try { recovery = JSON.parse(await readFile(marker, "utf8")) as CursorRecovery; }
    catch (error) {
      // A user may also name a linked config cursor-mcp.json; the marker proves ownership.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new Error(`Cannot recover Cursor MCP settings at ${path}; restore the original from ${marker} before retrying.`);
    }
    if (recovery.path !== join(cwd,".cursor","mcp.json")) throw new Error(`Invalid Cursor MCP recovery metadata for ${path}`);
    await recoverCursorRecord(marker, recovery, allowLiveOwner);
    return;
  }
}

/** Scan markers directly: even a crash between unlink and symlink is recoverable. */
export async function recoverCoordinationConfigs(configRoot: string): Promise<void> {
  let entries;
  try { entries = await readdir(configRoot, { withFileTypes: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    if (entry.isDirectory()) await recoverCoordinationConfigs(join(configRoot, entry.name));
    else if (entry.name === recoveryName) {
      const marker = join(configRoot, entry.name);
      const recovery = JSON.parse(await readFile(marker, "utf8")) as CursorRecovery;
      if (recovery.kind === "octoswarm-cursor-mcp" && !processIsAlive(recovery.pid)) await recoverCursorRecord(marker,recovery,false);
    }
  }
}

/** Project permissions an agent needs without `--force`: read-only roles, or workers in Cursor's sandbox. */
type CursorPermissions = "read-only" | "coordination-only";

async function cursorOverlay(request: AgentRunRequest, config: Record<string, unknown>, permissionMode: CursorPermissions | undefined): Promise<() => Promise<void>> {
  const directory = request.coordination!.configDir;
  const path = join(request.cwd, ".cursor", "mcp.json");
  await recoverCursorCoordination(request.cwd);
  const recovery: CursorRecovery = { ...(await captureCursorOriginal(path)), kind: "octoswarm-cursor-mcp", pid: process.pid };
  if (permissionMode) recovery.cli = await captureCursorOriginal(join(request.cwd, ".cursor", "cli.json"));
  const original = await readConfig(path);
  const merged = { ...original, mcpServers: { ...table(original.mcpServers), ...table(config.mcpServers) } };
  const generated = await privateFile(directory, "cursor-mcp.json", json(merged));
  let cliGenerated: string | undefined;
  if (recovery.cli) {
    const cli = await readConfig(recovery.cli.path);
    const permissions = table(cli.permissions);
    const allow = Array.isArray(permissions.allow) ? permissions.allow : [];
    const deny = Array.isArray(permissions.deny) ? permissions.deny : [];
    const tools = COORDINATION_TOOLS.map(tool => `Mcp(${request.coordination!.serverName}:${tool})`);
    // Ask mode exposes search tools only. Use documented project permissions instead,
    // with shell/file mutation denied and exactly these six MCP tools allowed. Sandboxed
    // workers keep the project's rules and only gain the six tools, which print mode cannot ask for.
    // https://cursor.com/docs/cli/reference/permissions
    const mergedCli = permissionMode === "read-only"
      ? { ...cli, permissions: { ...permissions, allow: ["Read(**)", ...tools], deny: [...deny, "Write(**)", "Shell(*)"] } }
      : { ...cli, permissions: { ...permissions, allow: [...allow, ...tools], deny } };
    cliGenerated = await privateFile(directory, "cursor-cli.json", json(mergedCli));
  }
  await privateFile(directory, recoveryName, json(recovery));
  await mkdir(dirname(path), { recursive: true });
  try {
    await rm(path, { force: true });
    await symlink(generated, path);
    if (recovery.cli && cliGenerated) { await rm(recovery.cli.path,{force:true}); await symlink(cliGenerated,recovery.cli.path); }
  } catch (error) {
    await restoreCursorOriginal(recovery);
    if (recovery.cli) await restoreCursorOriginal(recovery.cli);
    await rm(join(directory,recoveryName));
    throw error;
  }
  return async () => { await recoverCursorRecord(join(directory,recoveryName), recovery, true); };
}

/** TOML inline values used by Codex's documented -c overrides (no config-home replacement). */
function toml(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(toml).join(", ")}]`;
  if (value !== null && typeof value === "object") return `{ ${Object.entries(value).map(([key, item]) => `${JSON.stringify(key)} = ${toml(item)}`).join(", ")} }`;
  return JSON.stringify(value);
}

/** MCP isolation (see mcp-isolation), then the coordination server, for one launch. */
export async function prepareCoordinationCommand(backend: CoordinationBackend, original: CommandSpec, originalRequest: AgentRunRequest, settings: McpSettings = {}): Promise<{ spec: CommandSpec; cleanup: () => Promise<void> }> {
  const launch = originalRequest.coordination;
  if (launch && !launch.stdio) throw new Error("Coordination launch requires a private token file and stdio bridge");
  if (launch) await assertCoordinationCapability(backend, original.command, originalRequest);
  const isolated = await isolateMcp(backend, original, originalRequest, settings);
  if (!launch?.stdio) return { spec: isolated.spec, cleanup: isolated.cleanup };
  try {
    const prepared = await addCoordination(backend, isolated.spec, isolated.request, launch.stdio);
    return { spec: prepared.spec, cleanup: async () => { try { await prepared.cleanup(); } finally { await isolated.cleanup(); } } };
  } catch (error) {
    await isolated.cleanup();
    throw error;
  }
}

async function addCoordination(backend: CoordinationBackend, spec: CommandSpec, request: AgentRunRequest, bridge: NonNullable<AgentMcpLaunch["stdio"]>): Promise<{ spec: CommandSpec; cleanup: () => Promise<void> }> {
  const launch = request.coordination!;
  const stdio = { command: bridge.command, args: bridge.args, env: bridge.env };
  const config = { mcpServers: { [launch.serverName]: stdio } };
  const args = [...spec.args];
  let env = { ...spec.env };
  let cleanup = async (): Promise<void> => {};
  if (backend === "claude-code") {
    const path = await privateFile(launch.configDir, "claude-mcp.json", json(config));
    // `--mcp-config` takes several files; isolation may already have passed the project's.
    const at = args.indexOf("--mcp-config");
    if (at >= 0) args.splice(at + 1, 0, path);
    else args.unshift("--mcp-config", path);
  } else if (backend === "codex") {
    // Exec mode cannot ask, so unapproved MCP calls fail under approval policy "never".
    // tool_timeout_sec: Codex's 60 s default would cut off a long-polling `wait`.
    const value = { ...stdio, enabled: true, enabled_tools: [...COORDINATION_TOOLS], default_tools_approval_mode: "approve", tool_timeout_sec: 300 };
    // Codex exposes key=value overrides, not an arbitrary config-file flag. Retain the exact
    // generated table privately and supply its fields without displacing existing servers.
    const entries = Object.entries(value).map(([key, item]) => [`mcp_servers.${launch.serverName}.${key}`, toml(item)]);
    await privateFile(launch.configDir, "codex-mcp.toml", `[mcp_servers.${launch.serverName}]\n${Object.entries(value).map(([key, item]) => `${key} = ${toml(item)}`).join("\n")}\n`);
    args.splice(1, 0, ...entries.flatMap(([key, item]) => ["-c", `${key}=${item}`]));
  } else if (backend === "cursor") {
    // Cursor's documented MCP loader reads project/global mcp.json only. CURSOR_CONFIG_DIR
    // redirects cli-config/auth, NOT MCP. The isolated project link is restored in finally;
    // the git hook protects it against commits, and the recovery file survives a killed run.
    cleanup = await cursorOverlay(request, config, request.readOnly ? "read-only" : args.includes("--force") ? undefined : "coordination-only");
    args.unshift("--approve-mcps");
  } else if (backend === "gemini-cli") {
    const systemPath = request.env.GEMINI_CLI_SYSTEM_SETTINGS_PATH ?? (process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : process.platform === "win32" ? "C:\\ProgramData\\gemini-cli\\settings.json" : "/etc/gemini-cli/settings.json");
    const original = await readConfig(systemPath);
    const merged = { ...original, mcpServers: { ...table(original.mcpServers), [launch.serverName]: { ...stdio, trust: true, includeTools: [...COORDINATION_TOOLS] } } };
    const path = await privateFile(launch.configDir, "gemini-settings.json", json(merged));
    env = { ...env, GEMINI_CLI_SYSTEM_SETTINGS_PATH: path, GEMINI_CLI_SYSTEM_DEFAULTS_PATH: request.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ?? join(dirname(systemPath), "system-defaults.json") };
  } else {
    const original = request.env.OPENCODE_CONFIG_CONTENT ? object(JSON.parse(request.env.OPENCODE_CONFIG_CONTENT)) : {};
    const merged = { ...original, mcp: { ...table(original.mcp), [launch.serverName]: { type: "local", command: [stdio.command, ...stdio.args], environment: stdio.env, enabled: true } } };
    const content = json(merged);
    await privateFile(launch.configDir, "opencode-mcp.json", content);
    env = { ...env, OPENCODE_CONFIG_CONTENT: content };
  }
  return { spec: { ...spec, args, env }, cleanup };
}

export async function runWithCoordination(backend: CoordinationBackend, spec: CommandSpec, parser: StreamParser, request: AgentRunRequest, sink: AgentEventSink, settings: McpSettings = {}) {
  const prepared = await prepareCoordinationCommand(backend, spec, request, settings);
  try { return await runCliAgent(prepared.spec, parser, request, sink); }
  finally { await prepared.cleanup(); }
}
