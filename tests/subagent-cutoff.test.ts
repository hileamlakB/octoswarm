import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeAdapter, ClaudeStreamParser, backgroundTaskEnv, claudeCommand } from "../src/agents/claude-code.js";
import { CodexAdapter, CodexStreamParser } from "../src/agents/codex.js";
import { SubagentTracker } from "../src/agents/open-subagents.js";
import type { AgentAdapter, AgentRunRequest, AgentStreamEvent } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { CUT_OFF_SUMMARY, type RunEvent, type RunEventInput } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import { cutOffMessage, unfinishedEvidence, unfinishedReason } from "../src/orchestrator/continuation.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { agentDisplayStatus, statusLabel } from "../ui/src/lib/format.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { ofKind, parseFixture, tempDir } from "./helpers.js";

function track(events: AgentStreamEvent[], tracker = new SubagentTracker()): SubagentTracker {
  for (const event of events) tracker.observe(event);
  return tracker;
}

describe("open subagents from the Claude stream", () => {
  it("keeps a background subagent open past its 'Async agent launched' result and reports the harness stop", () => {
    const parser = new ClaudeStreamParser();
    const events = parseFixture(parser, "claude-background-cutoff.jsonl");
    const ref = "toolu_017dfa7SqCftjRqZjuK1UCpv";
    expect(ofKind(events, "subagent_started")).toEqual([expect.objectContaining({ ref, title: "Build mock env for bot self-test", parentRef: undefined })]);
    expect(ofKind(events, "tool_call").filter((call) => call.agentRef === ref).map((call) => call.name)).toEqual(["Bash", "Write"]);
    expect(ofKind(events, "subagent_finished")).toEqual([expect.objectContaining({ ref, ok: false, stopped: true, summary: "Build mock env for bot self-test" })]);
    expect(parser.finish()).toMatchObject({ ok: true, sessionId: "sess-bg-0001" });

    const tracker = track(events);
    expect(tracker.openSubagents()).toEqual([]);
    expect(tracker.stoppedSubagents().map((item) => item.ref)).toEqual([ref]);
    expect(tracker.settle()).toEqual([expect.objectContaining({ ref, title: "Build mock env for bot self-test" })]);
  });

  it("tracks a subagent as open until its task_notification, by parent_tool_use_id alone on older streams", () => {
    const parser = new ClaudeStreamParser();
    const tracker = new SubagentTracker();
    const feed = (record: object): AgentStreamEvent[] => parser.feed(record).map((event) => (tracker.observe(event), event));
    feed({ type: "system", subtype: "init", session_id: "s1" });
    feed({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_bg", name: "Task", input: { description: "Write tests", run_in_background: true } }] } });
    feed({ type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg", content: "Async agent launched successfully.\nagentId: a1" }] } });
    feed({ type: "assistant", parent_tool_use_id: "toolu_bg", message: { content: [{ type: "tool_use", id: "toolu_inner", name: "Bash", input: { command: "ls" } }] } });
    expect(tracker.openSubagents().map((item) => item.ref)).toEqual(["toolu_bg"]);

    const finished = feed({ type: "system", subtype: "task_notification", tool_use_id: "toolu_bg", task_type: "local_agent", status: "completed", summary: "6 tests" });
    expect(finished).toEqual([expect.objectContaining({ kind: "subagent_finished", ok: true })]);
    expect(finished[0]).not.toHaveProperty("stopped", true);
    expect(tracker.openSubagents()).toEqual([]);
    expect(tracker.settle()).toEqual([]);
  });

  it("still finishes a foreground subagent on its tool result when there are no task records", () => {
    const events = parseFixture(new ClaudeStreamParser(), "claude-subagent.jsonl");
    expect(track(events).settle()).toEqual([]);
  });

  it("maps killed and failed notifications differently", () => {
    const parser = new ClaudeStreamParser();
    for (const ref of ["a", "b"]) parser.feed({ type: "system", subtype: "task_started", tool_use_id: ref, task_type: "local_agent", description: ref });
    const killed = parser.feed({ type: "system", subtype: "task_notification", tool_use_id: "a", status: "killed" });
    const failed = parser.feed({ type: "system", subtype: "task_notification", tool_use_id: "b", status: "failed" });
    expect(killed[0]).toMatchObject({ ok: false, stopped: true });
    expect(failed[0]).toMatchObject({ ok: false });
    expect(failed[0]).not.toHaveProperty("stopped", true);
  });
});

describe("open subagents from Codex collab events", () => {
  it("leaves a spawned sub-agent open when the parent never waits for it", () => {
    const events = parseFixture(new CodexStreamParser(), "codex-spawn-no-wait.jsonl");
    expect(track(events).openSubagents()).toEqual([expect.objectContaining({ ref: "thread-child-bbbb", title: "Write unit tests for src/parse.ts" })]);
  });

  it("closes a sub-agent the parent waited for", () => {
    expect(track(parseFixture(new CodexStreamParser(), "codex-spawn-synthetic.jsonl")).settle()).toEqual([]);
  });

  it("reports a shut-down sub-agent as stopped, not failed", () => {
    const parser = new CodexStreamParser();
    parser.feed({ type: "thread.started", thread_id: "root" });
    const events = parser.feed({
      type: "item.completed",
      item: { id: "i1", type: "collab_tool_call", tool: "close_agent", sender_thread_id: "root", receiver_thread_ids: ["child"], agents_states: { child: { status: "shutdown" } }, status: "completed" },
    });
    expect(ofKind(events, "subagent_finished")).toEqual([expect.objectContaining({ ref: "child", ok: false, stopped: true })]);
  });
});

describe("SubagentTracker stop timing", () => {
  it("treats a stop followed by more root work as deliberate, and a stop at the end as a cut-off", () => {
    let now = 0;
    const tracker = new SubagentTracker(5_000, () => now);
    tracker.observe({ kind: "subagent_started", ref: "a", title: "A" });
    tracker.observe({ kind: "subagent_started", ref: "b", title: "B" });
    tracker.observe({ kind: "subagent_finished", ref: "a", ok: false, stopped: true });
    now = 1_000;
    expect(tracker.observe({ kind: "message", role: "assistant", text: "ok" })).toEqual([]);
    now = 10_000;
    expect(tracker.observe({ kind: "tool_call", callId: "c", name: "Bash", input: "ls", files: [], agentRef: "b" })).toEqual([]);
    expect(tracker.observe({ kind: "tool_call", callId: "d", name: "Bash", input: "ls", files: [] }).map((item) => item.ref)).toEqual(["a"]);
    tracker.observe({ kind: "subagent_finished", ref: "b", ok: false, stopped: true });
    expect(tracker.settle().map((item) => item.ref)).toEqual(["b"]);
  });
});

describe("Claude Code background tasks", () => {
  const request: AgentRunRequest = {
    agentId: "w", prompt: "p", cwd: "/tmp", model: "m", extraArgs: [], readOnly: false, allowSubagents: true,
    writableDirs: [], env: {}, rawLogPath: "/tmp/r.jsonl", signal: new AbortController().signal,
  };

  it("runs subagents in the foreground by default, or waits for background ones on request", () => {
    expect(claudeCommand(request, {}).env).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(backgroundTaskEnv("foreground")).toEqual({ CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" });
    expect(claudeCommand(request, { backgroundTasks: "wait" }).env).toEqual({ CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
    expect(claudeCommand(request, { backgroundTasks: "native" }).env).toBeUndefined();
  });

  it("validates backgroundTasks and maxContinuations in config", () => {
    expect(DEFAULT_CONFIG.recovery.maxContinuations).toBe(2);
    const config = mergeConfig(DEFAULT_CONFIG, { backends: { "claude-code": { backgroundTasks: "wait" } }, recovery: { maxContinuations: 0 } });
    expect(config.backends["claude-code"]?.backgroundTasks).toBe("wait");
    expect(config.recovery.maxContinuations).toBe(0);
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { "claude-code": { backgroundTasks: "later" } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { recovery: { maxContinuations: -1 } })).toThrow(ConfigError);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Continuation flow, through real child processes: a fake CLI prints one scripted turn per call.
 * ---------------------------------------------------------------------------------------------- */

const FAKE_CLI = `#!${process.execPath}
const fs = require("fs");
const turns = JSON.parse(fs.readFileSync(process.env.FAKE_TURNS, "utf8"));
if (process.argv.slice(2).includes("mcp")) { process.stdout.write("[]\\n"); process.exit(0); }
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const log = process.env.FAKE_CALLS;
  const index = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;
  fs.appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), stdin, foreground: process.env.CLAUDE_CODE_DISABLE_BACKGROUND_TASKS }) + "\\n");
  for (const record of turns[Math.min(index, turns.length - 1)]) process.stdout.write(JSON.stringify(record) + "\\n");
});
`;

const SESSION = "sess-fake-1";

function claudeCutOffTurn(finalText: string, ref = "toolu_bg_0001"): object[] {
  return [
    { type: "system", subtype: "init", session_id: SESSION, model: "m" },
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: ref, name: "Agent", input: { description: "Build mock env for bot self-test", run_in_background: true } }] } },
    { type: "system", subtype: "task_started", tool_use_id: ref, task_type: "local_agent", description: "Build mock env for bot self-test", is_backgrounded: true, spawn_depth: 1 },
    { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: ref, content: "Async agent launched successfully." }] } },
    { type: "assistant", parent_tool_use_id: ref, message: { content: [{ type: "tool_use", id: `${ref}_w`, name: "Write", input: { file_path: "env.mjs" } }] } },
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: finalText }] } },
    { type: "system", subtype: "task_updated", patch: { status: "killed" } },
    { type: "system", subtype: "task_notification", tool_use_id: ref, status: "stopped", summary: "Build mock env for bot self-test" },
    { type: "result", subtype: "success", session_id: SESSION, result: finalText, total_cost_usd: 0.5 },
  ];
}

