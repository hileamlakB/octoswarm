/**
 * Turns a backend's streamed progress into a few `agent_progress` events per agent.
 *
 * A phase (thinking, writing, writing a tool call) is reported once it has lasted
 * PROGRESS_FIRST_MS, so short ones cost nothing, and then at most every `everyMs` while the
 * stream keeps moving. A silent stream reports nothing more: the dashboard counts the elapsed time
 * itself and shows when output last arrived.
 */
import type { AgentProgressPhase } from "../events/types.js";

export const PROGRESS_FIRST_MS = 5_000;
export const PROGRESS_EVERY_MS = 10_000;
/** Planners write the longest single responses (a whole plan), so they report more often. */
export const PLANNER_PROGRESS_EVERY_MS = 5_000;

export interface ProgressReport {
  phase: AgentProgressPhase;
  tool?: string;
  since: number;
  activeAt: number;
  outputTokens?: number;
}

interface Phase extends ProgressReport {
  timer?: NodeJS.Timeout;
}

export class LiveProgress {
  private readonly current = new Map<string, Phase>();
  private readonly reportedAt = new Map<string, number>();

  constructor(
    private readonly report: (agentId: string, progress: ProgressReport) => void,
    private readonly everyMs = PROGRESS_EVERY_MS,
  ) {}

  observe(agentId: string, phase: AgentProgressPhase, tool?: string, outputTokens?: number): void {
    const now = Date.now();
    let entry = this.current.get(agentId);
    if (!entry || entry.phase !== phase || entry.tool !== tool) {
      clearTimeout(entry?.timer);
      entry = { phase, tool, since: now, activeAt: now, outputTokens };
      this.current.set(agentId, entry);
    } else {
      entry.activeAt = now;
      if (outputTokens !== undefined) entry.outputTokens = outputTokens;
    }
    if (entry.timer) return;
    const due = Math.max(entry.since + PROGRESS_FIRST_MS, (this.reportedAt.get(agentId) ?? Number.NEGATIVE_INFINITY) + this.everyMs);
    const scheduled = entry;
    entry.timer = setTimeout(() => this.fire(agentId, scheduled), Math.max(0, due - now));
    entry.timer.unref();
  }

  /** The response landed (a message or tool call) or the agent stopped: its phase is over. */
  end(agentId: string): void {
    const entry = this.current.get(agentId);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.current.delete(agentId);
  }

  stop(): void {
    for (const agentId of [...this.current.keys()]) this.end(agentId);
  }

  private fire(agentId: string, entry: Phase): void {
    entry.timer = undefined;
    if (this.current.get(agentId) !== entry) return;
    this.reportedAt.set(agentId, Date.now());
    const { phase, tool, since, activeAt, outputTokens } = entry;
    this.report(agentId, { phase, tool, since, activeAt, outputTokens });
  }
}
