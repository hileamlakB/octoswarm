import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ClaudeCodeAdapter, ClaudeStreamParser } from "../src/agents/claude-code.js";
import { CodexAdapter, CodexStreamParser } from "../src/agents/codex.js";
import { CursorStreamParser } from "../src/agents/cursor.js";
import { GeminiCliStreamParser } from "../src/agents/gemini-cli.js";
import type { AgentAdapter, AgentRunRequest, StreamParser } from "../src/agents/adapter.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { foldEvents } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const SESSION = "sess-linger";

function feedAll(parser: StreamParser, records: object[]): boolean[] {
  return records.map((record) => {
    parser.feed(record);
    return parser.settled?.() ?? false;
  });
}

const init = { type: "system", subtype: "init", session_id: SESSION, model: "m" };
const text = (value: string) => ({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: value }] } });
const result = (value: string) => ({ type: "result", subtype: "success", session_id: SESSION, result: value, total_cost_usd: 0.1 });
const bgStarted = (taskId: string) => ({ type: "system", subtype: "task_started", task_id: taskId, tool_use_id: `toolu_${taskId}`, task_type: "local_bash", description: "npm test" });
const bgList = (...ids: string[]) => ({ type: "system", subtype: "background_tasks_changed", tasks: ids.map((id) => ({ task_id: id, task_type: "local_bash" })) });
const bgStopped = (taskId: string) => ({ type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: `toolu_${taskId}`, status: "stopped", summary: "npm test" });

describe("when a backend's stream has settled", () => {
  it("Claude: settles at the final result, after the stopped background command reports in (GHOSTLINE m5-a1, m6-radar-a1)", () => {
    const parser = new ClaudeStreamParser();
    const settled = feedAll(parser, [init, bgStarted("b33"), bgList("b33"), text("HANDOFF.md is written. Waiting on the full Chromium run."), result("HANDOFF.md is written."), bgStopped("b33"), bgList()]);
    expect(settled).toEqual([false, false, false, false, false, true, true]);
  });

  it("Claude: a stopped notification closes a task the last background list still names (GHOSTLINE m5-a2)", () => {
    const parser = new ClaudeStreamParser();
    const settled = feedAll(parser, [init, bgStarted("b4g"), bgList("b4g"), text("Missions 1-4 are finished."), result("Missions 1-4 are finished."), bgStopped("b4g")]);
    expect(settled.at(-2)).toBe(false);
    expect(settled.at(-1)).toBe(true);
  });

  it("Claude: a new turn after the result unsettles it until its own result (GHOSTLINE m7-train)", () => {
    const parser = new ClaudeStreamParser();
    const settled = feedAll(parser, [init, result("Missions 9 and 10 are built."), bgStopped("bga"), bgList(), init, text("That notice is the watcher shutting down."), result("Nothing changed.")]);
    expect(settled).toEqual([false, true, true, true, false, false, true]);
    expect(parser.finish().finalText).toBe("Nothing changed.");
  });

  it("Claude: an open subagent or background command keeps it unsettled", () => {
    const parser = new ClaudeStreamParser();
    feedAll(parser, [
      init,
      { type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "tool_use", id: "toolu_sub", name: "Agent", input: { description: "write tests", run_in_background: true } }] } },
      { type: "system", subtype: "task_started", task_id: "a1", tool_use_id: "toolu_sub", task_type: "local_agent", description: "write tests" },
      result("Started the subagent."),
    ]);
    expect(parser.settled()).toBe(false);
    parser.feed({ type: "system", subtype: "task_notification", task_id: "a1", tool_use_id: "toolu_sub", status: "completed", summary: "done" });
    expect(parser.settled()).toBe(true);
  });

  it("Codex, Cursor and Gemini settle on their single terminal record", () => {
    const codex = new CodexStreamParser();
    expect(feedAll(codex, [{ type: "thread.started", thread_id: "t" }, { type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }])).toEqual([false, true]);
    const failed = new CodexStreamParser();
    expect(feedAll(failed, [{ type: "turn.failed", error: { message: "boom" } }])).toEqual([true]);
    const cursor = new CursorStreamParser();
    expect(feedAll(cursor, [{ type: "assistant", message: { content: [{ text: "hi" }] } }, { type: "result", subtype: "success", result: "hi" }])).toEqual([false, true]);
    const gemini = new GeminiCliStreamParser();
    expect(feedAll(gemini, [{ type: "init", session_id: "g" }, { type: "result", status: "success" }])).toEqual([false, true]);
  });
});

