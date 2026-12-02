import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeAdapter, claudeCommand } from "../src/agents/claude-code.js";
import { codexCommand } from "../src/agents/codex.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { inboxDir, readInbox } from "../src/answers/inbox.js";
import { DEFAULT_CONFIG, type BackendSettings, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent, RunEventInput } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import type { RunContext } from "../src/orchestrator/context.js";
import { SteeringService } from "../src/orchestrator/steering.js";
import { TrackerServer } from "../src/server/server.js";
import { agentCounts, applyEvent, createRunState, foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { readSteerInbox, STEER_PREFIX, SteerError, submitSteer } from "../src/steering/inbox.js";
import type { LiveSteerTarget } from "../src/steering/live.js";
import { MAIN_THREAD, SteerMailbox } from "../src/steering/mailbox.js";
import { buildFlowEdges } from "../ui/src/lib/flows.js";
import { agentCountText } from "../ui/src/lib/format.js";
import { tempDir } from "./helpers.js";

const TS = "2026-10-18T12:00:00.000Z";

/** A run directory whose log the test appends to, with the state folded live like the orchestrator's. */
function liveRun(backends: Record<string, BackendSettings> = {}) {
  const dir = tempDir("octo-steer-");
  const paths = runPaths(dir);
  const log = new EventLog(paths.events);
  const state = createRunState();
  log.subscribe((event) => applyEvent(state, event));
  const config: Config = { ...structuredClone(DEFAULT_CONFIG), backends };
  const context = { paths, config, state, log } as unknown as RunContext;
  const append = (input: RunEventInput): void => void log.append({ ...input, ts: TS } as RunEventInput);
  const runId = basename(dir);
  append({ type: "run_started", runId, goal: "Build things", repo: dir, baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 1, budget: {} });
  return { dir, paths, log, state, context, append, events: (): RunEvent[] => readEvents(paths.events) };
}

function seedWorker(append: (input: RunEventInput) => void, options: { backend?: string; taskId?: string; agentId?: string } = {}): void {
  const taskId = options.taskId ?? "alpha";
  const agentId = options.agentId ?? `${taskId}-a1`;
  append({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
  append({
    type: "plan_revised",
    revision: 1,
    trigger: "t",
    agentId: "planner-1",
    summary: "s",
    tasks: [{ id: taskId, title: "Alpha", objective: "o", ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 }],
    added: [taskId],
    cancelled: [],
    goalComplete: false,
  });
  append({ type: "task_status", taskId, status: "queued" });
  append({ type: "task_status", taskId, status: "running", agentId, attempt: 1 });
  append({ type: "agent_spawned", agentId, parentId: "orchestrator", role: "worker", backend: options.backend ?? "claude-code", model: "m", title: "Alpha", taskId });
}

function fakeTarget(agentId: string, subagents: Record<string, { nativeId?: string; running: boolean }> = {}): LiveSteerTarget & { interrupts: number } {
  const target = {
    agentId,
    interrupts: 0,
    interrupt() {
      target.interrupts++;
    },
    subagentNativeId: (childId: string) => subagents[childId]?.nativeId,
    subagentRunning: (childId: string) => subagents[childId]?.running === true,
  };
  return target;
}

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

/** Runs the steering hook the way Claude Code or Codex does: JSON on stdin, JSON on stdout. */
function runHook(mailbox: SteerMailbox, input: object): Record<string, any> | undefined {
  const out = execFileSync(process.execPath, [mailbox.hookPath, mailbox.dir], { input: JSON.stringify(input), encoding: "utf8" });
  return out.trim() ? (JSON.parse(out) as Record<string, any>) : undefined;
}

describe("steer messages in the run state", () => {
  it("folds a message once, marks it delivered once and acknowledged by the receiver's next output", () => {
    const { append, state, events } = liveRun();
    seedWorker(append);
    const steer: RunEventInput = { type: "user_steer", steerId: "s1", agentId: "alpha-a1", text: "Use pnpm, not npm", source: "ui" };
    append(steer);
    append(steer);
    expect(state.steers).toHaveLength(1);
    expect(state.steers[0]).toMatchObject({ steerId: "s1", status: "queued", interrupt: false, source: "ui" });
    expect(state.agents["alpha-a1"]?.transcript.filter((item) => item.kind === "steer")).toEqual([expect.objectContaining({ steerId: "s1", text: "Use pnpm, not npm" })]);

    append({ type: "steer_delivered", steerId: "s1", agentId: "alpha-a1", method: "hook" });
    append({ type: "steer_delivered", steerId: "s1", agentId: "alpha-a1", method: "resume" });
    append({ type: "steer_dropped", steerId: "s1", reason: "late" });
    expect(state.steers[0]).toMatchObject({ status: "delivered", method: "hook", deliveredTo: "alpha-a1" });

    append({ type: "tool_call", agentId: "alpha-a1", callId: "c1", name: "Bash", input: "pnpm i", files: [] });
    expect(state.steers[0]).toMatchObject({ status: "acknowledged", method: "hook" });
    // Folding the log from disk gives the same answer as the live fold.
    expect(foldEvents(events()).steers).toEqual(state.steers);
  });
});

describe("steer inbox and exactly-once delivery", () => {
  it("validates the target and records each inbox message once, also when a crash left the file behind", () => {
    const run = liveRun();
    seedWorker(run.append);
    expect(() => submitSteer(run.dir, { agentId: "orchestrator", text: "hi", source: "cli" })).toThrow(SteerError);
    expect(() => submitSteer(run.dir, { agentId: "nobody", text: "hi", source: "cli" })).toThrow(/No agent "nobody"/);
    expect(() => submitSteer(run.dir, { agentId: "alpha-a1", text: "   ", source: "cli" })).toThrow(/empty/);

    const { request } = submitSteer(run.dir, { agentId: "alpha-a1", text: "Stop editing the lockfile", source: "cli" });
    expect(readSteerInbox(run.dir).map((item) => item.steerId)).toEqual([request.steerId]);
    // Answers and steer messages share the inbox without reading each other's files.
    expect(readInbox(run.dir)).toEqual([]);

    // A crash between recording the event and removing the file: the file is still there.
    run.append({ type: "user_steer", steerId: request.steerId, agentId: "alpha-a1", text: request.text, source: "cli" });
    const service = new SteeringService(run.context);
    service.tick();
    expect(ofType(run.events(), "user_steer")).toHaveLength(1);
    expect(readdirSync(inboxDir(run.dir)).filter((name) => name.startsWith(STEER_PREFIX))).toEqual([]);
  });

  it("logs a delivery the hook made before a crash exactly once on restart", () => {
    const run = liveRun();
    seedWorker(run.append);
    const first = new SteeringService(run.context);
    const channel = first.channel("alpha-a1", { backend: "claude-code", model: "m" }, true);
    channel.mailbox.install();
    channel.attach(fakeTarget("alpha-a1"));
    submitSteer(run.dir, { agentId: "alpha-a1", text: "Rename the flag to --dry-run", source: "ui" });
    first.tick();
    expect(channel.mailbox.pending()).toHaveLength(1);

    // The hook claims it, then the orchestrator dies before it logs steer_delivered.
    expect(runHook(channel.mailbox, { hook_event_name: "PostToolUse" })?.hookSpecificOutput.additionalContext).toContain("Rename the flag to --dry-run");
    expect(ofType(run.events(), "steer_delivered")).toHaveLength(0);

    // The resumed orchestrator folds the log again and recovers the delivery once, however often it starts.
    const state = foldEvents(run.events());
    const context = { ...run.context, state } as RunContext;
    run.log.subscribe((event) => applyEvent(state, event));
    const again = new SteeringService(context);
    again.start();
    again.stop();
    new SteeringService(context).tick();
    const delivered = ofType(run.events(), "steer_delivered");
    expect(delivered).toEqual([expect.objectContaining({ agentId: "alpha-a1", method: "hook" })]);
    expect(state.steers[0]?.status).toBe("delivered");
    // The hook does not hand it over a second time.
    expect(runHook(channel.mailbox, { hook_event_name: "PostToolUse" })).toBeUndefined();
  });

  it("puts a message the attempt ended without reading into the next attempt's brief, and drops it once the task settled", () => {
    const run = liveRun();
    seedWorker(run.append);
    const service = new SteeringService(run.context);
    run.append({ type: "user_steer", steerId: "s-late", agentId: "alpha-a1", text: "Also update the changelog" });
    run.append({ type: "agent_finished", agentId: "alpha-a1", status: "failed", summary: "crashed" });
    service.tick();
    expect(run.state.steers[0]?.status).toBe("queued");

    const unread = service.forBrief("alpha");
    expect(unread.steerIds).toEqual(["s-late"]);
    expect(unread.render("osw-token")).toContain('<octoswarm-user-message id="s-late" token="osw-token">\nAlso update the changelog');
    service.deliveredInBrief(unread.steerIds, "alpha-a2");
    expect(run.state.steers[0]).toMatchObject({ status: "delivered", method: "brief", deliveredTo: "alpha-a2" });

    run.append({ type: "user_steer", steerId: "s-gone", agentId: "alpha-a1", text: "Never mind" });
    run.append({ type: "task_status", taskId: "alpha", status: "cancelled", reason: "x" });
    service.tick();
    expect(run.state.steers[1]).toMatchObject({ status: "dropped", dropReason: expect.stringContaining("cancelled") });
  });
});

describe("the steering hook", () => {
  it("hands main-thread mail to the main thread once, as PostToolUse context or a Stop block", () => {
    const run = liveRun();
    const mailbox = new SteerMailbox(run.dir, "alpha-a1");
    const { command, claudeSettings } = mailbox.install();
    const settings = JSON.parse(readFileSync(claudeSettings, "utf8"));
    expect(settings.hooks.PostToolUse[0].hooks[0].command).toBe(command);
    expect(Object.keys(settings.hooks).sort()).toEqual(["PostToolUse", "Stop", "SubagentStop"]);

    mailbox.post({ steerId: "s1", target: MAIN_THREAD, text: "first", method: "hook", deliveredTo: "alpha-a1" });
    mailbox.post({ steerId: "s2", target: "agent-sub-1", text: "for the subagent", method: "hook-subagent", deliveredTo: "alpha-a1/sub" });
    const output = runHook(mailbox, { hook_event_name: "PostToolUse", session_id: "sess" });
    expect(output).toEqual({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: "first" } });
    expect(runHook(mailbox, { hook_event_name: "PostToolUse" })).toBeUndefined();
    expect(mailbox.delivered().map((mail) => mail.steerId)).toEqual(["s1"]);

    // Claude Code reports the subagent a hook runs in as agent_id.
    expect(runHook(mailbox, { hook_event_name: "PostToolUse", agent_id: "agent-other" })).toBeUndefined();
    expect(runHook(mailbox, { hook_event_name: "PostToolUse", agent_id: "agent-sub-1" })?.hookSpecificOutput.additionalContext).toBe("for the subagent");

    mailbox.post({ steerId: "s3", target: MAIN_THREAD, text: "before you stop", method: "hook", deliveredTo: "alpha-a1" });
    expect(runHook(mailbox, { hook_event_name: "Stop" })).toEqual({ decision: "block", reason: "before you stop" });
  });

  it("tells Codex subagent threads from the main thread by session id", () => {
    const run = liveRun();
    const mailbox = new SteerMailbox(run.dir, "beta-a1");
    mailbox.install();
    mailbox.setSession("thread-main");
    mailbox.post({ steerId: "s1", target: "thread-child", text: "child mail", method: "hook-subagent", deliveredTo: "beta-a1/child" });
    expect(runHook(mailbox, { session_id: "thread-main" })).toBeUndefined();
    expect(runHook(mailbox, { session_id: "thread-child" })?.hookSpecificOutput.additionalContext).toBe("child mail");
  });

  it("is registered on the CLI command lines only when steering uses hooks", () => {
    const request = { agentId: "a", prompt: "p", cwd: "/w", model: "m", extraArgs: [], readOnly: false, allowSubagents: true, writableDirs: [], env: {}, rawLogPath: "/r", signal: new AbortController().signal } as AgentRunRequest;
    const steering = { hookCommand: "'node' '/run/steer/hook.mjs' '/run/steer/a'", claudeSettings: "/run/steer/a/claude-settings.json" };
    expect(claudeCommand({ ...request, steering }, {}).args).toEqual(expect.arrayContaining(["--settings", steering.claudeSettings]));
    expect(claudeCommand(request, {}).args).not.toContain("--settings");
    const codex = codexCommand({ ...request, steering }, {}).args;
    expect(codex.join(" ")).toContain(`hooks.PostToolUse=[{matcher="*", hooks=[{type="command", command=${JSON.stringify(steering.hookCommand)}}]}]`);
    expect(codexCommand(request, {}).args.join(" ")).not.toContain("hooks.PostToolUse");
  });
});

describe("routing a message to a subagent", () => {
  function routed(backend: string, subagents: Record<string, { nativeId?: string; running: boolean }>) {
    const run = liveRun();
    seedWorker(run.append, { backend });
    run.append({ type: "agent_spawned", agentId: "alpha-a1/sub1", parentId: "alpha-a1", role: "subagent", backend, model: "m", title: "Write tests", taskId: "alpha" });
    run.append({ type: "agent_spawned", agentId: "alpha-a1/sub2", parentId: "alpha-a1/sub1", role: "subagent", backend, model: "m", title: "Fixtures", taskId: "alpha" });
    const service = new SteeringService(run.context);
    const channel = service.channel("alpha-a1", { backend, model: "m" }, true);
    channel.mailbox.install();
    const target = fakeTarget("alpha-a1", subagents);
    channel.attach(target);
    const steer = (agentId: string, text: string): void => {
      submitSteer(run.dir, { agentId, text, source: "ui" });
      service.tick();
    };
    return { run, service, channel, target, steer };
  }

  it("reaches a running Claude Code subagent directly through its hooks, with its parent as the fallback", () => {
    const { channel, steer, run, service } = routed("claude-code", { "alpha-a1/sub1": { nativeId: "agent-aaa", running: true } });
    steer("alpha-a1/sub1", "Cover the empty input");
    const [mail] = channel.mailbox.pending();
    expect(mail).toMatchObject({ target: "agent-aaa", method: "hook-subagent", deliveredTo: "alpha-a1/sub1", fallbackTo: "alpha-a1" });
    expect(mail?.fallback).toContain('Forward it to that subagent with your messaging tool (SendMessage with to: \'agent-aaa\')');

    // Its hook runs inside the subagent and claims it there.
    expect(runHook(channel.mailbox, { hook_event_name: "PostToolUse", agent_id: "agent-aaa" })?.hookSpecificOutput.additionalContext).toContain("Cover the empty input");
    service.tick();
    expect(run.state.steers[0]).toMatchObject({ status: "delivered", method: "hook-subagent", deliveredTo: "alpha-a1/sub1" });
  });

  it("routes through the parent when the harness cannot address the subagent, and readdresses mail a subagent finished without reading", () => {
    const codex = routed("codex", { "alpha-a1/sub1": { nativeId: "thread-1", running: true } });
    codex.steer("alpha-a1/sub1", "Use the shared fixtures");
    expect(codex.channel.mailbox.pending()).toEqual([expect.objectContaining({ target: MAIN_THREAD, method: "via-parent", deliveredTo: "alpha-a1" })]);
    expect(codex.channel.mailbox.pending()[0]?.text).toContain('The user sent a message for your subagent "Write tests" (alpha-a1/sub1): Use the shared fixtures');

    const claude = routed("claude-code", { "alpha-a1/sub1": { nativeId: "agent-aaa", running: true } });
    claude.steer("alpha-a1/sub1", "Skip the slow test");
    claude.channel.subagentFinished("alpha-a1/sub1");
    expect(claude.channel.mailbox.pending()).toEqual([expect.objectContaining({ target: MAIN_THREAD, method: "via-parent", deliveredTo: "alpha-a1" })]);
    expect(claude.channel.mailbox.pending()[0]?.text).toContain("Skip the slow test");
  });

  it("sends a nested subagent's message to its running parent subagent, or tells the worker to pass it on", () => {
    const running = routed("claude-code", { "alpha-a1/sub1": { nativeId: "agent-aaa", running: true }, "alpha-a1/sub2": { running: true } });
    running.steer("alpha-a1/sub2", "Name the fixture files *.json");
    expect(running.channel.mailbox.pending()).toEqual([expect.objectContaining({ target: "agent-aaa", deliveredTo: "alpha-a1/sub1", method: "via-parent" })]);

    const gone = routed("codex", {});
    gone.steer("alpha-a1/sub2", "Name the fixture files *.json");
    const [mail] = gone.channel.mailbox.pending();
    expect(mail).toMatchObject({ target: MAIN_THREAD, deliveredTo: "alpha-a1" });
    expect(mail?.text).toContain('a subagent started by your subagent "Write tests"');
  });

  it("interrupts the agent for --interrupt, and addresses planners as the planner", () => {
    const { steer, target, channel, run } = routed("claude-code", {});
    submitSteer(run.dir, { agentId: "alpha-a1", text: "Stop and revert", interrupt: true, source: "cli" });
    steer("alpha-a1", "and then explain");
    expect(target.interrupts).toBe(1);
    expect(channel.mailbox.pending().map((mail) => mail.method).sort()).toEqual(["hook", "interrupt"]);
    run.append({ type: "agent_spawned", agentId: "planner-1", parentId: "orchestrator", role: "planner", backend: "claude-code", model: "m", title: "Planner" });
    expect(submitSteer(run.dir, { agentId: "planner-1", text: "x", source: "ui" }).request.agentId).toBe("planner");
  });
});

/* ------------------------------------------------------------------------------------------------
 * Delivery by resuming the session, through real child processes: the fake CLI prints a scripted
 * turn per call and can hang (until killed) or wait for a release file before it ends the turn.
 * ---------------------------------------------------------------------------------------------- */

const FAKE_CLI = `#!${process.execPath}
const fs = require("fs");
const turns = JSON.parse(fs.readFileSync(process.env.FAKE_TURNS, "utf8"));
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const log = process.env.FAKE_CALLS;
  const index = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;
  fs.appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), stdin }) + "\\n");
  const turn = turns[Math.min(index, turns.length - 1)];
  const print = (records) => { for (const record of records) process.stdout.write(JSON.stringify(record) + "\\n"); };
  print(turn.records);
  if (turn.hang === undefined) return;
  fs.writeFileSync(process.env.FAKE_READY, String(index));
  const timer = setInterval(() => {
    if (turn.hang === "release" && fs.existsSync(process.env.FAKE_RELEASE)) {
      clearInterval(timer);
      print(turn.after || []);
    }
  }, 50);
});
`;

const SESSION = "sess-steer-1";
const init = { type: "system", subtype: "init", session_id: SESSION, model: "m" };
const toolUse = { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "npm test" } }] } };
const finish = (text: string): object[] => [
  { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } },
  { type: "result", subtype: "success", session_id: SESSION, result: text, total_cost_usd: 0.1 },
];

