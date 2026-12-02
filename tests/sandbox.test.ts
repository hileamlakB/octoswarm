import { execFile, execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest, AgentStreamEvent } from "../src/agents/adapter.js";
import { CodexAdapter } from "../src/agents/codex.js";
import { classifyBackendFailure, describeBackendFailure } from "../src/agents/failure.js";
import { probeSandbox } from "../src/agents/probe.js";
import { SandboxWatch } from "../src/agents/sandbox.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, type FakeOptions } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const exec = promisify(execFile);
const BWRAP = "bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted";

/**
 * A stand-in `codex` that answers the liveness probe, and fails every shell command with the
 * bubblewrap error unless run with --dangerously-bypass-approvals-and-sandbox. After the failed
 * command it keeps running, as a real agent would, until it is stopped.
 */
function fakeCodex(dir: string): { command: string; argsLog: string } {
  const command = join(dir, "codex");
  const argsLog = join(dir, "codex-args.log");
  writeFileSync(
    command,
    `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 9.9.9"); process.exit(0); }
fs.appendFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args) + "\\n");
const prompt = fs.readFileSync(0, "utf8");
const emit = (record) => console.log(JSON.stringify(record));
emit({ type: "thread.started", thread_id: "t1" });
if (!prompt.includes("octoswarm-sandbox-ok")) {
  emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "OK" } });
  emit({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 1 } });
  process.exit(0);
}
emit({ type: "item.started", item: { id: "c1", type: "command_execution", command: "echo octoswarm-sandbox-ok" } });
if (args.includes("--dangerously-bypass-approvals-and-sandbox")) {
  emit({ type: "item.completed", item: { id: "c1", type: "command_execution", aggregated_output: "octoswarm-sandbox-ok\\n", exit_code: 0 } });
  emit({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "octoswarm-sandbox-ok" } });
  emit({ type: "turn.completed", usage: { input_tokens: 20, output_tokens: 2 } });
  process.exit(0);
}
emit({ type: "item.completed", item: { id: "c1", type: "command_execution", aggregated_output: ${JSON.stringify(`${BWRAP}\n`)}, exit_code: 1 } });
setTimeout(() => {}, 60_000);
`,
  );
  chmodSync(command, 0o755);
  return { command, argsLog };
}

describe("SandboxWatch", () => {
  const call = (callId: string, name = "shell"): AgentStreamEvent => ({ kind: "tool_call", callId, name, input: "ls", files: [] });
  const result = (callId: string, ok: boolean, output: string): AgentStreamEvent => ({ kind: "tool_result", callId, ok, output });

  it("stops at the first command whose sandbox could not start", () => {
    const watch = new SandboxWatch();
    expect(watch.inspect(call("c1"))).toBeUndefined();
    expect(watch.inspect(result("c1", false, `${BWRAP}\n`))).toBe(`Sandbox could not start: ${BWRAP}`);
  });

  it("ignores sandbox-like output once a shell command has worked", () => {
    const watch = new SandboxWatch();
    watch.inspect(call("c1"));
    watch.inspect(result("c1", true, "README.md"));
    watch.inspect(call("c2"));
    expect(watch.inspect(result("c2", false, BWRAP))).toBeUndefined();
  });

  it("does not count a non-shell tool as proof the sandbox works", () => {
    const watch = new SandboxWatch();
    watch.inspect(call("r1", "Read"));
    watch.inspect(result("r1", true, "file contents"));
    watch.inspect(call("c1", "Bash"));
    expect(watch.inspect(result("c1", false, "bwrap: setting up uid map: Permission denied"))).toContain("Sandbox could not start");
  });

  it("treats repeated sandbox denials with no successful command as systematic", () => {
    const watch = new SandboxWatch();
    for (const id of ["c1", "c2"]) {
      watch.inspect(call(id));
      expect(watch.inspect(result(id, false, "sandbox denied exec error, exit code: 1"))).toBeUndefined();
    }
    watch.inspect(call("c3"));
    expect(watch.inspect(result("c3", false, "sandbox denied exec error, exit code: 1"))).toContain("Sandbox denied every command");
  });

  it("leaves ordinary command failures alone", () => {
    const watch = new SandboxWatch();
    for (const id of ["c1", "c2", "c3", "c4"]) {
      watch.inspect(call(id));
      expect(watch.inspect(result(id, false, "npm ERR! test failed"))).toBeUndefined();
    }
  });
});