/* A fake CLI that prints scripted records with delays, then (optionally) never exits. */
const FAKE_CLI = `#!${process.execPath}
const fs = require("fs");
const steps = JSON.parse(fs.readFileSync(process.env.FAKE_SCRIPT, "utf8"));
if (process.argv.slice(2).includes("mcp")) { process.stdout.write("[]\\n"); process.exit(0); }
process.stdin.resume();
process.stdin.on("end", async () => {
  for (const step of steps) {
    if (step.delay) await new Promise((resolve) => setTimeout(resolve, step.delay));
    if (step.record) process.stdout.write(JSON.stringify(step.record) + "\\n");
    if (step.exit !== undefined) process.exit(step.exit);
    if (step.hang) setInterval(() => {}, 1000);
  }
});
`;

type Step = { delay?: number; record?: object; exit?: number; hang?: boolean };

function fake(steps: Step[][]) {
  const dir = tempDir("octo-linger-");
  const cli = join(dir, "fake-cli.cjs");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  // One script per call: a resumed session reads the next one.
  const wrapper = join(dir, "cli.sh");
  writeFileSync(wrapper, `#!/bin/sh\nn=$(cat "${dir}/calls" 2>/dev/null || echo 0)\necho $((n+1)) > "${dir}/calls"\nlast=${steps.length - 1}\n[ "$n" -gt "$last" ] && n=$last\nFAKE_SCRIPT="${dir}/script-$n.json" exec "${cli}" "$@"\n`);
  chmodSync(wrapper, 0o755);
  steps.forEach((script, index) => writeFileSync(join(dir, `script-${index}.json`), JSON.stringify(script)));
  const env = { PATH: process.env.PATH ?? "" };
  return { dir, cli: wrapper, env };
}

function request(dir: string, env: Record<string, string>, overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    agentId: "m5-opening-campaign-a1", prompt: "brief", model: "m", cwd: dir, env, readOnly: false, allowSubagents: true,
    writableDirs: [], extraArgs: [], rawLogPath: join(dir, "raw.jsonl"), signal: new AbortController().signal, ...overrides,
  };
}

function lingeringTurn(finalText: string): Step[] {
  return [
    { record: init },
    { record: bgStarted("b33") },
    { record: bgList("b33") },
    { record: text(finalText) },
    { record: result(finalText) },
    { record: bgStopped("b33") },
    { record: bgList(), hang: true },
  ];
}