function claudeCleanTurn(finalText: string): object[] {
  return [
    { type: "system", subtype: "init", session_id: SESSION, model: "m" },
    { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: finalText }] } },
    { type: "result", subtype: "success", session_id: SESSION, result: finalText, total_cost_usd: 0.2 },
  ];
}

interface FakeCall {
  args: string[];
  stdin: string;
  foreground?: string;
}

function fakeCli(turns: object[][]) {
  const dir = tempDir("octo-continue-");
  const cli = join(dir, "fake-cli.cjs");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  writeFileSync(join(dir, "turns.json"), JSON.stringify(turns));
  const callsPath = join(dir, "calls.jsonl");
  const log = new EventLog(join(dir, "events.jsonl"));
  const runner = new AgentRunner(log, dir, { PATH: process.env.PATH ?? "", FAKE_TURNS: join(dir, "turns.json"), FAKE_CALLS: callsPath }, {});
  const calls = (): FakeCall[] => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as FakeCall) : []);
  const events = (): RunEvent[] => readEvents(join(dir, "events.jsonl"));
  return { dir, cli, runner, calls, events };
}

function launch(cwd: string, overrides: Partial<AgentLaunch> = {}): AgentLaunch {
  return {
    agentId: "acceptance-campaign-a1",
    parentId: "orchestrator",
    role: "worker",
    title: "Write the mission bot",
    profile: { backend: "claude-code", model: "m" },
    prompt: "# Task acceptance-campaign: Write the mission bot",
    cwd,
    readOnly: false,
    allowSubagents: true,
    writableDirs: [],
    taskId: "acceptance-campaign",
    continuation: { max: 2, handoffPath: join(cwd, "HANDOFF.md") },
    ...overrides,
  };
}

