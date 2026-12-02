import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "../src/agents/adapter.js";
import { ClaudeStreamParser } from "../src/agents/claude-code.js";
import { CodexStreamParser } from "../src/agents/codex.js";
import { DEFAULT_PRICING } from "../src/config/pricing.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import { SessionUsageLedger } from "../src/orchestrator/session-usage.js";
import { foldEvents } from "../src/state/run-state.js";

const MODEL = "claude-opus-5-5";

/**
 * Shapes of a real `claude -p` session and its `--resume` (Claude Code 2.1.302): the result's
 * `modelUsage` and `total_cost_usd` are session totals, so the second one includes the first turn.
 */
function claudeTurn(turn: 1 | 2): unknown[] {
  const message = turn === 1
    ? { id: "msg-1", model: MODEL, usage: { input_tokens: 2, cache_creation_input_tokens: 10_877, cache_read_input_tokens: 11_352, output_tokens: 5 } }
    : { id: "msg-2", model: MODEL, usage: { input_tokens: 2, cache_creation_input_tokens: 8_311, cache_read_input_tokens: 13_960, output_tokens: 6 } };
  const total = turn === 1
    ? { inputTokens: 2, outputTokens: 5, cacheReadInputTokens: 11_352, cacheCreationInputTokens: 10_877, cost: 0.0015 }
    : { inputTokens: 4, outputTokens: 11, cacheReadInputTokens: 25_312, cacheCreationInputTokens: 19_188, cost: 0.0027 };
  return [
    { type: "system", subtype: "init", session_id: "s1", model: MODEL },
    { type: "assistant", message: { ...message, content: [{ type: "text", text: turn === 1 ? "ONE" : "NEXT" }] } },
    {
      type: "result",
      subtype: "success",
      session_id: "s1",
      result: turn === 1 ? "ONE" : "NEXT",
      total_cost_usd: total.cost,
      usage: { input_tokens: 2, output_tokens: turn === 1 ? 5 : 6 },
      modelUsage: { [MODEL]: { inputTokens: total.inputTokens, outputTokens: total.outputTokens, cacheReadInputTokens: total.cacheReadInputTokens, cacheCreationInputTokens: total.cacheCreationInputTokens } },
    },
  ];
}

/** Runs the real Claude parser over recorded records, the way the CLI adapter does. */
const replayAdapter: AgentAdapter = {
  name: "claude-code",
  async run(request, sink) {
    const parser = new ClaudeStreamParser();
    for (const record of claudeTurn(request.resumeSessionId ? 2 : 1)) for (const event of parser.feed(record)) sink(event);
    const finished = parser.finish();
    return { ...finished, exitCode: 0, timedOut: false, aborted: false };
  },
  async version() {
    return "test";
  },
};

function launch(dir: string, agentId: string, resumeSessionId?: string): AgentLaunch {
  return {
    agentId,
    parentId: "orchestrator",
    role: "worker",
    title: "Say a word",
    profile: { backend: "claude-code", model: MODEL },
    prompt: "# Task t1: Say a word",
    cwd: dir,
    readOnly: false,
    allowSubagents: false,
    writableDirs: [],
    taskId: "t1",
    resumeSessionId,
  };
}

function usageOf(events: RunEvent[]): Extract<RunEvent, { type: "usage" }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: "usage" }> => event.type === "usage");
}