interface FakeTurn {
  records: object[];
  hang?: "kill" | "release";
  after?: object[];
}

function fakeProcess(turns: FakeTurn[], backends: Record<string, BackendSettings> = {}, resumes = true) {
  const run = liveRun(backends);
  seedWorker(run.append);
  const cli = join(run.dir, "fake-cli.cjs");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  writeFileSync(join(run.dir, "turns.json"), JSON.stringify(turns));
  const files = { calls: join(run.dir, "calls.jsonl"), ready: join(run.dir, "ready"), release: join(run.dir, "release") };
  const runner = new AgentRunner(run.log, run.dir, { PATH: process.env.PATH ?? "", FAKE_TURNS: join(run.dir, "turns.json"), FAKE_CALLS: files.calls, FAKE_READY: files.ready, FAKE_RELEASE: files.release }, {});
  const service = new SteeringService(run.context);
  const calls = (): { args: string[]; stdin: string }[] => (existsSync(files.calls) ? readFileSync(files.calls, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  const launch: AgentLaunch = {
    agentId: "alpha-a2",
    parentId: "orchestrator",
    role: "worker",
    title: "Alpha",
    profile: { backend: "claude-code", model: "m" },
    prompt: "# Task alpha: Alpha",
    cwd: run.dir,
    readOnly: false,
    allowSubagents: true,
    writableDirs: [],
    taskId: "alpha",
    steering: service.channel("alpha-a2", { backend: "claude-code", model: "m" }, resumes),
  };
  return { run, cli, runner, service, calls, files, launch };
}

async function until(check: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("delivery by interrupting or resuming the session", () => {
  it("stops the turn of an agent without hooks and resumes the same session with the message", async () => {
    const fake = fakeProcess([{ records: [init, toolUse], hang: "kill" }, { records: [init, ...finish("Switched to pnpm.")] }], { "claude-code": { steering: "interrupt" } });
    fake.service.start();
    try {
      const running = fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), fake.launch, new AbortController().signal);
      await until(() => existsSync(fake.files.ready));
      submitSteer(fake.run.dir, { agentId: "alpha-a2", text: "Use pnpm instead of npm", source: "ui" });
      const outcome = await running;
      expect(outcome.result).toMatchObject({ ok: true, finalText: "Switched to pnpm." });
    } finally {
      fake.service.stop();
    }
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args).not.toContain("--settings");
    expect(calls[1]?.args).toEqual(expect.arrayContaining(["--resume", SESSION]));
    expect(calls[1]?.stdin).toContain("Octoswarm stopped your turn to give you a message from the user.");
    expect(calls[1]?.stdin).toMatch(/<octoswarm-user-message id="[^"]+" token="osw-[0-9a-f]+">\nUse pnpm instead of npm/);

    const events = fake.run.events();
    expect(ofType(events, "steer_delivered")).toEqual([expect.objectContaining({ agentId: "alpha-a2", method: "interrupt" })]);
    expect(ofType(events, "continuation_requested")).toEqual([expect.objectContaining({ agentId: "alpha-a2", reason: "steer", sessionId: SESSION })]);
    expect(ofType(events, "agent_finished").at(-1)).toMatchObject({ agentId: "alpha-a2", status: "done" });
    expect(fake.run.state.steers[0]?.status).toBe("acknowledged");
  });

  it("resumes the session with a message the hook never picked up before the turn ended", async () => {
    const fake = fakeProcess([{ records: [init, toolUse], hang: "release", after: finish("Done with the tests.") }, { records: [init, ...finish("Added the changelog entry too.")] }]);
    fake.service.start();
    try {
      const running = fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), fake.launch, new AbortController().signal);
      await until(() => existsSync(fake.files.ready));
      submitSteer(fake.run.dir, { agentId: "alpha-a2", text: "Add a changelog entry", source: "cli" });
      await until(() => fake.launch.steering!.mailbox.pending().length === 1);
      writeFileSync(fake.files.release, "go");
      const outcome = await running;
      expect(outcome.result).toMatchObject({ ok: true, finalText: "Added the changelog entry too." });
    } finally {
      fake.service.stop();
    }
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    // Hooks were on: the settings file registered them, but this fake CLI never runs them.
    expect(calls[0]?.args).toEqual(expect.arrayContaining(["--settings", join(fake.launch.steering!.mailbox.dir, "claude-settings.json")]));
    expect(calls[1]?.args).toEqual(expect.arrayContaining(["--resume", SESSION]));
    expect(calls[1]?.stdin).toContain("A message from the user arrived as you ended your turn.");
    expect(calls[1]?.stdin).toContain("Add a changelog entry");
    expect(ofType(fake.run.events(), "steer_delivered")).toEqual([expect.objectContaining({ method: "resume" })]);
  });

  it("lets a backend that cannot continue its session finish the turn, then starts a new one from the brief with the message", async () => {
    const fake = fakeProcess([{ records: [init, toolUse], hang: "release", after: finish("Tests pass.") }, { records: [init, ...finish("Switched to pnpm.")] }], { "claude-code": { steering: "interrupt" } }, false);
    const adapter = new ClaudeCodeAdapter({ command: fake.cli });
    Object.defineProperty(adapter, "resumesSessions", { value: false });
    fake.service.start();
    try {
      const running = fake.runner.run(adapter, fake.launch, new AbortController().signal);
      await until(() => existsSync(fake.files.ready));
      submitSteer(fake.run.dir, { agentId: "alpha-a2", text: "Use pnpm instead of npm", source: "ui" });
      await until(() => fake.launch.steering!.mailbox.pending().length === 1);
      expect(fake.launch.steering!.mailbox.pending()[0]).toMatchObject({ method: "resume" });
      expect(fake.calls()).toHaveLength(1);
      writeFileSync(fake.files.release, "go");
      const outcome = await running;
      expect(outcome.result).toMatchObject({ ok: true, finalText: "Switched to pnpm." });
    } finally {
      fake.service.stop();
    }
    const calls = fake.calls();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.args).not.toContain("--resume");
    expect(calls[1]?.stdin).toMatch(/^# Task alpha: Alpha\n\nA message from the user arrived as you ended your turn\./);
    expect(calls[1]?.stdin).toContain("Use pnpm instead of npm");
    expect(ofType(fake.run.events(), "steer_delivered")).toEqual([expect.objectContaining({ method: "resume" })]);
  });
});