describe("sandbox failures are systematic backend errors", () => {
  it("classifies them and names the Codex bypass remedy", () => {
    const failure = classifyBackendFailure(`Sandbox could not start: ${BWRAP}`);
    expect(failure?.kind).toBe("sandbox");
    expect(classifyBackendFailure(`exec failed (stderr: ${BWRAP})`)?.kind).toBe("sandbox");
    const message = describeBackendFailure(failure!, "codex", "gpt-6-astra");
    expect(message).toContain("sandbox cannot run commands");
    expect(message).toContain('"sandbox": "bypass"');
    expect(describeBackendFailure(failure!, "gemini-cli", "m")).toContain("backends.gemini-cli.extraArgs");
    expect(describeBackendFailure(failure!, "cursor", "m")).toContain('"sandbox": "enabled"');
  });

  it("stops a Codex agent at the first bubblewrap error instead of letting it continue", async () => {
    const dir = tempDir("octo-sandbox-");
    const { command } = fakeCodex(dir);
    const request: AgentRunRequest = {
      agentId: "planner-1", prompt: "Plan. octoswarm-sandbox-ok", cwd: dir, model: "gpt-test", extraArgs: [], readOnly: true,
      allowSubagents: false, writableDirs: [], env: { PATH: process.env.PATH ?? "" }, rawLogPath: join(dir, "raw.jsonl"),
      signal: new AbortController().signal,
    };
    const started = Date.now();
    const result = await new CodexAdapter({ command }).run(request, () => {});
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.ok).toBe(false);
    expect(result.error).toBe(`Sandbox could not start: ${BWRAP}`);
    expect(classifyBackendFailure(result.error)?.kind).toBe("sandbox");
  });

  it("probes the sandbox the way planners run, and passes once it is bypassed", async () => {
    const dir = tempDir("octo-sandbox-");
    const { command, argsLog } = fakeCodex(dir);
    const options = { env: { PATH: process.env.PATH ?? "" }, cwd: dir, rawLogPath: join(dir, "probe.jsonl") };
    const sandboxed = new CodexAdapter({ command });
    const failed = await probeSandbox(sandboxed, sandboxed.shellProbe, { backend: "codex", model: "gpt-test" }, options);
    expect(failed).toMatchObject({ ok: false, verified: false, failure: { kind: "sandbox" } });
    const args = JSON.parse(readFileSync(argsLog, "utf8").trim().split("\n").at(-1)!) as string[];
    expect(args.join(" ")).toContain("-s read-only");
    expect(args).toContain("--ephemeral");

    const bypassed = new CodexAdapter({ command, sandbox: "bypass" });
    const passed = await probeSandbox(bypassed, bypassed.shellProbe, { backend: "codex", model: "gpt-test" }, options);
    expect(passed).toMatchObject({ ok: true, verified: true });
    expect(bypassed.shellProbe.label).toBe("sandbox bypassed");
  });

  it("doctor runs a shell command through the sandbox and reports the failure with its remedy", async () => {
    const dir = tempDir("octo-sandbox-doctor-");
    const { command } = fakeCodex(dir);
    const missing = join(dir, "not-installed");
    const backends = Object.fromEntries(["claude-code", "cursor", "gemini-cli", "opencode"].map((backend) => [backend, { command: missing }]));
    const roles = { planner: { backend: "codex", model: "gpt-test" }, worker: { backend: "codex", model: "gpt-test" } };
    const catalog = { discover: [], probeCacheHours: 0 };
    const doctor = (name: string, codex: object) => {
      const configPath = join(dir, `${name}.json`);
      writeFileSync(configPath, JSON.stringify({ roles, catalog, backends: { ...backends, codex: { command, ...codex } } }));
      return exec(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "doctor", "--repo", dir, "--config", configPath], { env: { PATH: process.env.PATH ?? "", HOME: dir } });
    };

    const failing = await doctor("sandboxed", {}).then(() => undefined, (error: { code: number; stdout: string }) => error);
    expect(failing?.code).toBe(1);
    expect(failing?.stdout).toMatch(/gpt-test\s+FAILED \(sandbox check failed\)/);
    expect(failing?.stdout).toMatch(/sandbox\s+FAILED \(shell command via gpt-test, read-only sandbox, as planners run: Sandbox could not start: bwrap: loopback: Failed RTM_NEWADDR/);
    expect(failing?.stdout).toContain('"backends": { "codex": { "sandbox": "bypass" } }');

    const { stdout } = await doctor("bypassed", { sandbox: "bypass" });
    expect(stdout).toMatch(/gpt-test\s+ok/);
    expect(stdout).toMatch(/sandbox\s+ok \(shell command via gpt-test, sandbox bypassed\)/);
  });
});

describe("orchestrator fail-fast on sandbox errors", () => {
  function setup(fake: FakeOptions, overrides: Partial<Config> = {}) {
    const repo = tempDir("octo-sandbox-run-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "# test\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
    const config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker"];
    const adapter = new FakeAdapter(() => ({ summary: "done", goalComplete: true, tasks: [] }), undefined, fake);
    const registry = new AdapterRegistry();
    registry.register(adapter);
    return { adapter, options: { repo, config: { ...config, ...overrides }, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
  }

  it("fails before planning when the preflight sandbox check cannot run a command", async () => {
    const { adapter, options } = setup({ sandboxError: BWRAP }, { preflight: true });
    const orchestrator = await Orchestrator.create("Sandbox goal", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("sandbox cannot run commands");
    expect(outcome.reason).toContain(BWRAP);
    expect(adapter.calls).toContain("sandbox");
    expect(adapter.calls.some((call) => call.startsWith("plan:"))).toBe(false);
    const catalog = readEvents(runPaths(orchestrator.runDir).events).find((event) => event.type === "catalog");
    expect(catalog).toBeUndefined();
  });

  it("runs the sandbox check once per backend and plans when it passes", async () => {
    const { adapter, options } = setup({}, { preflight: true });
    const orchestrator = await Orchestrator.create("Sandbox ok", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call === "sandbox")).toHaveLength(1);
    const catalog = readEvents(runPaths(orchestrator.runDir).events).find((event) => event.type === "catalog");
    expect(catalog?.type === "catalog" && catalog.backends[0]?.sandbox).toMatchObject({ status: "ok", label: "fake sandbox" });
  });

  it("does not retry a planner whose sandbox could not start", async () => {
    const { adapter, options } = setup({ plannerError: `Sandbox could not start: ${BWRAP}` });
    const outcome = await (await Orchestrator.create("Planner sandbox", options)).execute();
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("sandbox cannot run commands");
    expect(adapter.calls).toEqual(["plan:1"]);
  });
});