describe("cost of a resumed backend session", () => {
  it("counts the session's total once when a later attempt resumes it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osw-usage-"));
    const path = join(dir, "events.jsonl");
    const log = new EventLog(path);
    const state = foldEvents([]);
    log.subscribe((event) => foldEvents([event], state));
    const runner = new AgentRunner(log, dir, {}, DEFAULT_PRICING, undefined, (sessionId) => state.sessionUsage[sessionId]);

    await runner.run(replayAdapter, launch(dir, "t1-a1"), new AbortController().signal);
    expect(state.totals.costUsd).toBeCloseTo(0.0015, 9);
    await runner.run(replayAdapter, launch(dir, "t1-a2", "s1"), new AbortController().signal);

    const usage = usageOf(readEvents(path));
    expect(usage.every((event) => event.sessionId === "s1")).toBe(true);
    // The live message estimate plus the final report add up to the backend's session total.
    expect(state.totals.costUsd).toBeCloseTo(0.0027, 9);
    expect(state.totals.usage.outputTokens).toBe(11);
    expect(state.agents["t1-a2"]?.costUsd).toBeCloseTo(0.0012, 9);
  });

  it("does not count the live per-message estimate on top of the reported total", async () => {
    const dir = mkdtempSync(join(tmpdir(), "osw-usage-"));
    const path = join(dir, "events.jsonl");
    const runner = new AgentRunner(new EventLog(path), dir, {}, DEFAULT_PRICING);
    const outcome = await runner.run(replayAdapter, launch(dir, "t1-a1"), new AbortController().signal);
    const usage = usageOf(readEvents(path));
    expect(usage[0]?.estimated).toBe(true);
    expect(usage.reduce((sum, event) => sum + (event.costUsd ?? 0), 0)).toBeCloseTo(0.0015, 9);
    expect(outcome.costUsd).toBeCloseTo(0.0015, 9);
  });

  it("reports Codex thread totals from exec resume as the missing part only", () => {
    const ledger = new SessionUsageLedger();
    const turns = [
      { input_tokens: 13_246, cached_input_tokens: 0, output_tokens: 5 },
      { input_tokens: 26_509, cached_input_tokens: 12_672, output_tokens: 10 },
      { input_tokens: 39_789, cached_input_tokens: 25_344, output_tokens: 15 },
    ];
    const counted = turns.map((usage) => {
      const parser = new CodexStreamParser();
      parser.feed({ type: "thread.started", thread_id: "th-1" });
      const [event] = parser.feed({ type: "turn.completed", usage });
      if (event?.kind !== "usage" || !event.sessionTotal) throw new Error("expected a session total");
      return ledger.settle("th-1", event.sessionTotal).usage;
    });
    expect(counted.map((usage) => usage.outputTokens)).toEqual([5, 5, 5]);
    expect(counted.map((usage) => usage.inputTokens)).toEqual([13_246, 13_263, 13_280]);
  });

  it("replaces live estimates with the backend's reported cost, including a killed turn's", () => {
    const ledger = new SessionUsageLedger();
    // A killed process: only live per-message usage, priced by Octoswarm.
    ledger.add("s1", { inputTokens: 100, outputTokens: 50, cachedInputTokens: 0 }, 0.01, true);
    // The resumed process reports the session's real cost, the killed turn included.
    const first = ledger.settle("s1", { inputTokens: 80, outputTokens: 40, cachedInputTokens: 0, costUsd: 0.008 });
    expect(first.usage).toEqual({ inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 });
    expect(first.costUsd).toBeCloseTo(-0.002, 9);
    ledger.add("s1", { inputTokens: 20, outputTokens: 5, cachedInputTokens: 0 }, 0.004, true);
    expect(ledger.settle("s1", { inputTokens: 130, outputTokens: 60, cachedInputTokens: 0, costUsd: 0.013 }).costUsd).toBeCloseTo(0.001, 9);
  });
});