describe("one agent tree with kinds", () => {
  it("counts workers and spawned agents as managed and subagents as in-process, with planners apart", () => {
    const { append, state } = liveRun();
    seedWorker(append);
    append({ type: "agent_spawned", agentId: "planner-1", parentId: "orchestrator", role: "planner", backend: "fake", model: "p", title: "Planner" });
    append({ type: "agent_spawned", agentId: "alpha--child-a1", parentId: "alpha-a1", role: "worker", backend: "fake", model: "m", title: "Child", taskId: "alpha--child", managed: true });
    for (const [id, parent] of [["alpha-a1/s1", "alpha-a1"], ["alpha-a1/s1/s2", "alpha-a1/s1"], ["alpha--child-a1/s3", "alpha--child-a1"]] as const) {
      append({ type: "agent_spawned", agentId: id, parentId: parent, role: "subagent", backend: "fake", model: "m", title: id });
    }
    const counts = agentCounts(state);
    expect(counts).toEqual({ total: 6, planners: 1, managed: 2, inProcess: 3 });
    expect(agentCountText(counts)).toBe("5 agents: 2 managed, 3 in-process");
    expect(state.agents["alpha--child-a1"]).toMatchObject({ managed: true, depth: 2 });
    expect(state.agents["alpha-a1/s1/s2"]?.depth).toBe(3);
    expect(agentCountText({ managed: 6, inProcess: 10 })).toBe("16 agents: 6 managed, 10 in-process");

    // The child merges into its caller's branch, not onto the integration trunk.
    const merge = { branchSha: "b", baseSha: "a", files: ["x"] };
    append({ type: "merge_started", taskId: "alpha--child", agentId: "alpha--child-a1", branch: "osw/alpha--child", into: "osw/alpha", ...merge });
    append({ type: "merge_succeeded", taskId: "alpha--child", agentId: "alpha--child-a1", branch: "osw/alpha--child", into: "osw/alpha", sha: "c", commits: 1, ...merge });
    append({ type: "merge_started", taskId: "alpha", agentId: "alpha-a1", branch: "osw/alpha", ...merge });
    append({ type: "merge_succeeded", taskId: "alpha", agentId: "alpha-a1", branch: "osw/alpha", sha: "d", commits: 2, ...merge });
    expect(state.merges.map((record) => [record.taskId, record.into])).toEqual([["alpha--child", "osw/alpha"], ["alpha", undefined]]);
    const merges = buildFlowEdges(state, state.agentOrder, { dependencies: false, memory: false }).filter((edge) => edge.data.kind === "merge");
    expect(merges.map((edge) => edge.source)).toEqual(["alpha-a1"]);
  });
});

