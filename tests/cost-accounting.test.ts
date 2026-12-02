import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { adapterPricing, type AgentAdapter } from "../src/agents/adapter.js";
import { ClaudeStreamParser } from "../src/agents/claude-code.js";
import { CodexAdapter, CodexStreamParser } from "../src/agents/codex.js";
import { CursorAdapter, CursorStreamParser } from "../src/agents/cursor.js";
import { loadConfig } from "../src/config/config.js";
import { DEFAULT_PRICING, findPricing, isCursorOwnModel, priceUsage } from "../src/config/pricing.js";
import { EventLog } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import { SessionUsageLedger } from "../src/orchestrator/session-usage.js";
import { foldEvents } from "../src/state/run-state.js";
import { agentCostBasis, costBasis, costBasisLabel, costBasisNote, costUnreported } from "../ui/src/lib/backends.js";

const opus = findPricing(DEFAULT_PRICING, "claude-opus-5-5");
const astra = findPricing(DEFAULT_PRICING, "gpt-6-astra");

describe("price table", () => {
  it("reproduces what Claude Code reports for a session", () => {
    // modelUsage of a GHOSTLINE worker (Claude Code 2.1.302); its total_cost_usd was $15.1197928.
    const usage = { inputTokens: 292 + 451_856 + 46_597_124, cachedInputTokens: 46_597_124, cacheWriteInputTokens: 451_856, outputTokens: 176_996 };
    expect(priceUsage(usage, opus)).toBeCloseTo(15.1197928, 6);
  });

  it("bills cache writes above input, 1-hour writes above 5-minute ones", () => {
    const million = { inputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 0 };
    expect(priceUsage(million, opus)).toBeCloseTo(4);
    expect(priceUsage({ ...million, cacheWriteInputTokens: 1_000_000 }, opus)).toBeCloseTo(5);
    expect(priceUsage({ ...million, cacheWriteInputTokens: 1_000_000, cacheWrite1hInputTokens: 1_000_000 }, opus)).toBeCloseTo(8);
    expect(priceUsage({ ...million, cacheWriteInputTokens: 1_000_000 }, astra)).toBeCloseTo(12.5);
  });

  it("prices a Codex planner turn at OpenAI's Standard list prices", () => {
    const parser = new CodexStreamParser();
    parser.feed({ type: "thread.started", thread_id: "t1" });
    const [usage] = parser.feed({
      type: "turn.completed",
      usage: { input_tokens: 262_822, cached_input_tokens: 203_475, cache_write_input_tokens: 59_326, output_tokens: 14_465, reasoning_output_tokens: 6_084 },
    });
    expect(usage).toMatchObject({ kind: "usage", outputTokens: 14_465, cacheWriteInputTokens: 59_326 });
    if (usage?.kind !== "usage") throw new Error("no usage");
    // 21 uncached x $10 + 203,475 cached x $1 + 59,326 written x $12.50 + 14,465 output x $50; the old table gave $1.01.
    expect(priceUsage(usage, astra)).toBeCloseTo(1.66851, 5);
  });
});

describe("pricing config", () => {
  it("reads cache-write prices", () => {
    const repo = mkdtempSync(join(tmpdir(), "octo-pricing-"));
    const path = join(repo, "config.json");
    writeFileSync(path, JSON.stringify({ pricing: { "my-model": { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3, cacheWritePerMTok: 3.75, cacheWrite1hPerMTok: 6 } } }));
    expect(loadConfig(repo, path).config.pricing["my-model"]).toEqual({ inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3, cacheWritePerMTok: 3.75, cacheWrite1hPerMTok: 6 });
    writeFileSync(path, JSON.stringify({ pricing: { "my-model": { inputPerMTok: 3, outputPerMTok: 15, cacheWritePerMTok: "x" } } }));
    expect(() => loadConfig(repo, path)).toThrow(/cacheWritePerMTok/);
  });
});

describe("resumed sessions", () => {
  it("prices only the new tokens of a resumed Codex thread, cache writes included", () => {
    // turn.completed of `codex exec` and its `exec resume` in one GHOSTLINE loop (Codex 0.163.0).
    const ledger = new SessionUsageLedger();
    const first = ledger.settle("t1", { inputTokens: 18_924_323, cachedInputTokens: 18_692_624, cacheWriteInputTokens: 231_246, outputTokens: 122_953 });
    const second = ledger.settle("t1", { inputTokens: 51_167_640, cachedInputTokens: 50_559_777, cacheWriteInputTokens: 595_919, outputTokens: 263_803 });
    expect(first.usage.cacheWriteInputTokens).toBe(231_246);
    expect(second.usage).toEqual({ inputTokens: 32_243_317, cachedInputTokens: 31_867_153, cacheWriteInputTokens: 364_673, outputTokens: 140_850 });
  });

  it("keeps Claude's 5-minute and 1-hour cache writes in live estimates", () => {
    const parser = new ClaudeStreamParser();
    parser.feed({ type: "system", subtype: "init", session_id: "s1", model: "claude-opus-5-5" });
    const [usage] = parser.feed({
      type: "assistant",
      message: {
        id: "m1",
        model: "claude-opus-5-5",
        content: [],
        usage: { input_tokens: 2, cache_creation_input_tokens: 3_000, cache_read_input_tokens: 10_000, output_tokens: 8, cache_creation: { ephemeral_5m_input_tokens: 1_000, ephemeral_1h_input_tokens: 2_000 } },
      },
    });
    expect(usage).toMatchObject({ inputTokens: 13_002, cachedInputTokens: 10_000, cacheWriteInputTokens: 3_000, cacheWrite1hInputTokens: 2_000 });
  });
});