describe("an interrupted agent's live estimate", () => {
  let seq = 0;
  const at = () => ({ seq: ++seq, ts: `2026-10-19T00:00:${String(seq).padStart(2, "0")}.000Z` });
  const spawn = (agentId: string, backend = "claude-code"): RunEvent => ({ type: "agent_spawned", ...at(), agentId, parentId: "orchestrator", role: "worker", backend, model: MODEL, title: agentId, taskId: "t", brief: "" });
  const session = (agentId: string, sessionId: string, extra: Partial<Extract<RunEvent, { type: "agent_session" }>> = {}): RunEvent => ({ type: "agent_session", ...at(), agentId, sessionId, ...extra });
  const estimate = (agentId: string, costUsd: number): RunEvent => ({ type: "usage_estimate", ...at(), agentId, model: MODEL, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd });
  const resumed = (...agents: string[]): RunEvent => ({ type: "run_resumed", ...at(), interruptedAgents: agents, requeuedTasks: ["t"] });
  const message = (agentId: string, sessionId: string, costUsd: number): RunEvent => ({ type: "usage", ...at(), agentId, model: MODEL, usage: { inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 }, costUsd, estimated: true, sessionId, contextTokens: 10 });
  const total = (agentId: string, sessionId: string, costUsd: number): RunEvent => ({ type: "usage", ...at(), agentId, model: MODEL, usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, costUsd, sessionId, settled: true });
  const interrupted = (backend = "claude-code"): RunEvent[] => {
    seq = 0;
    return [spawn("a1", backend), session("a1", "s1"), message("a1", "s1", 1), estimate("a1", 0.9), resumed("a1")];
  };

  it("is dropped when the resumed session reports its total, which covers the killed turns", () => {
    const events = [...interrupted(), spawn("a2"), session("a2", "s1", { resumedFrom: "s1" }), message("a2", "s1", 0.5)];
    // Per-message usage of the continuation is not a session total: the estimate still stands.
    expect(foldEvents(events).agents.a1!.costUsd).toBeCloseTo(1.9);
    const state = foldEvents([...events, total("a2", "s1", 1.2)]);
    expect(state.agents.a1!.costUsd).toBeCloseTo(1);
    expect(state.agents.a1!.pendingCostUsd).toBeUndefined();
    expect(state.agents.a1!.costCorrectionUsd).toBeCloseTo(0.9);
    expect(state.totals.costUsd).toBeCloseTo(1 + 0.5 + 1.2);
    expect(state.unconfirmedEstimates).toEqual({});
  });

  it("is dropped when a retry fork of the session reports, but not a parent fork", () => {
    const retry = foldEvents([...interrupted(), spawn("a2"), session("a2", "s2", { forkedFrom: "s1", fork: "retry" }), total("a2", "s2", 2)]);
    expect(retry.agents.a1!.costUsd).toBeCloseTo(1);
    const parent = foldEvents([...interrupted(), spawn("a2"), session("a2", "s2", { forkedFrom: "s1", fork: "parent" }), total("a2", "s2", 2)]);
    expect(parent.agents.a1!.costUsd).toBeCloseTo(1.9);
  });

  it("is dropped through a chain of interrupted continuations", () => {
    const state = foldEvents([
      ...interrupted(),
      spawn("a2"), session("a2", "s1", { resumedFrom: "s1" }), estimate("a2", 0.4), resumed("a2"),
      spawn("a3"), session("a3", "s1", { resumedFrom: "s1" }), total("a3", "s1", 3),
    ]);
    expect(state.agents.a1!.costUsd).toBeCloseTo(1);
    expect(state.agents.a2!.costUsd).toBeCloseTo(0);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(1.3);
  });

  it("is kept when nothing reports the session again, or the backend reports per process (Cursor)", () => {
    expect(foldEvents(interrupted()).agents.a1!.costUsd).toBeCloseTo(1.9);
    const cursor = foldEvents([...interrupted("cursor"), spawn("a2", "cursor"), session("a2", "s1", { resumedFrom: "s1" }), { type: "usage", ...at(), agentId: "a2", model: MODEL, usage: { inputTokens: 5, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 0.3, estimated: true, sessionId: "s1" }]);
    expect(cursor.agents.a1!.costUsd).toBeCloseTo(1.9);
  });
});

describe("logs written before usage was counted per session", () => {
  let seq = 0;
  const at = () => ({ seq: ++seq, ts: `2026-10-18T00:00:${String(seq).padStart(2, "0")}.000Z` });
  const start = (backend: string): RunEvent[] => {
    seq = 0;
    return [
      { type: "run_started", ...at(), runId: "r1", goal: "g", cwd: "/tmp", integrationBranch: "b", baseSha: "x", config: {} } as unknown as RunEvent,
      { type: "agent_spawned", ...at(), agentId: "w", parentId: "orchestrator", role: "worker", backend, model: MODEL, title: "w", taskId: "t", brief: "" } as RunEvent,
    ];
  };
  const process = (pid: number): RunEvent => ({ type: "agent_process", ...at(), agentId: "w", pid, command: "claude" });
  const session = (sessionId: string): RunEvent => ({ type: "agent_session", ...at(), agentId: "w", sessionId });
  const usage = (outputTokens: number, costUsd: number, estimated = false): RunEvent => ({
    type: "usage", ...at(), agentId: "w", model: MODEL, usage: { inputTokens: 0, outputTokens, cachedInputTokens: 0 }, costUsd, ...(estimated ? { estimated } : {}),
  });

  it("replaces Claude's live estimates with the reported total", () => {
    const state = foldEvents([...start("claude-code"), process(1), session("s1"), usage(100, 6, true), usage(50, 4.5)]);
    expect(state.agents.w!.costUsd).toBeCloseTo(4.5);
    expect(state.agents.w!.usage.outputTokens).toBe(150);
    expect(state.totals.costUsd).toBeCloseTo(4.5);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(6);
  });

  it("counts a resumed Claude session once", () => {
    // Process 2 resumes s1 and reports the session total, $7 and 80 tokens, the tokens net of its live 10.
    const state = foldEvents([...start("claude-code"), process(1), session("s1"), usage(40, 4), process(2), session("s1"), usage(10, 1, true), usage(70, 7)]);
    expect(state.agents.w!.costUsd).toBeCloseTo(7);
    expect(state.agents.w!.usage.outputTokens).toBe(80);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(5);
  });

  it("adds reports from one Claude process that repeats its init", () => {
    // The old parser logged the second result net of the first, within the same process.
    const state = foldEvents([...start("claude-code"), process(1), session("s1"), usage(40, 4), session("s1"), usage(5, 0.5)]);
    expect(state.agents.w!.costUsd).toBeCloseTo(4.5);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(0);
  });

  it("takes deltas of Codex thread totals and prices them at current list prices", () => {
    const codex = (inputTokens: number, cachedInputTokens: number, outputTokens: number, costUsd: number): RunEvent => ({
      type: "usage", ...at(), agentId: "w", model: "gpt-6-astra", usage: { inputTokens, outputTokens, cachedInputTokens }, costUsd, estimated: true,
    });
    // Logged with the old $5 / $0.50 / $30 table: $1.70, then the thread total $2.63.
    const state = foldEvents([...start("codex"), process(1), session("t1"), codex(1_000_000, 800_000, 10_000, 1.7), process(2), session("t1"), codex(1_600_000, 1_300_000, 16_000, 2.63)]);
    // 300K uncached x $10 + 1.3M cached x $1 + 16K output x $50.
    expect(state.agents.w!.costUsd).toBeCloseTo(5.1);
    expect(state.agents.w!.usage.outputTokens).toBe(16_000);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(4.33 - 5.1);
  });

  it("drops an interrupted Codex agent's estimate once its resumed thread reports, without a settled flag", () => {
    // GHOSTLINE refs-weapons-a1: $4.92 of live estimate at the upgrade; refs-weapons-a2's first report was the thread total.
    const events: RunEvent[] = [
      ...start("codex"),
      session("t1"),
      { type: "usage_estimate", ...at(), agentId: "w", model: "gpt-6-astra", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd: 4.92 },
      { type: "run_resumed", ...at(), interruptedAgents: ["w"], requeuedTasks: ["t"] },
      { type: "agent_spawned", ...at(), agentId: "w2", parentId: "orchestrator", role: "worker", backend: "codex", model: "gpt-6-astra", title: "w", taskId: "t", brief: "" },
      { type: "agent_session", ...at(), agentId: "w2", sessionId: "t1", resumedFrom: "t1" },
    ];
    expect(foldEvents(events).totals.costUsd).toBeCloseTo(4.92);
    const state = foldEvents([...events, { type: "usage", ...at(), agentId: "w2", model: "gpt-6-astra", usage: { inputTokens: 7_361_295, outputTokens: 39_966, cachedInputTokens: 7_033_786 }, costUsd: 13.13, estimated: true, sessionId: "t1" }]);
    expect(state.agents.w!.costUsd).toBe(0);
    expect(state.agents.w!.costCorrectionUsd).toBeCloseTo(4.92);
    expect(state.totals.costUsd).toBeCloseTo(13.13);
    expect(state.totals.costCorrectionUsd).toBeCloseTo(4.92);
  });

  it("leaves new logs alone", () => {
    const events = [...start("claude-code"), process(1), session("s1"), { ...usage(100, 6, true), sessionId: "s1" } as RunEvent, { ...usage(0, -1.5), sessionId: "s1" } as RunEvent];
    const state = foldEvents(events);
    expect(state.agents.w!.costUsd).toBeCloseTo(4.5);
    expect(state.totals.costCorrectionUsd).toBe(0);
  });
});