function eventsOf<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

describe("continuation after a worker ends its turn with subagents running", () => {
  it("records the subagent as cut off, resumes the same Claude session, and accepts the finished work", async () => {
    const fake = fakeCli([claudeCutOffTurn("I'm still waiting on the mock-game subagent before I can debug the bot."), claudeCleanTurn("Built the mock env myself and debugged the bot. All tests pass.")]);
    const outcome = await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir), new AbortController().signal);

    expect(outcome).toMatchObject({ continuations: 1, cutOff: [], unfinished: undefined, result: { ok: true, finalText: "Built the mock env myself and debugged the bot. All tests pass." } });
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).not.toContain("--resume");
    expect(calls[0]?.foreground).toBe("1");
    expect(calls[1]?.args).toEqual(expect.arrayContaining(["--resume", SESSION]));
    expect(calls[1]?.stdin).toContain('Your subagent "Build mock env for bot self-test" was still running when you ended your turn and has been stopped.');
    expect(calls[1]?.stdin).toContain("Either redo that work yourself or start it again and wait for its results before finishing.");

    const events = fake.events();
    const childId = "acceptance-campaign-a1/_bg_0001";
    expect(eventsOf(events, "agent_finished").map((event) => [event.agentId, event.status])).toEqual([
      [childId, "cut_off"],
      ["acceptance-campaign-a1", "done"],
    ]);
    const cutOff = eventsOf(events, "subagent_cut_off");
    expect(cutOff).toEqual([{ type: "subagent_cut_off", agentId: "acceptance-campaign-a1", subagentIds: [childId], titles: ["Build mock env for bot self-test"], seq: expect.any(Number), ts: expect.any(String) }]);
    expect(eventsOf(events, "continuation_requested")).toEqual([
      expect.objectContaining({ agentId: "acceptance-campaign-a1", reason: "cut_off", continuation: 1, max: 2, sessionId: SESSION, message: cutOffMessage(["Build mock env for bot self-test"]) }),
    ]);
    expect(eventsOf(events, "agent_session").map((event) => event.resumedFrom)).toEqual([undefined, SESSION]);

    const state = foldEvents(events);
    expect(state.agents[childId]).toMatchObject({ status: "cut_off", summary: CUT_OFF_SUMMARY });
    expect(state.agents["acceptance-campaign-a1"]).toMatchObject({ status: "done", continuations: 1 });
    expect(state.agents["acceptance-campaign-a1"]?.transcript.some((item) => item.kind === "message" && item.role === "user" && item.text.includes("was still running"))).toBe(true);
    expect(state.totals).toMatchObject({ failed: 0, cutOff: 1 });
  });

  it("stops after the continuation limit and accepts with a note when the summary claims nothing unfinished", async () => {
    const fake = fakeCli([claudeCutOffTurn("Reviewed and committed the presentation tests.")]);
    const outcome = await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir), new AbortController().signal);
    expect(fake.calls()).toHaveLength(3);
    expect(outcome).toMatchObject({ continuations: 2, unfinished: undefined, cutOff: [expect.objectContaining({ title: "Build mock env for bot self-test", direct: true })] });
    const events = fake.events();
    expect(eventsOf(events, "continuation_requested").map((event) => event.continuation)).toEqual([1, 2]);
    expect(eventsOf(events, "subagent_cut_off")).toHaveLength(3);
    expect(eventsOf(events, "continuation_ended")).toEqual([expect.objectContaining({ reason: "cut_off", continuations: 2, outcome: "accepted", note: expect.stringContaining("continuation limit (2) reached") })]);
    expect(eventsOf(events, "agent_finished").at(-1)).toMatchObject({ agentId: "acceptance-campaign-a1", status: "done" });
  });

  it("fails the attempt when the summary still says it is waiting after the last continuation", async () => {
    const fake = fakeCli([claudeCutOffTurn("I'm still waiting on the mock-game subagent before I can debug the bot.")]);
    const outcome = await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir), new AbortController().signal);
    expect(outcome.unfinished).toContain("I'm still waiting on the mock-game subagent");
    expect(eventsOf(fake.events(), "continuation_ended")).toEqual([expect.objectContaining({ outcome: "failed" })]);
  });

  it("continues once when only the summary says the work is unfinished", async () => {
    const fake = fakeCli([claudeCleanTurn("Wrote the bot. Still waiting on CI to confirm the nav fix."), claudeCleanTurn("Wrote the bot. Still waiting on CI to confirm the nav fix.")]);
    const outcome = await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir), new AbortController().signal);
    expect(fake.calls()).toHaveLength(2);
    expect(fake.calls()[1]?.stdin).toContain("your summary says the work is not finished");
    expect(outcome).toMatchObject({ continuations: 1, unfinished: expect.stringContaining("Still waiting on CI") });
    const events = fake.events();
    expect(eventsOf(events, "continuation_requested")).toEqual([expect.objectContaining({ reason: "unfinished", evidence: expect.stringContaining("Still waiting on CI") })]);
    expect(eventsOf(events, "continuation_ended")).toEqual([expect.objectContaining({ reason: "unfinished", outcome: "failed", note: expect.stringContaining("already continued once") })]);
  });

  it("reads a handoff written during the turn, and ignores an old one", async () => {
    const fresh = fakeCli([claudeCleanTurn("Done."), claudeCleanTurn("Done.")]);
    const adapter = new ClaudeCodeAdapter({ command: fresh.cli });
    const writing: AgentAdapter = {
      name: "claude-code",
      version: async () => "x",
      run: async (request, sink) => {
        writeFileSync(join(request.cwd, "HANDOFF.md"), request.resumeSessionId ? "## Summary\nAll done.\n" : "## Summary\nOnce the test subagent reports back I'll wire it in.\n");
        return adapter.run(request, sink);
      },
    };
    const outcome = await fresh.runner.run(writing, launch(fresh.dir), new AbortController().signal);
    expect(outcome).toMatchObject({ continuations: 1, unfinished: undefined });

    const stale = fakeCli([claudeCleanTurn("Done.")]);
    writeFileSync(join(stale.dir, "HANDOFF.md"), "## Summary\nI'm still waiting on the subagent.\n");
    utimesSync(join(stale.dir, "HANDOFF.md"), new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    expect(await stale.runner.run(new ClaudeCodeAdapter({ command: stale.cli }), launch(stale.dir), new AbortController().signal)).toMatchObject({ continuations: 0 });
  });

  it("does not continue planners or launches without a policy, but still labels the cut-off", async () => {
    const fake = fakeCli([claudeCutOffTurn("I'm still waiting on the subagent.")]);
    const outcome = await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir, { continuation: undefined, role: "planner" }), new AbortController().signal);
    expect(fake.calls()).toHaveLength(1);
    expect(outcome).toMatchObject({ continuations: 0, unfinished: undefined, cutOff: [expect.objectContaining({ title: "Build mock env for bot self-test" })] });
    expect(eventsOf(fake.events(), "agent_finished")[0]).toMatchObject({ status: "cut_off" });
  });

  it("resumes a Codex session with exec resume when a sub-agent was never waited for", async () => {
    const noWait = readFileSync(join(import.meta.dirname, "fixtures", "codex-spawn-no-wait.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as object);
    const resumed = [
      { type: "thread.started", thread_id: "thread-root-0002" },
      { type: "item.completed", item: { id: "item_9", type: "agent_message", text: "Wrote the parser tests myself; all pass." } },
      { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } },
    ];
    const fake = fakeCli([noWait, resumed]);
    const outcome = await fake.runner.run(new CodexAdapter({ command: fake.cli }), launch(fake.dir, { profile: { backend: "codex", model: "m" } }), new AbortController().signal);
    expect(outcome).toMatchObject({ continuations: 1, cutOff: [], result: { ok: true, finalText: "Wrote the parser tests myself; all pass." } });
    expect(fake.calls()[1]?.args.slice(0, 3)).toEqual(["exec", "resume", "thread-root-0002"]);
    expect(fake.calls()[1]?.stdin).toContain('"Write unit tests for src/parse.ts"');
    expect(eventsOf(fake.events(), "agent_finished")[0]).toMatchObject({ agentId: "acceptance-campaign-a1/ild-bbbb", status: "cut_off" });
  });

  it("labels subagents cancelled, not cut off, when the orchestrator stops the agent", async () => {
    const dir = tempDir("octo-abort-");
    const log = new EventLog(join(dir, "events.jsonl"));
    const controller = new AbortController();
    const adapter: AgentAdapter = {
      name: "fake",
      version: async () => "x",
      run: async (_request, sink) => {
        sink({ kind: "subagent_started", ref: "sub-1", title: "Long job" });
        controller.abort();
        return { ok: false, finalText: "", error: "Stopped by orchestrator", exitCode: null, timedOut: false, aborted: true };
      },
    };
    const outcome = await new AgentRunner(log, dir, {}, {}).run(adapter, launch(dir), controller.signal);
    expect(outcome).toMatchObject({ cutOff: [], continuations: 0 });
    const statuses = eventsOf(readEvents(join(dir, "events.jsonl")), "agent_finished").map((event) => event.status);
    expect(statuses).toEqual(["cancelled", "cancelled"]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * cut_off in state, CLI log lines and UI labels; retroactive relabelling of older logs.
 * ---------------------------------------------------------------------------------------------- */

function eventsFrom(inputs: RunEventInput[]): RunEvent[] {
  return inputs.map((input, index) => ({ ...input, seq: index + 1, ts: input.ts ?? new Date(Date.UTC(2026, 9, 18, 8, 0, index)).toISOString() }) as RunEvent);
}

function incidentEvents(childFinish: { ts: string; status?: "failed" | "done"; summary?: string }): RunEvent[] {
  const title = "Build mock env for bot self-test";
  return eventsFrom([
    { type: "agent_spawned", agentId: "acceptance-campaign-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "claude-opus-5-5", title: "Write the mission bot", ts: "2026-10-18T08:17:00.000Z" },
    { type: "agent_spawned", agentId: "acceptance-campaign-a1/juK1UCpv", parentId: "acceptance-campaign-a1", role: "subagent", backend: "claude-code", model: "claude-opus-5-5 (general-purpose)", title, ts: "2026-10-18T08:40:44.300Z" },
    { type: "agent_finished", agentId: "acceptance-campaign-a1/juK1UCpv", status: childFinish.status ?? "failed", summary: childFinish.summary ?? title, ts: childFinish.ts },
    { type: "agent_finished", agentId: "acceptance-campaign-a1", status: "done", summary: "I'm still waiting on the mock-game subagent before I can debug the bot.", ts: "2026-10-18T08:57:46.851Z" },
  ]);
}

describe("cut_off status", () => {
  it("shows the NIGHTJAR mock-env subagent, failed 0.25 s before its parent finished, as cut off", () => {
    const state = foldEvents(incidentEvents({ ts: "2026-10-18T08:57:46.597Z" }));
    expect(state.agents["acceptance-campaign-a1/juK1UCpv"]).toMatchObject({ status: "cut_off", summary: CUT_OFF_SUMMARY });
    expect(state.totals).toMatchObject({ failed: 0, cutOff: 1, done: 1 });
  });

  it("keeps real failures: too early, with error output, or not failed at all", () => {
    expect(foldEvents(incidentEvents({ ts: "2026-10-18T08:57:40.000Z" })).agents["acceptance-campaign-a1/juK1UCpv"]?.status).toBe("failed");
    expect(foldEvents(incidentEvents({ ts: "2026-10-18T08:57:46.700Z", summary: "Error: ENOENT tests/support/bot.mjs" })).agents["acceptance-campaign-a1/juK1UCpv"]?.status).toBe("failed");
    expect(foldEvents(incidentEvents({ ts: "2026-10-18T08:57:46.700Z", status: "done", summary: "Built it" })).agents["acceptance-campaign-a1/juK1UCpv"]?.status).toBe("done");
    const state = foldEvents(incidentEvents({ ts: "2026-10-18T08:57:46.700Z", summary: "" }));
    expect(state.agents["acceptance-campaign-a1/juK1UCpv"]?.status).toBe("cut_off");
  });

  it("is neutral in the UI and the log lines", () => {
    expect(agentDisplayStatus("cut_off")).toBe("cut_off");
    expect(statusLabel("cut_off")).toBe("Cut off");
    const [finished] = eventsFrom([{ type: "agent_finished", agentId: "w/sub", status: "cut_off", summary: CUT_OFF_SUMMARY }]);
    expect(runEventLines(finished!)[0]).toMatchObject({ level: "warn", text: `finished cut_off: ${CUT_OFF_SUMMARY}` });
    const css = readFileSync(join(import.meta.dirname, "..", "ui", "src", "styles.css"), "utf8");
    expect(css).toContain(".is-cut_off { --c: var(--cut-off); }");
    expect(css).toMatch(/\.agent-card\.is-cut_off \{\s*border-style: dashed;/);
    expect(css).toMatch(/\.avatar\.is-cut_off \.avatar-ring \{ border: 1\.5px dashed var\(--cut-off\); \}/);
  });

  it("lists cut-off subagents in octoswarm status", () => {
    const repo = tempDir("octo-status-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const runDir = join(repo, ".octoswarm", "runs", "20261018-081135-nightjar");
    execFileSync("mkdir", ["-p", runDir]);
    const events = eventsFrom([{ type: "run_started", runId: "20261018-081135-nightjar", goal: "NIGHTJAR", repo, baseSha: "0", integrationBranch: "x", concurrency: 1, budget: {}, ts: "2026-10-18T08:11:35.000Z" }]);
    const rest = incidentEvents({ ts: "2026-10-18T08:57:46.597Z" }).map((event, index) => ({ ...event, seq: index + 2 }));
    writeFileSync(join(runDir, "events.jsonl"), [...events, ...rest].map((event) => JSON.stringify(event)).join("\n") + "\n");
    writeFileSync(join(runDir, "manifest.json"), JSON.stringify({ runId: "20261018-081135-nightjar", goal: "NIGHTJAR", createdAt: "2026-10-18T08:11:35.000Z" }));
    const output = execFileSync(process.execPath, ["--import", "tsx", join(import.meta.dirname, "..", "src", "cli.ts"), "status", "20261018-081135-nightjar", "--repo", repo], { encoding: "utf8" });
    expect(output).toContain("1 cut off");
    expect(output).toContain("cut off   acceptance-campaign-a1/juK1UCpv  Build mock env for bot self-test (stopped when its parent finished)");
  });
});

/* ------------------------------------------------------------------------------------------------
 * "Done but not really": conservative wording heuristic.
 * ---------------------------------------------------------------------------------------------- */

describe("unfinished-work heuristic", () => {
  const strong = (text: string): string[] => unfinishedEvidence(text).strong;

  it.each([
    "The presentation tests are reviewed and committed, and the contract doc now covers them. I'm still waiting on the mock-game subagent before I can debug the bot.",
    "Both subagents are still running:\n\n- **Presentation tests:** m7.difficulty, m8.audio.\n- **Mock game:** synthetic missions.",
    "Implemented the parser. The test sub-agent is still running; I'll wire its tests in once it reports back.",
    "Still waiting on the review subagent.",
    "## Summary\nCommitted the engine changes.\n\n## Next steps\n- Once the test-writer subagent finishes, hook its tests into CI.",
    "I'm waiting for the background agent to finish the audio cues.",
    "I haven't finished the bot navigation yet.",
    "We still need to finish the m8 screens.",
    "I'll continue once the build is green.",
  ])("flags %j", (text) => {
    expect(strong(text).length).toBeGreaterThan(0);
    expect(unfinishedReason(unfinishedEvidence(text), false)).toBeDefined();
  });

  it.each([
    "All 40 M1-M4 acceptance tests are written and committed on my branch. 9 of 40 pass on the skeleton.",
    "Done. Implementation and tests are in place.",
    "Nothing is still waiting on a subagent; both finished and their work is committed.",
    "No subagents are still running.",
    "The guard AI is still waiting at the checkpoint in m3 when the alarm is off; that is the spec'd behaviour.",
    "Added a `waitForSubagent()` helper and a `TODO.md` checklist; removed the last TODO comments.",
    "The bot waits for the elevator before moving and the server is still running on port 4318 for manual checks.",
    "Fixed: guards no longer keep waiting for the player after the alarm resets.",
    "The subagent finished; I merged its tests and everything passes.",
    "Not yet covered by tests: the m8.feel camera shake (left for the m8 task, as the plan says).",
    "```\nstill waiting on the subagent\n```\nThat log line is from the old harness and is gone now.",
  ])("does not flag %j", (text) => {
    expect(strong(text)).toEqual([]);
    expect(unfinishedReason(unfinishedEvidence(text), false)).toBeUndefined();
  });

  it("counts weak wording only together with cut-off subagents", () => {
    const text = "Committed the bot.\n\nTODO: run the bot self-test against the mock env.";
    const evidence = unfinishedEvidence(text);
    expect(evidence.strong).toEqual([]);
    expect(evidence.weak).toEqual(["TODO: run the bot self-test against the mock env."]);
    expect(unfinishedReason(evidence, false)).toBeUndefined();
    expect(unfinishedReason(evidence, true)).toBe('"TODO: run the bot self-test against the mock env."');
    expect(unfinishedEvidence("There are no TODO items left; the work is not incomplete.").weak).toEqual([]);
  });
});

/* ------------------------------------------------------------------------------------------------
 * Orchestrator: an attempt that says it is unfinished is retried, never merged as done.
 * ---------------------------------------------------------------------------------------------- */

describe("orchestrator with a worker that ends its turn too early", () => {
  function makeRepo(): string {
    const repo = tempDir("octo-cutoff-e2e-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "README.md"), "# test\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
    return repo;
  }

  function config(): Config {
    const value = structuredClone(DEFAULT_CONFIG);
    value.roles.planner = { backend: "fake", model: "fake-planner" };
    value.roles.worker = { backend: "fake", model: "fake-worker" };
    value.preflight = false;
    value.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    value.explicit = ["planner", "worker", "concurrency"];
    value.recovery = { ...value.recovery, retryBaseSeconds: 0 };
    return value;
  }

  it("retries an attempt whose handoff says it is still waiting on a subagent, and notes merged cut-offs", async () => {
    const plan: PlanScript = (revision) =>
      revision === 1
        ? { summary: "one task", tasks: [{ id: "bot", title: "Write the bot", objective: "Create bot.txt", ownedPaths: ["bot.txt"], dependsOn: [], definitionOfDone: ["bot.txt exists"] }], finishWhenDone: true }
        : { summary: "done", goalComplete: true, tasks: [] };
    let attempt = 0;
    const work: WorkScript = async (taskId, request, onEvent) => {
      attempt++;
      if (attempt === 1) {
        onEvent({ kind: "subagent_started", ref: "toolu_mock_env_1", title: "Build mock env for bot self-test" });
        writeFileSync(join(request.cwd, "bot.txt"), "partial\n");
        writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nCommitted the bot. I'm still waiting on the mock-game subagent before I can debug the bot.\n");
        return "handoff";
      }
      if (attempt === 2) onEvent({ kind: "subagent_started", ref: "toolu_extra_rev_2", title: "Polish bot comments" });
      return defaultWork(taskId, request, onEvent);
    };
    const repo = makeRepo();
    const registry = new AdapterRegistry();
    registry.register(new FakeAdapter(plan, work));
    const orchestrator = await Orchestrator.create("Write the bot", { repo, config: config(), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
    const outcome = await orchestrator.execute();

    expect(outcome.state.tasks.bot?.status).toBe("done");
    expect(attempt).toBe(2);
    const events = readEvents(runPaths(orchestrator.runDir).events);
    expect(eventsOf(events, "continuation_ended")).toEqual([
      expect.objectContaining({ agentId: "bot-a1", reason: "cut_off", outcome: "failed", note: expect.stringContaining("no session to resume") }),
      expect.objectContaining({ agentId: "bot-a2", reason: "cut_off", outcome: "accepted" }),
    ]);
    const retry = eventsOf(events, "task_status").find((event) => event.status === "queued" && event.reason?.includes("unfinished"));
    expect(retry?.reason).toContain("I'm still waiting on the mock-game subagent");
    expect(eventsOf(events, "merge_succeeded").map((event) => event.agentId)).toEqual(["bot-a2"]);
    const notes = eventsOf(events, "memory_write").filter((event) => event.kind === "note").map((event) => event.text);
    expect(notes.some((text) => text.includes('bot-a2 finished while its subagent(s) "Polish bot comments" were still running'))).toBe(true);
    const state = foldEvents(events);
    expect(Object.values(state.agents).filter((agent) => agent.status === "cut_off").map((agent) => agent.title).sort()).toEqual(["Build mock env for bot self-test", "Polish bot comments"]);
  });
});