describe("cost basis", () => {
  let seq = 0;
  const at = () => ({ seq: ++seq, ts: `2026-10-18T00:00:${String(seq).padStart(2, "0")}.000Z` });
  const spawn = (agentId: string, backend: string, model: string, role = "worker"): RunEvent =>
    ({ type: "agent_spawned", ...at(), agentId, parentId: "orchestrator", role, backend, model, title: agentId, taskId: "t", brief: "" }) as RunEvent;
  const usage = (agentId: string, costUsd: number, estimated: boolean, sessionId: string): RunEvent =>
    ({ type: "usage", ...at(), agentId, model: "m", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd, ...(estimated ? { estimated } : {}), sessionId }) as RunEvent;

  it("tells reported from estimated cost", () => {
    seq = 0;
    const state = foldEvents([
      { type: "run_started", ...at(), runId: "r1", goal: "g", cwd: "/tmp", integrationBranch: "b", baseSha: "x", config: {} } as unknown as RunEvent,
      spawn("p", "codex", "gpt-6-astra", "planner"),
      spawn("w", "claude-code", "claude-opus-5-5"),
      usage("p", 1.67, true, "t1"),
      usage("w", 3, true, "s1"),
      usage("w", 5, false, "s1"),
    ]);
    expect(state.agents.w!.costReported).toBe(true);
    expect(state.agents.p!.costReported).toBeUndefined();
    const basis = costBasis(state);
    expect(basis).toMatchObject({ reportedUsd: 8, estimatedUsd: 1.67, reportedBy: ["Claude Code"], estimatedFor: ["Codex"] });
    expect(costBasisLabel(basis)).toBe("reported + estimated");
    expect(costBasisNote(basis)).toMatch(/Claude Code: \$8\.00 reported by the CLI itself\. Codex: \$1\.67 estimated .* list prices as of 2026-10-18/);
    expect(agentCostBasis(state.agents.w!)).toBe("reported by Claude Code");
    expect(agentCostBasis(state.agents.p!)).toBe("estimated, prices of 2026-10-18");
  });
});

