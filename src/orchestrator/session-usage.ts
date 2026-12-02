/**
 * What Octoswarm has counted per backend session, so a resumed session is not billed twice.
 *
 * Claude Code's `result` record (`modelUsage`, `total_cost_usd`) and Codex's `turn.completed`
 * usage are totals for the whole session, earlier `--resume` / `exec resume` processes included,
 * and they include the turns of processes that were killed. Each final report is therefore
 * counted as "session total minus what was already counted for that session".
 *
 * Cost Octoswarm priced itself from per-message usage while a turn ran is an estimate: when the
 * backend reports the session's real cost, that report replaces the estimates (the logged amount
 * can then be negative), so the session's logged cost ends equal to what the backend reported.
 */
import type { ForkKind, TokenUsage } from "../events/types.js";

export interface SessionTotals extends TokenUsage {
  /** Every cost logged for the session, estimates included. */
  costUsd: number;
  /** Part of `costUsd` priced by Octoswarm since the backend last reported the session's cost. */
  estimatedUsd: number;
  /** The totals when the backend last reported them, which is what a fork of the session inherits. */
  settled?: TokenUsage & { costUsd: number };
}

export function emptyTotals(): SessionTotals {
  return { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, estimatedUsd: 0 };
}

/**
 * A fork's starting totals: its source's as the backend last reported them. A fork of a finished
 * session (a base, a failed attempt) reports its source's totals too; a fork of a parent still
 * mid-turn reports only its own, so `kind: "parent"` starts empty.
 */
export function forkedTotals(source: SessionTotals | undefined, kind?: ForkKind): SessionTotals {
  const settled = kind === "parent" ? undefined : source?.settled;
  return settled ? { ...emptyTotals(), ...settled, estimatedUsd: 0, settled: { ...settled } } : emptyTotals();
}

export function settledSnapshot(totals: TokenUsage & { costUsd: number }): TokenUsage & { costUsd: number } {
  return {
    inputTokens: totals.inputTokens,
    outputTokens: totals.outputTokens,
    cachedInputTokens: totals.cachedInputTokens,
    ...(totals.cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens: totals.cacheWriteInputTokens } : {}),
    costUsd: totals.costUsd,
  };
}

export class SessionUsageLedger {
  private readonly counted = new Map<string, SessionTotals>();

  /** `earlier`: what earlier agents (e.g. an interrupted attempt) already counted for a session. */
  constructor(private readonly earlier: (sessionId: string) => SessionTotals | undefined = () => undefined) {}

  private totals(sessionId: string): SessionTotals {
    let totals = this.counted.get(sessionId);
    if (!totals) {
      totals = { ...emptyTotals(), ...(sessionId ? this.earlier(sessionId) : undefined) };
      this.counted.set(sessionId, totals);
    }
    return totals;
  }

  /** Records usage reported as an increment; `estimated` when Octoswarm priced it. */
  add(sessionId: string, usage: TokenUsage, costUsd: number | undefined, estimated: boolean): void {
    const totals = this.totals(sessionId);
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.cachedInputTokens += usage.cachedInputTokens;
    totals.cacheWriteInputTokens = (totals.cacheWriteInputTokens ?? 0) + (usage.cacheWriteInputTokens ?? 0);
    this.addCost(sessionId, costUsd ?? 0, estimated);
  }

  /**
   * Turns a session total into what is not counted yet. `costUsd` is undefined when the backend
   * reports no cost; the caller prices the returned tokens and records them with `addCost`.
   */
  settle(sessionId: string, total: TokenUsage & { costUsd?: number }): { usage: TokenUsage; costUsd?: number } {
    const totals = this.totals(sessionId);
    const usage: TokenUsage = {
      inputTokens: Math.max(0, total.inputTokens - totals.inputTokens),
      outputTokens: Math.max(0, total.outputTokens - totals.outputTokens),
      cachedInputTokens: Math.max(0, total.cachedInputTokens - totals.cachedInputTokens),
    };
    if (total.cacheWriteInputTokens !== undefined) {
      usage.cacheWriteInputTokens = Math.max(0, total.cacheWriteInputTokens - (totals.cacheWriteInputTokens ?? 0));
      totals.cacheWriteInputTokens = Math.max(totals.cacheWriteInputTokens ?? 0, total.cacheWriteInputTokens);
    }
    totals.inputTokens = Math.max(totals.inputTokens, total.inputTokens);
    totals.outputTokens = Math.max(totals.outputTokens, total.outputTokens);
    totals.cachedInputTokens = Math.max(totals.cachedInputTokens, total.cachedInputTokens);
    if (total.costUsd === undefined) {
      totals.settled = settledSnapshot({ ...totals, costUsd: totals.costUsd });
      return { usage };
    }
    const reported = totals.costUsd - totals.estimatedUsd;
    const costUsd = Math.max(0, total.costUsd - reported) - totals.estimatedUsd;
    totals.costUsd += costUsd;
    totals.estimatedUsd = 0;
    totals.settled = settledSnapshot(totals);
    return { usage, costUsd };
  }

  /**
   * A forked session's totals start with what its source last reported (Claude Code's result and
   * Codex's `turn.completed` count the inherited turns), so they start counted.
   */
  seed(sessionId: string, source: SessionTotals | undefined, kind?: ForkKind): void {
    if (!sessionId || this.counted.has(sessionId)) return;
    this.counted.set(sessionId, forkedTotals(source, kind));
  }

  addCost(sessionId: string, costUsd: number, estimated: boolean): void {
    const totals = this.totals(sessionId);
    totals.costUsd += costUsd;
    if (estimated) totals.estimatedUsd += costUsd;
  }
}
