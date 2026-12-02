/**
 * Admission by measured memory (`resources.admission`).
 *
 * `fit`: agents are admitted by what agents of this run really use, not a static count. The runaway
 * watch measures every agent each look (processes and containers); without its heavy commands,
 * which wait for heavy slots of their own, that is the agent's base footprint. A new agent starts
 * only while the working set, plus what running agents are expected to grow into (the typical peak
 * less what each uses now), plus one more typical peak, stays under the soft mark.
 *
 * `adaptive`: while runaways keep being stopped under memory pressure (or the kernel kills
 * processes), the worker limit steps down to three quarters of the agents running; once memory is
 * back under the resume mark with no such runaway for a while, it doubles until it no longer binds.
 * Runaways stopped with no memory pressure (a timeout, or one command over its own limit) say
 * nothing about how many agents fit, so they never move the limit.
 */
import type { AdmissionConfig } from "../config/config.js";
import type { RunEventInput } from "../events/types.js";
import type { RunState } from "../state/run-state.js";
import { peakEstimate } from "./heavy.js";

/** Peaks of finished agents kept for the estimate. */
const FINISHED_KEPT = 24;
/** Finished agents needed before their peaks are trusted over running agents'. */
const FINISHED_MIN = 3;

export class AgentFootprints {
  private readonly current = new Map<string, number>();
  private readonly peaks = new Map<string, number>();
  private finished: number[] = [];

  /** One look: each running agent's memory without its heavy commands. Agents no longer listed finished. */
  observe(base: ReadonlyMap<string, number>): void {
    for (const [agentId, bytes] of base) {
      this.current.set(agentId, bytes);
      this.peaks.set(agentId, Math.max(this.peaks.get(agentId) ?? 0, bytes));
    }
    for (const agentId of [...this.current.keys()]) {
      if (base.has(agentId)) continue;
      const peak = this.peaks.get(agentId) ?? 0;
      if (peak > 0) this.finished = [...this.finished, peak].slice(-FINISHED_KEPT);
      this.current.delete(agentId);
      this.peaks.delete(agentId);
    }
  }

  /** One agent's expected peak: finished agents' when enough finished, else running agents' so far; undefined before any look. */
  estimate(): number | undefined {
    if (this.finished.length >= FINISHED_MIN) return peakEstimate(this.finished);
    const running = [...this.peaks.values()];
    return running.length > 0 ? Math.max(...running, peakEstimate(this.finished) ?? 0) : undefined;
  }

  /** What running agents are still expected to grow into. */
  growth(estimate: number): number {
    let total = 0;
    for (const bytes of this.current.values()) total += Math.max(0, estimate - bytes);
    return total;
  }

  /** Whether one more agent fits under `softBytes` with `usedBytes` in use. */
  fits(usedBytes: number, softBytes: number): { fits: boolean; reason?: string; estimate?: number } {
    const estimate = this.estimate();
    if (estimate === undefined) return { fits: true };
    const growth = this.growth(estimate);
    if (usedBytes + growth + estimate <= softBytes) return { fits: true, estimate };
    const gb = (bytes: number): string => (bytes / 1024 ** 3).toFixed(1);
    return { fits: false, estimate, reason: `another agent would not fit: ${gb(usedBytes)} GB in use + ${gb(growth)} GB running agents typically grow into + ${gb(estimate)} GB per agent > ${gb(softBytes)} GB soft mark` };
  }
}

/** Runaway stops counted for the adaptive limit. */
const WINDOW_MS = 30 * 60_000;
/** No runaway for this long (and memory under the resume mark) before the limit steps up. */
const CALM_MS = 30 * 60_000;

export interface AdaptiveInput {
  now: number;
  /** Agents running now. */
  running: number;
  /** The worker limit before admission lowers it. */
  chosen: number;
  /** Memory under the resume mark. */
  calm: boolean;
}

/**
 * The adaptive worker limit: a pure step function of the run state, so a log replays to the same
 * limits. Returns the `concurrency_adjusted` event to log, or undefined when the limit stays.
 */
export function adaptConcurrency(state: RunState, config: AdmissionConfig, input: AdaptiveInput): RunEventInput | undefined {
  if (!config.adaptive) return undefined;
  const resources = state.resources;
  const current = resources?.concurrency?.limit;
  const last = resources?.concurrency ? Date.parse(resources.concurrency.ts) : -Infinity;
  if (input.now - last < config.stepMinutes * 60_000) return undefined;
  const pressured = (resources?.reaps ?? []).filter((reap) => reap.pressure !== "none" && Date.parse(reap.ts) <= input.now);
  const reaps = pressured.filter((reap) => input.now - Date.parse(reap.ts) <= WINDOW_MS);
  const kills = (resources?.oomKills ?? []).filter((kill) => input.now - Date.parse(kill.ts) <= WINDOW_MS && Date.parse(kill.ts) <= input.now);
  const perHour = reaps.length * (60 / (WINDOW_MS / 60_000));
  const lastReapAt = Math.max(-Infinity, ...pressured.map((reap) => Date.parse(reap.ts)));
  if (perHour >= config.reapsPerHour || kills.length > 0) {
    const base = Math.min(current ?? Number.POSITIVE_INFINITY, Math.max(input.running, 1));
    const to = Math.max(config.minAgents, Math.floor(base * 0.75));
    if (current !== undefined && to >= current) return undefined;
    if (current === undefined && to >= input.chosen) return undefined;
    const why = kills.length > 0 ? `the kernel killed processes for memory ${kills.length} time(s) in the last 30 min` : `${reaps.length} runaway commands stopped in the last 30 min (${Math.round(perHour)}/h)`;
    return { type: "concurrency_adjusted", ...(current !== undefined ? { from: current } : {}), to, reason: `${why}; ${input.running} agents running`, reapsLastHour: pressured.filter((reap) => input.now - Date.parse(reap.ts) <= 2 * WINDOW_MS).length };
  }
  if (current === undefined || !input.calm || input.now - lastReapAt < CALM_MS) return undefined;
  const up = current * 2;
  const reapsLastHour = pressured.filter((reap) => input.now - Date.parse(reap.ts) <= 2 * WINDOW_MS).length;
  if (up >= input.chosen) return { type: "concurrency_adjusted", from: current, reason: "memory is back under the resume mark with no runaway under pressure for 30 min: no limit from admission", reapsLastHour };
  return { type: "concurrency_adjusted", from: current, to: up, reason: "memory is back under the resume mark with no runaway under pressure for 30 min", reapsLastHour };
}