function post(port: number, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolvePost, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolvePost({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

describe("tracker steer endpoint", () => {
  it("accepts the tracker page's messages and refuses cross-origin, tokenless, malformed or replayed ones", async () => {
    const run = liveRun();
    seedWorker(run.append);
    const runId = basename(run.dir);
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [run.dir], mode: "live" });
    const url = await server.listen();
    const port = Number(new URL(url).port);
    const path = `/api/runs/${runId}/steer`;
    const body = JSON.stringify({ agentId: "alpha-a1", text: "Keep the public API unchanged", interrupt: false });
    const origin = `http://127.0.0.1:${port}`;
    const token = server.token;
    try {
      expect(url.startsWith("http://127.0.0.1:")).toBe(true);
      expect((await post(port, path, body, { origin: "https://evil.example", "x-octoswarm-token": token })).status).toBe(403);
      expect((await post(port, path, body, { origin: `http://localhost:${port}`, "x-octoswarm-token": token })).status).toBe(403);
      expect((await post(port, path, body, { "x-octoswarm-token": token })).status).toBe(403);
      expect((await post(port, path, body, { origin, host: `evil.example:${port}`, "x-octoswarm-token": token })).status).toBe(403);
      expect((await post(port, path, body, { origin })).status).toBe(403);
      expect((await post(port, path, body, { origin, "x-octoswarm-token": "wrong" })).status).toBe(403);
      expect((await post(port, path, body, { origin, "x-octoswarm-token": token, "content-type": "text/plain" })).status).toBe(415);
      expect(existsSync(inboxDir(run.dir))).toBe(false);

      expect((await post(port, path, JSON.stringify({ agentId: "alpha-a1" }), { origin, "x-octoswarm-token": token })).status).toBe(400);
      expect((await post(port, path, JSON.stringify({ agentId: "alpha-a1", text: "x", interrupt: "yes" }), { origin, "x-octoswarm-token": token })).status).toBe(400);
      const orchestrator = await post(port, path, JSON.stringify({ agentId: "orchestrator", text: "x" }), { origin, "x-octoswarm-token": token });
      expect(orchestrator.status).toBe(400);
      expect(JSON.parse(orchestrator.body).error).toContain("message the planner (`planner`)");
      expect((await fetch(`${url}${path}`)).status).toBe(405);

      const ok = await post(port, path, body, { origin, "x-octoswarm-token": token });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toMatchObject({ kind: "steer", agentId: "alpha-a1", text: "Keep the public API unchanged", source: "ui", live: false });
      expect(readSteerInbox(run.dir)).toHaveLength(1);
    } finally {
      await server.close();
    }

    const replay = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [run.dir], mode: "replay" });
    const replayUrl = await replay.listen();
    try {
      const replayPort = Number(new URL(replayUrl).port);
      const refused = await post(replayPort, `/api/runs/${runId}/steer`, body, { origin: `http://127.0.0.1:${replayPort}`, "x-octoswarm-token": replay.token });
      expect(refused.status).toBe(403);
    } finally {
      await replay.close();
    }
  });
});