describe("a CLI process that stays alive after its final result", () => {
  it("is stopped after the grace period and its result counts as success", async () => {
    const { dir, cli, env } = fake([lingeringTurn("Missions 5 and 6 are built and committed.")]);
    const started = Date.now();
    const outcome = await new ClaudeCodeAdapter({ command: cli }).run(request(dir, env, { resultGraceMs: 300 }), () => {});
    expect(outcome).toMatchObject({ ok: true, lingered: true, aborted: false, timedOut: false, finalText: "Missions 5 and 6 are built and committed.", sessionId: SESSION });
    expect(outcome.error).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(10_000);
  });

  it("keeps a failed final result a failure", async () => {
    const steps: Step[] = [{ record: init }, { record: { type: "result", subtype: "error_during_execution", is_error: true, session_id: SESSION, errors: ["tool crashed"] } }, { hang: true }];
    const { dir, cli, env } = fake([steps]);
    const outcome = await new ClaudeCodeAdapter({ command: cli }).run(request(dir, env, { resultGraceMs: 200 }), () => {});
    expect(outcome).toMatchObject({ ok: false, lingered: true, error: "tool crashed" });
  });

  it("does not cut short a new turn that starts within the grace period", async () => {
    const steps: Step[] = [
      { record: init },
      { record: result("first") },
      { record: bgStopped("bga") },
      { delay: 150, record: init },
      { record: text("That notice is the watcher shutting down.") },
      { delay: 400, record: result("Nothing changed.") },
      { exit: 0 },
    ];
    const { dir, cli, env } = fake([steps]);
    const outcome = await new ClaudeCodeAdapter({ command: cli }).run(request(dir, env, { resultGraceMs: 300 }), () => {});
    expect(outcome).toMatchObject({ ok: true, finalText: "Nothing changed.", exitCode: 0 });
    expect(outcome.lingered).toBeUndefined();
  });

  it("waits while a background command is still running after the result", async () => {
    const steps: Step[] = [{ record: init }, { record: bgStarted("b1") }, { record: result("Started the suite.") }, { delay: 600, record: bgStopped("b1") }, { hang: true }];
    const { dir, cli, env } = fake([steps]);
    const started = Date.now();
    const outcome = await new ClaudeCodeAdapter({ command: cli }).run(request(dir, env, { resultGraceMs: 200 }), () => {});
    expect(outcome).toMatchObject({ ok: true, lingered: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(750);
  });

  it("leaves the process alone with a grace of 0 (the watchdog or timeout decides)", async () => {
    const { dir, cli, env } = fake([lingeringTurn("done")]);
    const outcome = await new ClaudeCodeAdapter({ command: cli }).run(request(dir, env, { resultGraceMs: 0, timeoutMs: 800 }), () => {});
    expect(outcome).toMatchObject({ ok: false, timedOut: true });
    expect(outcome.lingered).toBeUndefined();
  });

  it("applies to Codex: turn.completed then no exit", async () => {
    const steps: Step[] = [
      { record: { type: "thread.started", thread_id: "thread-1" } },
      { record: { type: "item.completed", item: { id: "i1", type: "agent_message", text: "Plan written." } } },
      { record: { type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }, hang: true },
    ];
    const { dir, cli, env } = fake([steps]);
    const adapter: AgentAdapter = new CodexAdapter({ command: cli });
    const outcome = await adapter.run(request(dir, env, { resultGraceMs: 200 }), () => {});
    expect(outcome).toMatchObject({ ok: true, lingered: true, sessionId: "thread-1" });
  });
});

describe("the runner and the run state with a lingering worker", () => {
  function launch(cwd: string, overrides: Partial<AgentLaunch> = {}): AgentLaunch {
    return {
      agentId: "m5-opening-campaign-a1", parentId: "orchestrator", role: "worker", title: "Opening campaign",
      profile: { backend: "claude-code", model: "m" }, prompt: "# Task m5", cwd, readOnly: false, allowSubagents: true,
      writableDirs: [], taskId: "m5-opening-campaign", continuation: { max: 2, handoffPath: join(cwd, "HANDOFF.md") }, resultGraceMs: 200, ...overrides,
    };
  }

  it("records agent_lingered and finishes the agent done, not cancelled", async () => {
    const { dir, cli, env } = fake([lingeringTurn("Missions 1-4 are finished and every M5 test passes.")]);
    const log = new EventLog(join(dir, "events.jsonl"));
    const outcome = await new AgentRunner(log, dir, env, {}).run(new ClaudeCodeAdapter({ command: cli }), launch(dir), new AbortController().signal);
    expect(outcome.result).toMatchObject({ ok: true, aborted: false, lingered: true });
    const events = readEvents(join(dir, "events.jsonl"));
    expect(events.find((event) => event.type === "agent_lingered")).toMatchObject({ agentId: "m5-opening-campaign-a1", graceSeconds: 0.2 });
    expect(events.filter((event): event is Extract<RunEvent, { type: "agent_finished" }> => event.type === "agent_finished").at(-1)).toMatchObject({ status: "done" });
    const state = foldEvents(events);
    expect(state.agents["m5-opening-campaign-a1"]).toMatchObject({ status: "done", lingered: true });
    expect(events.flatMap(runEventLines).some((line) => line.text.includes("stayed alive"))).toBe(true);
  });

  it("still resumes the session when the lingering turn's summary says the work is unfinished", async () => {
    const { dir, cli, env } = fake([
      lingeringTurn("I'm still waiting on the Chromium run before I can finish."),
      [{ record: init }, { record: text("Chromium run passed.") }, { record: result("Chromium run passed. All done.") }, { exit: 0 }],
    ]);
    const log = new EventLog(join(dir, "events.jsonl"));
    const outcome = await new AgentRunner(log, dir, env, {}).run(new ClaudeCodeAdapter({ command: cli }), launch(dir), new AbortController().signal);
    expect(outcome).toMatchObject({ continuations: 1, result: { ok: true, finalText: "Chromium run passed. All done." } });
    const events = readEvents(join(dir, "events.jsonl"));
    expect(events.find((event) => event.type === "continuation_requested")).toMatchObject({ reason: "unfinished", sessionId: SESSION });
  });
});

describe("recovery.resultGraceSeconds", () => {
  it("defaults to 60 and accepts 0", () => {
    expect(DEFAULT_CONFIG.recovery.resultGraceSeconds).toBe(60);
    expect(mergeConfig(DEFAULT_CONFIG, { recovery: { resultGraceSeconds: 0 } }).recovery.resultGraceSeconds).toBe(0);
  });
  it("rejects negative values", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { recovery: { resultGraceSeconds: -1 } })).toThrow(ConfigError);
  });
});
