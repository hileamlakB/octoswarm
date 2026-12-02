import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentAdapter } from "../src/agents/adapter.js";
import { EventLog } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner } from "../src/orchestrator/agent-runner.js";
import { LiveProgress, PLANNER_PROGRESS_EVERY_MS, PROGRESS_EVERY_MS, PROGRESS_FIRST_MS, type ProgressReport } from "../src/orchestrator/live-progress.js";
import { foldEvents } from "../src/state/run-state.js";
import { liveStatus } from "../ui/src/lib/activity.js";
import { tempDir } from "./helpers.js";

describe("LiveProgress", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T02:00:00Z"));
  });
  afterEach(() => vi.useRealTimers());

  function recorder(everyMs?: number) {
    const reports: { agentId: string; report: ProgressReport; at: number }[] = [];
    const progress = new LiveProgress((agentId, report) => reports.push({ agentId, report, at: Date.now() }), everyMs);
    return { progress, reports };
  }

  /** Feeds a delta every 100 ms for `ms`, like a streaming response. */
  function stream(progress: LiveProgress, ms: number, phase: "thinking" | "writing" = "writing", tokensAt = (t: number) => Math.round(t / 10)) {
    const start = Date.now();
    for (let t = 0; t < ms; t += 100) {
      progress.observe("planner-1", phase, undefined, tokensAt(Date.now() - start));
      vi.advanceTimersByTime(100);
    }
  }

  it("says nothing about short phases", () => {
    const { progress, reports } = recorder();
    stream(progress, PROGRESS_FIRST_MS - 500);
    progress.end("planner-1");
    vi.advanceTimersByTime(60_000);
    expect(reports).toEqual([]);
  });

  it("reports a long response a few seconds in and then on a steady beat, with the tokens so far", () => {
    const { progress, reports } = recorder(PLANNER_PROGRESS_EVERY_MS);
    const start = Date.now();
    stream(progress, 12 * 60_000);
    // 12 minutes at one report every 5 s after the first: about 144, not one per delta (7,200).
    expect(reports.length).toBeGreaterThan(130);
    expect(reports.length).toBeLessThan(150);
    expect(reports[0]!.at - start).toBe(PROGRESS_FIRST_MS);
    expect(reports[1]!.at - reports[0]!.at).toBe(PLANNER_PROGRESS_EVERY_MS);
    expect(reports.every((item) => item.report.since === start && item.report.phase === "writing")).toBe(true);
    expect(reports.at(-1)!.report.outputTokens).toBeGreaterThan(70_000);
  });

  it("starts a new phase when it changes, and goes quiet with the stream", () => {
    const { progress, reports } = recorder();
    stream(progress, 7_000, "thinking");
    const switched = Date.now();
    stream(progress, 30_000, "writing");
    expect(reports.map((item) => item.report.phase)).toEqual(["thinking", "writing", "writing", "writing"]);
    expect(reports[1]!.report.since).toBe(switched);
    expect(reports[2]!.at - reports[1]!.at).toBe(PROGRESS_EVERY_MS);
    const lastDelta = Date.now() - 100;
    const count = reports.length;
    vi.advanceTimersByTime(5 * 60_000);
    // One trailing report carries the final count and when output last arrived; then silence.
    expect(reports).toHaveLength(count + 1);
    expect(reports.at(-1)!.report.activeAt).toBe(lastDelta);
  });

  it("drops a report that was due when the response landed", () => {
    const { progress, reports } = recorder();
    stream(progress, 4_900);
    progress.end("planner-1");
    progress.observe("planner-1", "tool", "Bash");
    progress.stop();
    vi.advanceTimersByTime(60_000);
    expect(reports).toEqual([]);
  });
});

