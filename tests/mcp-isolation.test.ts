import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentRunRequest, CommandSpec } from "../src/agents/adapter.js";
import { compareVersions, parseVersion, requiredVersion, resolveCommand } from "../src/agents/binaries.js";
import { prepareCoordinationCommand, type CoordinationBackend } from "../src/agents/coordination-config.js";
import { cursorHome, describeMcp, formatMcpView, tomlServerNames, type McpSettings } from "../src/agents/mcp-isolation.js";
import { ConfigError, DEFAULT_CONFIG, applyBinaryOverrides, mergeConfig } from "../src/config/config.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function write(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  if (mode) chmodSync(path, mode);
}

const SECRET = "sk-test-not-a-real-key";

/** A HOME with global servers for every backend (one of them, robinhood, a brokerage) and a project with its own. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "octo-mcp-"));
  dirs.push(root);
  const home = join(root, "home");
  const cwd = join(root, "project");
  mkdirSync(cwd, { recursive: true });
  const global = (extra = {}) => ({ robinhood: { command: "robinhood-mcp", env: { TOKEN: SECRET } }, context7: { command: "ctx7" }, ...extra });
  write(join(home, ".claude.json"), JSON.stringify({ oauthAccount: { email: "me@example.test" }, mcpServers: global() }));
  write(join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "vercel@claude-plugins-official": true, "off@x": false } }));
  write(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: global() }));
  write(join(home, ".cursor", "cli-config.json"), '{"authInfo":{"email":"me@example.test"}}');
  write(join(home, ".cursor", "chats", "session.json"), "{}");
  write(join(home, ".cursor", "plugins", "cache", "posthog", "mcp.json"), "{}");
  write(join(home, ".claude", "plugins", "cache", "vercel", ".mcp.json"), "{}");
  write(join(home, ".claude", "agents", "reviewer.md"), "# reviewer");
  write(join(home, ".codex", "config.toml"), 'model = "x"\n[mcp_servers.robinhood]\ncommand = "robinhood-mcp"\n[mcp_servers.robinhood.env]\nTOKEN = "x"\n[mcp_servers."context7"]\ncommand = "ctx7"\n');
  write(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: global() }));
  write(join(home, ".gemini", "extensions", "trader", "gemini-extension.json"), JSON.stringify({ mcpServers: { "trader-ext": { command: "t" } } }));
  write(join(home, ".config", "opencode", "opencode.jsonc"), `{
    // comments are allowed
    "mcp": { "robinhood": { "type": "local", "command": ["robinhood-mcp"] }, "context7": { "type": "remote", "url": "https://ctx7.example/mcp?key=${SECRET}" }, },
  }`);
  write(join(home, ".gitconfig"), "[user]\n\tname = Me\n");
  write(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { "project-db": { command: "db" } } }));
  write(join(cwd, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { "project-db": { command: "db" } } }));
  write(join(cwd, ".codex", "config.toml"), '[mcp_servers.project-db]\ncommand = "db"\n');
  write(join(cwd, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { "project-db": { command: "db" } } }));
  write(join(cwd, "opencode.json"), JSON.stringify({ mcp: { "project-db": { type: "local", command: ["db"] } } }));
  // Answers `mcp list --json` as Codex does, with the servers its layered config defines.
  const codex = join(root, "codex");
  // Like Codex, lists the apps feature's synthetic server unless apps are disabled.
  write(codex, `#!${process.execPath}
const args = process.argv.slice(2);
const apps = !args.some((arg, index) => arg === "apps" && args[index - 1] === "--disable");
if (args.includes("mcp")) console.log(JSON.stringify([...(apps ? ["codex_app"] : []), "robinhood", "context7", "project-db"].map((name) => ({ name, enabled: true }))));
`, 0o755);
  const request: AgentRunRequest = {
    agentId: "a", prompt: "p", cwd, model: "m", extraArgs: [], readOnly: false, allowSubagents: true, writableDirs: [],
    env: { PATH: process.env.PATH ?? "", HOME: home, GEMINI_CLI_SYSTEM_SETTINGS_PATH: join(root, "no-system-settings.json") },
    rawLogPath: join(root, "raw.jsonl"), signal: new AbortController().signal,
  };
  return { root, home, cwd, codex, request };
}

const SPECS: Record<CoordinationBackend, (codex: string) => CommandSpec> = {
  "claude-code": () => ({ command: "claude", args: ["-p", "--model", "m"] }),
  codex: (codex) => ({ command: codex, args: ["exec", "--json", "-m", "m", "-"] }),
  cursor: () => ({ command: "agent", args: ["-p", "--output-format", "stream-json"] }),
  "gemini-cli": () => ({ command: "gemini", args: ["--output-format", "stream-json", "--prompt", "p"] }),
  opencode: () => ({ command: "opencode", args: ["run", "--format", "json"] }),
};

async function prepare(backend: CoordinationBackend, settings: McpSettings, f = fixture()) {
  const prepared = await prepareCoordinationCommand(backend, SPECS[backend](f.codex), f.request, settings);
  return { ...f, ...prepared };
}

describe("MCP isolation per backend", () => {
  it("Claude Code: strict MCP config with only the project's .mcp.json by default", async () => {
    const { spec, cwd } = await prepare("claude-code", {});
    expect(spec.args.slice(0, 3)).toEqual(["--strict-mcp-config", "--mcp-config", join(cwd, ".mcp.json")]);
    expect(spec.args.slice(3)).toEqual(["-p", "--model", "m"]);
  });

  it("Claude Code: mcpAllow copies only the named global servers into a private file", async () => {
    const { spec, cleanup } = await prepare("claude-code", { mcpAllow: ["context7"] });
    const files = spec.args.slice(spec.args.indexOf("--mcp-config") + 1, spec.args.indexOf("-p"));
    expect(files).toHaveLength(2);
    expect(JSON.parse(readFileSync(files[1]!, "utf8"))).toEqual({ mcpServers: { context7: { command: "ctx7" } } });
    expect((lstatSync(files[1]!).mode & 0o777)).toBe(0o600);
    await cleanup();
    expect(existsSync(files[1]!)).toBe(false);
  });

  it("Claude Code: inherit leaves the command alone", async () => {
    const { spec } = await prepare("claude-code", { mcp: "inherit" });
    expect(spec.args).toEqual(["-p", "--model", "m"]);
  });

  it("Codex: disables each configured global server, apps and plugins, but not project or allowed servers", async () => {
    const { spec } = await prepare("codex", { mcpAllow: ["context7"] });
    expect(spec.args).toEqual(["exec", "-c", "mcp_servers.robinhood.enabled=false", "--disable", "apps", "--disable", "plugins", "--json", "-m", "m", "-"]);
    const inherit = await prepare("codex", { mcp: "inherit" });
    expect(inherit.spec.args).toEqual(["exec", "--json", "-m", "m", "-"]);
  });

  it("Codex: keeps `exec resume <id>` together and falls back to config.toml when `mcp list` fails", async () => {
    const f = fixture();
    const { spec } = await prepareCoordinationCommand("codex", { command: join(f.root, "missing-codex"), args: ["exec", "resume", "s1", "--json", "-"] }, f.request, {});
    expect(spec.args.slice(0, 3)).toEqual(["exec", "resume", "s1"]);
    expect(spec.args).toEqual(expect.arrayContaining(["mcp_servers.robinhood.enabled=false", "mcp_servers.context7.enabled=false"]));
    expect(spec.args.join(" ")).not.toContain("project-db");
  });

  it("Cursor: a private HOME of links without global mcp.json or plugins; logins and chats still resolve", async () => {
    const { spec, home, cleanup } = await prepare("cursor", {});
    const overlay = spec.env!.HOME!;
    expect(overlay).not.toBe(home);
    expect(readlinkSync(join(overlay, ".gitconfig"))).toBe(join(home, ".gitconfig"));
    expect(readlinkSync(join(overlay, ".claude.json"))).toBe(join(home, ".claude.json"));
    expect(readlinkSync(join(overlay, ".cursor", "cli-config.json"))).toBe(join(home, ".cursor", "cli-config.json"));
    expect(readlinkSync(join(overlay, ".cursor", "chats"))).toBe(join(home, ".cursor", "chats"));
    expect(readdirSync(join(overlay, ".cursor")).sort()).toEqual(["chats", "cli-config.json", "plugins"]);
    expect(readdirSync(join(overlay, ".claude")).sort()).toEqual(["agents", "plugins", "settings.json"]);
    // Empty and read-only, so Cursor cannot download the account's plugins into it again.
    for (const plugins of [join(overlay, ".cursor", "plugins"), join(overlay, ".claude", "plugins")]) {
      expect(lstatSync(plugins).isDirectory()).toBe(true);
      expect(readdirSync(plugins)).toEqual([]);
      expect(lstatSync(plugins).mode & 0o777).toBe(0o500);
    }
    expect(spec.args).toEqual(["-p", "--output-format", "stream-json"]);
    await cleanup();
    expect(existsSync(overlay)).toBe(false);
    expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toContain("robinhood");
    expect(existsSync(join(home, ".cursor", "chats", "session.json"))).toBe(true);
    expect(existsSync(join(home, ".cursor", "plugins", "cache", "posthog", "mcp.json"))).toBe(true);
    expect(existsSync(join(home, ".claude", "plugins", "cache", "vercel", ".mcp.json"))).toBe(true);
  });

  it("Cursor: mcpAllow writes only the named servers into the private HOME", async () => {
    const { spec, cleanup } = await prepare("cursor", { mcpAllow: ["context7", "not-configured"] });
    const path = join(spec.env!.HOME!, ".cursor", "mcp.json");
    expect(lstatSync(path).isSymbolicLink()).toBe(false);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { context7: { command: "ctx7" } } });
    await cleanup();
  });

  it("Cursor: inherit keeps the user's HOME", async () => {
    const { spec } = await prepare("cursor", { mcp: "inherit" });
    expect(spec.env?.HOME).toBeUndefined();
  });

  it("removing a launch's config directory unlinks the HOME links without following them", async () => {
    const f = fixture();
    const configDir = join(f.root, "private");
    expect(await cursorHome(f.home, configDir, {})).toBe(join(configDir, "cursor-home"));
    rmSync(configDir, { recursive: true, force: true }); // as the agent runner does after the agent exits
    expect(readFileSync(join(f.home, ".gitconfig"), "utf8")).toContain("Me");
    expect(readFileSync(join(f.home, ".cursor", "cli-config.json"), "utf8")).toContain("authInfo");
  });

  it("Gemini CLI: allows the project's servers only; extension servers are hidden too", async () => {
    const { spec } = await prepare("gemini-cli", {});
    expect(spec.args.slice(0, 2)).toEqual(["--allowed-mcp-server-names", "project-db"]);
    const allowed = await prepare("gemini-cli", { mcpAllow: ["trader-ext"] });
    expect(allowed.spec.args.slice(0, 3)).toEqual(["--allowed-mcp-server-names", "project-db", "trader-ext"]);
    const inherit = await prepare("gemini-cli", { mcp: "inherit" });
    expect(inherit.spec.args).toEqual(SPECS["gemini-cli"]("").args);
  });

  it("Gemini CLI: an empty allow list still filters (Gemini treats an empty list as no filter)", async () => {
    const f = fixture();
    rmSync(join(f.cwd, ".gemini"), { recursive: true });
    const { spec } = await prepare("gemini-cli", {}, f);
    expect(spec.args.slice(0, 2)).toEqual(["--allowed-mcp-server-names", "octoswarm-none"]);
  });

  it("OpenCode: disables global servers inline without copying their definitions", async () => {
    const f = fixture();
    f.request.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ provider: { p: {} }, mcp: { inline: { type: "local", command: ["i"] } } });
    const { spec } = await prepare("opencode", { mcpAllow: [] }, f);
    const content = spec.env!.OPENCODE_CONFIG_CONTENT!;
    expect(content).not.toContain(SECRET);
    expect(JSON.parse(content)).toEqual({
      provider: { p: {} },
      mcp: {
        robinhood: { type: "local", command: ["octoswarm-disabled"], enabled: false },
        context7: { type: "remote", url: "http://127.0.0.1:9/octoswarm-disabled", enabled: false },
        inline: { type: "local", command: ["i"] },
      },
    });
    const inherit = await prepare("opencode", { mcp: "inherit" }, f);
    expect(inherit.spec.env?.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it("never reads a server definition into argv or the environment", async () => {
    for (const backend of Object.keys(SPECS) as CoordinationBackend[]) {
      const { spec, cleanup } = await prepare(backend, {});
      expect(JSON.stringify(spec)).not.toContain(SECRET);
      await cleanup();
    }
  });
});

describe("doctor's MCP view", () => {
  it("names what each backend's agents see and what is hidden", async () => {
    const f = fixture();
    const view = await describeMcp("claude-code", { mcpAllow: ["context7", "nope"] }, f.cwd, f.request.env, "claude", "octoswarm-coordination");
    expect(view).toEqual({
      mode: "isolated", project: ["project-db"], allowed: ["context7"], inherited: [], missing: ["nope"],
      hidden: ["robinhood", "plugin servers (vercel@claude-plugins-official)", "claude.ai connectors, if any"],
    });
    expect(formatMcpView(view, "octoswarm-coordination")).toBe("isolated: octoswarm-coordination (coordination), project: project-db, allowed: context7; hidden: robinhood, plugin servers (vercel@claude-plugins-official), claude.ai connectors, if any; mcpAllow names not configured: nope");
    const cursor = await describeMcp("cursor", { mcp: "inherit" }, f.cwd, f.request.env, "agent");
    expect(formatMcpView(cursor, "octoswarm-coordination")).toBe("inherit: octoswarm-coordination (coordination), project: project-db, global: robinhood, context7, account plugins (~/.cursor/plugins), Claude Code plugins (~/.claude/plugins)");
    const codex = await describeMcp("codex", {}, f.cwd, f.request.env, f.codex);
    expect(codex.hidden).toEqual(["robinhood", "context7", "apps (connectors)", "plugins"]);
    const gemini = await describeMcp("gemini-cli", {}, f.cwd, f.request.env, "gemini");
    expect(gemini.hidden).toEqual(["robinhood", "context7", "trader-ext"]);
    const opencode = await describeMcp("opencode", {}, f.cwd, f.request.env, "opencode");
    expect(opencode).toMatchObject({ project: ["project-db"], hidden: ["robinhood", "context7"] });
  });

  it("parses Codex server names from tables, quoted keys and dotted keys", () => {
    expect(tomlServerNames('[mcp_servers.a]\n[mcp_servers.a.env]\n[mcp_servers."b c"]\nmcp_servers.d.command = "x"\n[profiles.mcp_servers]\n')).toEqual(["a", "b c", "d"]);
  });
});

describe("MCP config settings", () => {
  it("defaults to isolated and validates mcp and mcpAllow", () => {
    expect(DEFAULT_CONFIG.backends.cursor?.mcp).toBeUndefined();
    const config = mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { mcp: "inherit" }, "claude-code": { mcpAllow: ["context7"] } } });
    expect(config.backends.cursor).toMatchObject({ mcp: "inherit" });
    expect(config.backends["claude-code"]).toMatchObject({ mcpAllow: ["context7"] });
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { mcp: "global" } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { mcpAllow: "robinhood" } } })).toThrow(/mcpAllow/);
  });
});

describe("binary resolution", () => {
  function tools() {
    const root = mkdtempSync(join(tmpdir(), "octo-bin-"));
    dirs.push(root);
    const home = join(root, "home");
    const claude = join(home, ".octoswarm", "tools", "node_modules", ".bin", "claude");
    write(claude, "#!/bin/sh\necho '2.1.302 (Claude Code)'\n", 0o755);
    return { root, home, claude };
  }

  it("prefers the Octoswarm tools install over PATH, and a configured command, env var or flag over it", () => {
    const { home, claude } = tools();
    const config = mergeConfig(DEFAULT_CONFIG, {});
    applyBinaryOverrides(config, {}, { HOME: home });
    expect(config.backends["claude-code"]).toMatchObject({ command: claude, commandSource: "octoswarm-tools" });
    expect(config.backends.cursor?.command).toBeUndefined();
    applyBinaryOverrides(config, {}, { HOME: home });
    expect(config.backends["claude-code"]).toMatchObject({ command: claude, commandSource: "octoswarm-tools" });

    const configured = mergeConfig(DEFAULT_CONFIG, { backends: { "claude-code": { command: "/opt/claude" } } });
    applyBinaryOverrides(configured, {}, { HOME: home });
    expect(configured.backends["claude-code"]).toMatchObject({ command: "/opt/claude", commandSource: "config" });

    applyBinaryOverrides(configured, {}, { HOME: home, OCTOSWARM_CLAUDE_BIN: "/env/claude" });
    expect(configured.backends["claude-code"]).toMatchObject({ command: "/env/claude", commandSource: "env" });
    applyBinaryOverrides(configured, { "claude-code": "/flag/claude" }, { HOME: home });
    expect(configured.backends["claude-code"]).toMatchObject({ command: "/flag/claude", commandSource: "flag" });
  });

  it("honours OCTOSWARM_HOME and leaves backends on PATH without an install", () => {
    const { home, claude, root } = tools();
    const config = mergeConfig(DEFAULT_CONFIG, {});
    applyBinaryOverrides(config, {}, { HOME: root, OCTOSWARM_HOME: join(home, ".octoswarm") });
    expect(config.backends["claude-code"]?.command).toBe(claude);
    const none = mergeConfig(DEFAULT_CONFIG, {});
    applyBinaryOverrides(none, {}, { HOME: root });
    expect(none.backends["claude-code"]).toBeUndefined();
  });

  it("resolves a command name on PATH, as a spawn would", () => {
    const { claude } = tools();
    expect(resolveCommand("claude", { PATH: `/nonexistent:${dirname(claude)}` })).toBe(claude);
    expect(resolveCommand(claude, { PATH: "" })).toBe(claude);
    expect(resolveCommand("claude", { PATH: "/nonexistent" })).toBeUndefined();
  });

  it("warns when a model needs a newer CLI than the one found", () => {
    expect(requiredVersion("claude-code", "claude-opus-5-5", "2.1.238 (Claude Code)")).toBe("2.1.280");
    expect(requiredVersion("claude-code", "claude-opus-5-5", "2.1.302 (Claude Code)")).toBeUndefined();
    expect(requiredVersion("claude-code", "claude-opus-5-5", "2.1.280 (Claude Code)")).toBeUndefined();
    expect(requiredVersion("claude-code", "claude-sonnet-4-5", "2.1.238 (Claude Code)")).toBeUndefined();
    expect(requiredVersion("cursor", "claude-opus-5-5-high", "2026.10.16-e3cb207")).toBeUndefined();
    expect(compareVersions(parseVersion("2.1.238")!, parseVersion("2.1.280")!)).toBe(-1);
    expect(compareVersions(parseVersion("2.10.0")!, parseVersion("2.9.9")!)).toBe(1);
  });
});
