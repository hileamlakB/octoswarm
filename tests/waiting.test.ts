import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentRunRequest } from "../src/agents/adapter.js";
import { ClaudeCodeAdapter, claudeCommand } from "../src/agents/claude-code.js";
import { CodexAdapter, codexCommand } from "../src/agents/codex.js";
import { CursorAdapter } from "../src/agents/cursor.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { shippedTemplatePath } from "../src/prompts/templates.js";
import { AgentRunner } from "../src/orchestrator/agent-runner.js";
import { workerBrief, type WorkerBriefInput } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState, openToolCall } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function start(work: WorkScript, recovery: Partial<Config["recovery"]>) {
  const repo = tempDir("octo-wait-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(() => ({ summary: "one", finishWhenDone: true, tasks: [{ id: "only", title: "Only", objective: "Do it", ownedPaths: [], definitionOfDone: ["done"] }] }), work));
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.maxAttempts = 2;
  config.recovery = { ...config.recovery, retryBaseSeconds: 0, heartbeatSeconds: 1, ...recovery };
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);

describe("the watchdog during long tool calls", () => {
  it("does not stop an agent whose test command is still running", async () => {
    let attempts = 0;
    const work: WorkScript = async (taskId, request, onEvent) => {
      attempts++;
      onEvent({ kind: "tool_call", callId: "t1", name: "Bash", input: "npm test", files: [] });
      await sleep(5_000);
      onEvent({ kind: "tool_result", callId: "t1", ok: true, output: "ok" });
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = start(work, { hungMinutes: 2 / 60, toolHungMinutes: 0 });
    const orchestrator = await Orchestrator.create("Long test", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(attempts).toBe(1);
    expect(eventsOf(orchestrator).some((event) => event.type === "agent_hung")).toBe(false);
  }, 60_000);

  it("still stops one whose tool call outlives toolHungMinutes, naming the tool", async () => {
    const prompts: string[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      prompts.push(request.prompt);
      if (prompts.length > 1) return defaultWork(taskId, request, onEvent);
      onEvent({ kind: "tool_call", callId: "t1", name: "Bash", input: "npx playwright test", files: [] });
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return "abort";
    };
    const { options } = start(work, { hungMinutes: 1 / 60, toolHungMinutes: 3 / 60 });
    const orchestrator = await Orchestrator.create("Hung test", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const hung = eventsOf(orchestrator).find((event) => event.type === "agent_hung");
    expect(hung).toMatchObject({ openTool: "Bash npx playwright test" });
    expect(hung?.type === "agent_hung" && hung.idleSeconds).toBeGreaterThanOrEqual(3);
    expect(prompts[1]).toContain("while running Bash npx playwright test");
    const [line] = hung ? runEventLines(hung) : [];
    expect(line?.text).toContain("while running Bash npx playwright test; stopped");
  }, 60_000);
});

describe("open tool calls in state", () => {
  it("tracks calls until their result, including a running subagent's, and clears them when the agent ends", () => {
    const state = createRunState();
    let seq = 0;
    const ts = (s: number) => `2026-10-18T00:00:${String(s).padStart(2, "0")}Z`;
    const apply = (event: Record<string, unknown>, s = seq) => applyEvent(state, { seq: ++seq, ts: ts(s), ...event } as RunEvent);
    apply({ type: "agent_spawned", agentId: "w1", parentId: "orchestrator", role: "worker", backend: "fake", model: "m", title: "w" });
    apply({ type: "agent_spawned", agentId: "w1/s1", parentId: "w1", role: "subagent", backend: "fake", model: "m", title: "s" });
    apply({ type: "tool_call", agentId: "w1", callId: "a", name: "Bash", input: "npm test", files: [] }, 5);
    apply({ type: "tool_call", agentId: "w1/s1", callId: "b", name: "Bash", input: "sleep 1", files: [] }, 3);
    expect(openToolCall(state, "w1")).toEqual({ ts: ts(3), name: "Bash sleep 1" });
    apply({ type: "tool_result", agentId: "w1/s1", callId: "b", ok: true, output: "" });
    expect(openToolCall(state, "w1")).toEqual({ ts: ts(5), name: "Bash npm test" });
    apply({ type: "tool_result", agentId: "w1", callId: "a", ok: true, output: "" });
    expect(openToolCall(state, "w1")).toBeUndefined();
    apply({ type: "tool_call", agentId: "w1", callId: "c", name: "Bash", input: "x", files: [] });
    apply({ type: "agent_finished", agentId: "w1", status: "done" });
    expect(state.agents.w1?.openTools).toBeUndefined();
  });
});

describe("Claude Code waiting settings", () => {
  const request: AgentRunRequest = {
    agentId: "w",
    prompt: "p",
    cwd: "/w",
    model: "m",
    extraArgs: [],
    readOnly: false,
    allowSubagents: false,
    writableDirs: [],
    env: {},
    rawLogPath: "/tmp/raw",
    signal: new AbortController().signal,
  };

  it("raises the foreground Bash cap to the tool limit unless the user set one, and sets the cache lifetime only on request", () => {
    expect(claudeCommand({ ...request, toolTimeoutMs: 7_200_000 }, {}).env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1", BASH_MAX_TIMEOUT_MS: "7200000" });
    expect(claudeCommand({ ...request, toolTimeoutMs: 7_200_000, env: { BASH_MAX_TIMEOUT_MS: "60000" } }, {}).env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(claudeCommand(request, { promptCacheTtl: "1h" }).env).toMatchObject({ ENABLE_PROMPT_CACHING_1H: "1" });
    expect(claudeCommand(request, { promptCacheTtl: "5m" }).env).toMatchObject({ FORCE_PROMPT_CACHING_5M: "1" });
    expect(claudeCommand(request, { backgroundTasks: "native" }).env).toBeUndefined();
  });

  it("parses the settings", () => {
    expect(DEFAULT_CONFIG.recovery.toolHungMinutes).toBe(120);
    expect(mergeConfig(DEFAULT_CONFIG, { recovery: { toolHungMinutes: 0 } }).recovery.toolHungMinutes).toBe(0);
    expect(mergeConfig(DEFAULT_CONFIG, { backends: { "claude-code": { promptCacheTtl: "1h" } } }).backends["claude-code"]?.promptCacheTtl).toBe("1h");
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { "claude-code": { promptCacheTtl: "2h" } } })).toThrow(/"5m" or "1h"/);
  });

});

describe("cache-safe waits and output caps", () => {
  const request: AgentRunRequest = { agentId: "w", prompt: "p", cwd: "/w", model: "m", extraArgs: [], readOnly: false, allowSubagents: false, writableDirs: [], env: {}, rawLogPath: "/tmp/raw", signal: new AbortController().signal };
  const brief = (extra: Partial<WorkerBriefInput> = {}): string =>
    workerBrief({
      template: readFileSync(shippedTemplatePath("worker"), "utf8"),
      task: { id: "t", title: "T", objective: "Do it", ownedPaths: [], dependsOn: [], definitionOfDone: ["done"], budget: {}, profile: "worker", revision: 1 },
      branch: "b",
      integrationBranch: "main",
      memory: { text: "", slices: [] },
      attempt: 1,
      subagents: "off",
      ...extra,
    });

  it("defaults to a 4000-token output cap, 240-second checks and a 200-second heavy wait, and validates them", () => {
    expect(DEFAULT_CONFIG.context).toMatchObject({ maxToolOutputTokens: 4000, pollSeconds: 240 });
    expect(DEFAULT_CONFIG.resources.heavy.maxWaitSeconds).toBe(200);
    const tuned = mergeConfig(DEFAULT_CONFIG, { context: { maxToolOutputTokens: 0, pollSeconds: 3000 }, resources: { heavy: { maxWaitSeconds: 0 } } });
    expect(tuned.context).toMatchObject({ maxToolOutputTokens: 0, pollSeconds: 3000 });
    expect(tuned.resources.heavy.maxWaitSeconds).toBe(0);
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { maxToolOutputTokens: 100 } })).toThrow(/at least 500/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { pollSeconds: 5 } })).toThrow(/pollSeconds/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxWaitSeconds: -1 } } })).toThrow(/maxWaitSeconds/);
  });

  it("caps shell output with each CLI's own setting, leaving a user's Claude Code setting alone", () => {
    expect(claudeCommand({ ...request, maxToolOutputTokens: 4000 }, {}).env).toMatchObject({ BASH_MAX_OUTPUT_LENGTH: "16000" });
    expect(claudeCommand({ ...request, maxToolOutputTokens: 4000, env: { BASH_MAX_OUTPUT_LENGTH: "50000" } }, {}).env?.BASH_MAX_OUTPUT_LENGTH).toBeUndefined();
    expect(claudeCommand(request, {}).env?.BASH_MAX_OUTPUT_LENGTH).toBeUndefined();
    const args = codexCommand({ ...request, maxToolOutputTokens: 4000 }, {}).args;
    expect(args[args.indexOf("tool_output_token_limit=4000") - 1]).toBe("-c");
    expect(codexCommand(request, {}).args.join(" ")).not.toContain("tool_output_token_limit");
    expect([new ClaudeCodeAdapter().capsToolOutput, new CodexAdapter().capsToolOutput, (new CursorAdapter() as AgentAdapter).capsToolOutput]).toEqual([true, true, undefined]);
  });

  it("passes the cap to every agent the runner starts, and nothing when it is 0", async () => {
    const seen: (number | undefined)[] = [];
    const adapter: AgentAdapter = {
      name: "probe",
      async run(runRequest) {
        seen.push(runRequest.maxToolOutputTokens);
        return { ok: true, finalText: "done", exitCode: 0, timedOut: false, aborted: false };
      },
      async version() {
        return "1";
      },
    };
    const dir = tempDir("octo-cap-");
    const launch = { agentId: "w1", parentId: "orchestrator", role: "worker" as const, title: "w", profile: { backend: "probe", model: "m" }, prompt: "p", cwd: dir, readOnly: false, allowSubagents: false, writableDirs: [], timeoutMs: 10_000 };
    const log = new EventLog(join(dir, "events.jsonl"));
    await new AgentRunner(log, dir, {}, {}, undefined, undefined, undefined, undefined, undefined, 4000).run(adapter, launch, new AbortController().signal);
    await new AgentRunner(log, dir, {}, {}).run(adapter, { ...launch, agentId: "w2" }, new AbortController().signal);
    expect(seen).toEqual([4000, undefined]);
  });

  it("tells workers to background long commands and check within the poll interval, read in ranges, and retry a queued heavy command", () => {
    const text = brief({ pollSeconds: 240, heavyWaitSeconds: 200, maxToolOutputTokens: 4000 });
    expect(text).toContain("keep every tool call under 240 seconds");
    expect(text).toContain("`timeout 240 sh -c 'while kill -0 <pid> 2>/dev/null; do sleep 10; done'; tail -n 30 /tmp/<name>.log`");
    expect(text).toContain("`sed -n '<from>,<to>p' <file>`");
    expect(text).toContain("truncated to about 4000 tokens");
    expect(text).toContain("within 200 seconds stops with exit code 75");
    expect(text).toContain("OCTOSWARM_HEAVY_MAX_WAIT=0");
    expect(text).not.toMatch(/godot|blender/);

    const plain = brief();
    expect(plain).toContain("keep every tool call under 240 seconds");
    expect(plain).not.toContain("truncated to about");
    expect(plain).not.toContain("exit code 75");

    const commands = [
      `nohup sh -c 'true; echo "exit code $?"' > /tmp/x.log 2>&1 & echo $!`,
      "timeout 240 sh -c 'while kill -0 1 2>/dev/null; do sleep 10; done'; tail -n 30 /tmp/x.log",
      "timeout 240 sh -c 'until true; do sleep 5; done'",
    ];
    for (const command of commands) expect(spawnSync("sh", ["-n", "-c", command]).status).toBe(0);
  });
});