describe("live status", () => {
  const ts = (seconds: number) => new Date(Date.parse("2026-10-19T02:00:00Z") + seconds * 1000).toISOString();
  let seq = 0;
  const event = (fields: Record<string, unknown>, seconds: number) => ({ seq: ++seq, ts: ts(seconds), ...fields }) as RunEvent;
  const base = (): RunEvent[] => [
    event({ type: "run_started", runId: "r", goal: "g", repo: "/repo", baseBranch: "main", integrationBranch: "i", config: {} }, 0),
    event({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "", title: "Orchestrator" }, 0),
    event({ type: "agent_spawned", agentId: "planner-1", parentId: "orchestrator", role: "planner", backend: "claude-code", model: "m", title: "Initial plan" }, 0),
    event({ type: "agent_spawned", agentId: "w-a1", parentId: "orchestrator", role: "worker", backend: "codex", model: "m", title: "Worker", taskId: "w" }, 0),
  ];
  const now = (seconds: number) => Date.parse(ts(seconds));

  it("shows a planner writing its plan quietly on its card and panel, and clears once the plan lands", () => {
    const events = [
      ...base(),
      event({ type: "agent_progress", agentId: "planner-1", phase: "writing", since: ts(10), activeAt: ts(262), outputTokens: 18_400 }, 262),
    ];
    let state = foldEvents(events);
    const planner = state.agents["planner-1"]!;
    expect(planner.lastOutputAt).toBe(ts(262));
    expect(liveStatus(planner, now(262))).toEqual({ text: "Writing plan · 4m 12s · 18k tokens", quietFor: 0 });
    expect(liveStatus(planner, now(400))?.quietFor).toBe(138_000);

    state = foldEvents([...events, event({ type: "message", agentId: "planner-1", role: "assistant", text: "{...}" }, 270)]);
    expect(state.agents["planner-1"]!.progress).toBeUndefined();
    expect(liveStatus(state.agents["planner-1"]!, now(271))).toBeUndefined();
  });

  it("labels thinking and tool calls, and shows a long-running tool without progress events", () => {
    const events = [
      ...base(),
      event({ type: "agent_progress", agentId: "w-a1", phase: "tool", tool: "Write", since: ts(5), activeAt: ts(20), outputTokens: 900 }, 20),
    ];
    const writing = foldEvents(events).agents["w-a1"]!;
    expect(liveStatus(writing, now(20))?.text).toBe("Writing a file · 15s · 900 tokens");
    const thinking = foldEvents([...base(), event({ type: "agent_progress", agentId: "w-a1", phase: "thinking", since: ts(5), activeAt: ts(9) }, 9)]).agents["w-a1"]!;
    expect(liveStatus(thinking, now(9))?.text).toBe("Thinking · 4s");

    const tool = foldEvents([...events, event({ type: "tool_call", agentId: "w-a1", callId: "c", name: "Bash", input: "pnpm test" }, 30)]).agents["w-a1"]!;
    expect(tool.progress).toBeUndefined();
    expect(liveStatus(tool, now(40))).toBeUndefined();
    expect(liveStatus(tool, now(160))?.text).toMatch(/^Running `pnpm test` · 2m 10s$|· 2m 10s$/);
  });

  it("ignores progress for an agent that has finished, so old logs and replays stay unchanged", () => {
    const state = foldEvents([
      ...base(),
      event({ type: "agent_finished", agentId: "w-a1", status: "done" }, 30),
      event({ type: "agent_progress", agentId: "w-a1", phase: "writing", since: ts(31), activeAt: ts(36) }, 36),
    ]);
    expect(state.agents["w-a1"]!.progress).toBeUndefined();
    expect(liveStatus(state.agents["w-a1"]!, now(40))).toBeUndefined();
  });
});

describe("agent runner", () => {
  afterEach(() => vi.useRealTimers());

  it("logs a planner's long response as a few agent_progress events and clears it when the plan lands", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(new Date("2026-10-19T02:00:00Z"));
    const adapter: AgentAdapter = {
      name: "streaming",
      async run(_request, onEvent) {
        for (let t = 0; t < 12_000; t += 100) {
          onEvent({ kind: "progress", phase: "writing", outputTokens: t / 10 });
          await vi.advanceTimersByTimeAsync(100);
        }
        onEvent({ kind: "message", role: "assistant", text: "{\"tasks\": []}" });
        await vi.advanceTimersByTimeAsync(30_000);
        return { ok: true, finalText: "{}", exitCode: 0, timedOut: false, aborted: false };
      },
      async version() {
        return "1";
      },
    };
    const dir = tempDir("live-progress-");
    const events: RunEvent[] = [];
    const log = new EventLog(join(dir, "events.jsonl"));
    log.subscribe((event) => events.push(event));
    const launch = { agentId: "planner-1", parentId: "orchestrator", role: "planner" as const, title: "Initial plan", profile: { backend: "streaming", model: "m" }, prompt: "plan", cwd: tmpdir(), readOnly: true, allowSubagents: false, writableDirs: [] };
    await new AgentRunner(log, dir, {}, {}).run(adapter, launch, new AbortController().signal);
    const progress = events.filter((event): event is Extract<RunEvent, { type: "agent_progress" }> => event.type === "agent_progress");
    // At 5 s and 10 s, not 120 times; none after the plan landed.
    expect(progress.map((event) => event.outputTokens)).toEqual([490, 990]);
    expect(progress[0]).toMatchObject({ agentId: "planner-1", phase: "writing", since: "2026-10-19T02:00:00.000Z" });
    const run = { type: "run_started", runId: "r", goal: "g", repo: "/", baseSha: "x", seq: 0, ts: "2026-10-19T02:00:00.000Z" } as RunEvent;
    const midway = foldEvents([run, ...events.slice(0, events.indexOf(progress[1]!) + 1)]);
    expect(liveStatus(midway.agents["planner-1"]!, Date.parse("2026-10-19T02:00:11Z"))?.text).toBe("Writing plan \u00b7 11s \u00b7 990 tokens");
    expect(foldEvents([run, ...events]).agents["planner-1"]!.progress).toBeUndefined();
  });
});
