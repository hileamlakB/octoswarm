import { execFile } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, describe, expect, it } from "vitest";
import { AdapterRegistry, BACKENDS } from "../src/agents/registry.js";
import { probeBackend } from "../src/agents/probe.js";
import { describeBackendFailure } from "../src/agents/failure.js";
import { applyBinaryOverrides, BINARY_ENV_VARS, DEFAULT_CONFIG, mergeConfig, parseRoleFlag } from "../src/config/config.js";
import type { AgentAdapter, AgentRunRequest } from "../src/agents/adapter.js";
import { backendIdentity } from "../ui/src/lib/backends.js";

const exec = promisify(execFile);
const dir = mkdtempSync(join(tmpdir(), "octo-backends-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const newBackends = ["cursor", "gemini-cli", "opencode"];
const missing = join(dir, "not-installed");
const fake = join(dir, "fake-cli.cjs");
writeFileSync(fake, `#!${process.execPath}\nif (process.argv.includes('--version')) console.log('fixture-cli 1.0'); else { console.log('not JSON'); console.log('null'); console.log(JSON.stringify({type:'result',subtype:'success',result:process.cwd()+' '+process.env.FIXTURE_VALUE,session_id:'local'})); }\n`);
chmodSync(fake, 0o755);
const env = { PATH: process.env.PATH ?? "", HOME: dir };
const options = { env, cwd: dir, rawLogPath: join(dir, "probe.jsonl") };
const request = (overrides: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  agentId: "test", prompt: "brief", model: "model", cwd: dir, env, readOnly: false,
  allowSubagents: false, writableDirs: [], extraArgs: [], timeoutMs: 3000,
  rawLogPath: join(dir, "run.jsonl"), signal: new AbortController().signal, ...overrides,
});
const doctor = (configPath: string, args: string[] = [], extraEnv = {}) => exec(process.execPath,
  ["--import", "tsx", resolve("src/cli.ts"), "doctor", "--repo", dir, "--config", configPath, ...args], { env: { ...env, ...extraEnv } });
const allMissing = () => Object.fromEntries(BACKENDS.map(b => [b, { command: missing }]));

describe("backend registration and role configuration", () => {
  it.each(newBackends)("supports %s as planner, worker and arbitrary profile", backend => {
    const model = backend === "opencode" ? "provider/model:variant" : "model";
    const profile = parseRoleFlag(`${backend}:${model}`);
    const config = mergeConfig(DEFAULT_CONFIG, {
      roles: { planner: profile, worker: profile, reviewer: { ...profile, extraArgs: ["--extra"] } },
      backends: { [backend]: { command: "/configured/cli", extraArgs: ["--backend-extra"] } },
    });
    for (const role of ["planner", "worker", "reviewer"]) expect(config.roles[role]).toMatchObject({ backend, model });
    const registry = new AdapterRegistry(config.backends);
    expect(registry.get(backend)).toMatchObject({ name: backend, command: "/configured/cli" });
    expect(registry.get(backend)).toBe(registry.get(backend));
  });
  it.each(newBackends)("applies %s executable precedence without losing extra args", backend => {
    const variable = BINARY_ENV_VARS[backend]!;
    const config = mergeConfig(DEFAULT_CONFIG, { backends: { [backend]: { command: "/config", extraArgs: ["--extra"] } } });
    applyBinaryOverrides(config, {}, {});
    expect(config.backends[backend]?.command).toBe("/config");
    applyBinaryOverrides(config, {}, { [variable]: "~/env-cli", HOME: "/home/test" });
    expect(config.backends[backend]?.command).toBe("/home/test/env-cli");
    applyBinaryOverrides(config, { [backend]: "/flag" }, { [variable]: "/ignored" });
    expect(config.backends[backend]).toMatchObject({ command: "/flag", extraArgs: ["--extra"] });
  });
  it("retains default roles and existing tracker labels, marks and light/dark tints", () => {
    expect(DEFAULT_CONFIG.roles.planner.backend).toBe("codex");
    expect(DEFAULT_CONFIG.roles.worker.backend).toBe("claude-code");
    const css = readFileSync(resolve("ui/src/styles.css"), "utf8");
    for (const [id, label, mark, tint] of [["cursor", "Cursor CLI", "CU", "cursor"], ["gemini-cli", "Gemini CLI", "GM", "gemini"], ["opencode", "OpenCode", "OC", "opencode"]]) {
      expect(backendIdentity(id!)).toEqual({ id, label, mark, tint });
      expect(css).toContain(`.tint-${tint} { --tint: var(--tint-${tint}); }`);
      expect(css.match(new RegExp(`--tint-${tint}:`, "g"))).toHaveLength(2);
    }
  });
});

describe("offline diagnostics and process integration", () => {
  it.each(newBackends)("reports missing %s binaries in preflight and direct runs", async backend => {
    const adapter = new AdapterRegistry({ [backend]: { command: missing } }).get(backend);
    const result = await probeBackend(adapter, { backend, model: "model" }, options);
    expect(result).toMatchObject({ ok: false, failure: { kind: "missing_binary" } });
    expect(result.error).toContain("not installed or not on PATH");
    const flag = backend === "gemini-cli" ? "gemini" : backend;
    expect(describeBackendFailure(result.failure!, backend, "model")).toContain(`--${flag}-bin`);
    expect(await adapter.run(request({ rawLogPath: join(dir, `${backend}-missing.jsonl`) }), () => {})).toMatchObject({ ok: false, exitCode: null, error: expect.stringContaining("ENOENT") });
  });
  it("turns version/run exceptions into probe failures", async () => {
    const adapter: AgentAdapter = { name: "broken", version: async () => { throw new Error("broken executable"); }, run: async () => { throw new Error("run failed"); } };
    expect(await probeBackend(adapter, { backend: "broken", model: "m" }, options)).toMatchObject({ ok: false, error: "broken executable" });
    adapter.version = async () => "v1";
    expect(await probeBackend(adapter, { backend: "broken", model: "m" }, options)).toMatchObject({ ok: false, error: "run failed" });
  });
  it("preserves cwd/environment/raw logging and ignores malformed JSONL", async () => {
    const adapter = new AdapterRegistry({ cursor: { command: fake } }).get("cursor");
    const rawLogPath = join(dir, "local.jsonl");
    const result = await adapter.run(request({ env: { ...env, FIXTURE_VALUE: "sentinel" }, rawLogPath }), () => {});
    expect(result).toMatchObject({ ok: true, finalText: `${realpathSync(dir)} sentinel`, sessionId: "local", exitCode: 0, aborted: false, timedOut: false });
    expect(readFileSync(rawLogPath, "utf8")).toContain("not JSON\nnull\n");
  });
  it("doctor ignores unselected missing/broken binaries when selected roles work", async () => {
    const configPath = join(dir, "doctor.json");
    const backends = allMissing();
    backends.cursor = { command: fake };
    backends.codex = { command: "/usr/bin/false" };
    writeFileSync(configPath, JSON.stringify({ roles: { planner: { backend: "cursor", model: "m" }, worker: { backend: "cursor", model: "m" } }, backends }));
    const { stdout } = await doctor(configPath);
    expect(stdout).toMatch(/gemini-cli\s+not installed/);
    expect(stdout).toMatch(/opencode\s+not installed/);
    expect(stdout).toContain("version check failed");
    expect(stdout).toMatch(/^\s+m\s+ok$/m);
  });
  it("doctor fails when the selected backends are missing", async () => {
    const configPath = join(dir, "missing-doctor.json");
    writeFileSync(configPath, JSON.stringify({ roles: { planner: { backend: "gemini-cli", model: "m" }, worker: { backend: "opencode", model: "p/m" } }, backends: allMissing() }));
    await expect(doctor(configPath)).rejects.toMatchObject({
      code: 1,
      stdout: expect.stringMatching(/gemini-cli\s+not installed[\s\S]*\bm\s+not probed \(CLI not installed\)[\s\S]*opencode\s+not installed[\s\S]*p\/m\s+not probed \(CLI not installed\)/),
    });
  });
  it("CLI accepts new role/binary flags with precedence over environment and config", async () => {
    const configPath = join(dir, "flags.json");
    writeFileSync(configPath, JSON.stringify({ backends: allMissing() }));
    const { stdout } = await doctor(configPath, ["--no-probe", "--gemini-bin", fake, "--opencode-bin", fake, "--planner", "gemini-cli:model", "--worker", "opencode:provider/model"], { OCTOSWARM_GEMINI_BIN: missing, OCTOSWARM_OPENCODE_BIN: missing });
    expect(stdout).toMatch(/gemini-cli\s+fixture-cli 1.0/);
    expect(stdout).toMatch(/opencode\s+fixture-cli 1.0/);
    expect(stdout).toMatch(/^\s+provider\/model\s+not probed$/m);
    expect(stdout).toContain("planner: gemini-cli / model");
    const help = await exec(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "--help"], { env });
    expect(help.stdout).toContain("--gemini-bin");
    expect(help.stdout).toContain("--opencode-bin");
  });
});