describe("Cursor cost", () => {
  /** The terminal record of `agent -p --output-format stream-json` (CLI 2026.10.16). */
  const result = (session: string, usage: Record<string, number>) => ({ type: "result", subtype: "success", is_error: false, result: "done", session_id: session, usage });
  const usageOf = (record: unknown) => {
    const parser = new CursorStreamParser();
    const event = parser.feed(record).find((item) => item.kind === "usage");
    if (event?.kind !== "usage") throw new Error("no usage");
    return event;
  };
  // A Claude Sonnet 5.5 turn through Cursor: nearly all of its uncached input is a cache write.
  const sonnetTurn = { inputTokens: 6, outputTokens: 122, cacheReadTokens: 33_457, cacheWriteTokens: 17_648 };

  it("reproduces GHOSTLINE workers' Grok and Composer turns at Cursor's rates", () => {
    const cursor = new CursorAdapter();
    const grok = usageOf(result("g", { inputTokens: 57_787, outputTokens: 9_035, cacheReadTokens: 433_792, cacheWriteTokens: 0 }));
    // 57,787 x $4 + 433,792 cached x $1 + 9,035 x $12 (Grok 4.6 Fast).
    expect(priceUsage(grok, cursor.pricing(DEFAULT_PRICING, "cursor-grok-4.6-high-fast"))).toBeCloseTo(0.77336, 6);
    const composer = usageOf(result("c", { inputTokens: 39_390, outputTokens: 3_591, cacheReadTokens: 339_999, cacheWriteTokens: 0 }));
    expect(priceUsage(composer, cursor.pricing(DEFAULT_PRICING, "composer-2.5"))).toBeCloseTo(0.0966723, 7);
  });

  it("prices Claude's cache writes through Cursor at the cache-write rate", () => {
    const usage = usageOf(result("s", sonnetTurn));
    expect(usage).toMatchObject({ inputTokens: 6 + 33_457 + 17_648, cachedInputTokens: 33_457, cacheWriteInputTokens: 17_648 });
    // 6 x $2 + 17,648 written x $2.50 + 33,457 cached x $0.10 + 122 x $10; the input rate gave $0.0399.
    expect(priceUsage(usage, new CursorAdapter().pricing(DEFAULT_PRICING, "claude-sonnet-5-5-low"))).toBeCloseTo(0.0486977, 7);
  });

  it("adds the Cursor Token Rate to every token of a third-party model only", () => {
    const teams = new CursorAdapter({ tokenRatePerMTok: 0.25 });
    const usage = usageOf(result("s", sonnetTurn));
    // Plus 51,233 tokens x $0.25.
    expect(priceUsage(usage, teams.pricing(DEFAULT_PRICING, "claude-sonnet-5-5-low"))).toBeCloseTo(0.0486977 + 0.01280825, 7);
    for (const model of ["composer-2.5", "composer-2.5-fast", "cursor-grok-4.6-high-fast", "grok-4.7-high"]) {
      expect(teams.pricing(DEFAULT_PRICING, model)).toEqual(findPricing(DEFAULT_PRICING, model));
    }
    expect(teams.pricing(DEFAULT_PRICING, "auto")).toBeUndefined();
    expect(isCursorOwnModel("claude-opus-5-5-high-fast")).toBe(false);
    expect(adapterPricing(new CodexAdapter(), DEFAULT_PRICING, "gpt-6-astra")).toEqual(astra);
  });

  it("reads the token rate for the Cursor backend only", () => {
    const repo = mkdtempSync(join(tmpdir(), "octo-pricing-"));
    const path = join(repo, "config.json");
    writeFileSync(path, JSON.stringify({ backends: { cursor: { tokenRatePerMTok: 0.25 } } }));
    expect(loadConfig(repo, path).config.backends.cursor?.tokenRatePerMTok).toBe(0.25);
    writeFileSync(path, JSON.stringify({ backends: { cursor: { tokenRatePerMTok: -1 } } }));
    expect(() => loadConfig(repo, path)).toThrow(/tokenRatePerMTok/);
    writeFileSync(path, JSON.stringify({ backends: { "claude-code": { tokenRatePerMTok: 0.25 } } }));
    expect(() => loadConfig(repo, path)).toThrow(/cursor only/);
  });

  it("counts each process of a resumed Cursor session once, at the backend's price", async () => {
    const turns = [
      { inputTokens: 1_000, outputTokens: 100, cacheReadTokens: 20_000, cacheWriteTokens: 5_000 },
      { inputTokens: 10, outputTokens: 50, cacheReadTokens: 25_000, cacheWriteTokens: 1_000 },
    ];
    const teams = new CursorAdapter({ tokenRatePerMTok: 0.25 });
    let pass = 0;
    const replay: AgentAdapter = {
      name: "cursor",
      async run(_request, sink) {
        const parser = new CursorStreamParser();
        for (const event of parser.feed(result("cs-1", turns[pass++]!))) sink(event);
        return { ...parser.finish(), exitCode: 0, timedOut: false, aborted: false };
      },
      async version() {
        return "test";
      },
      pricing: (table, model) => teams.pricing(table, model),
    };
    const dir = mkdtempSync(join(tmpdir(), "osw-cursor-usage-"));
    const log = new EventLog(join(dir, "events.jsonl"));
    const state = foldEvents([]);
    log.subscribe((event) => foldEvents([event], state));
    const runner = new AgentRunner(log, dir, {}, DEFAULT_PRICING);
    const launch = (agentId: string, resumeSessionId?: string): AgentLaunch => ({
      agentId, parentId: "orchestrator", role: "worker", title: "t", profile: { backend: "cursor", model: "claude-sonnet-5-5-low" },
      prompt: "# Task t1", cwd: dir, readOnly: false, allowSubagents: false, writableDirs: [], taskId: "t1", resumeSessionId,
    });
    await runner.run(replay, launch("t1-a1"), new AbortController().signal);
    await runner.run(replay, launch("t1-a2", "cs-1"), new AbortController().signal);
    const sonnet = { inputPerMTok: 2, cachedInputPerMTok: 0.1, cacheWritePerMTok: 2.5, outputPerMTok: 10 };
    const expected = turns.map((turn) =>
      (turn.inputTokens * sonnet.inputPerMTok + turn.cacheReadTokens * sonnet.cachedInputPerMTok + turn.cacheWriteTokens * sonnet.cacheWritePerMTok + turn.outputTokens * sonnet.outputPerMTok
        + 0.25 * (turn.inputTokens + turn.outputTokens + turn.cacheReadTokens + turn.cacheWriteTokens)) / 1_000_000);
    expect(state.agents["t1-a1"]?.costUsd).toBeCloseTo(expected[0]!, 9);
    expect(state.agents["t1-a2"]?.costUsd).toBeCloseTo(expected[1]!, 9);
    expect(state.totals.costUsd).toBeCloseTo(expected[0]! + expected[1]!, 9);
  });

  it("marks Cursor subagents' cost as not reported", () => {
    expect(costUnreported({ backend: "cursor", role: "subagent", costUsd: 0 })).toBe(true);
    expect(costUnreported({ backend: "cursor", role: "worker", costUsd: 0 })).toBe(false);
    expect(costUnreported({ backend: "claude-code", role: "subagent", costUsd: 0 })).toBe(false);
  });
});
