import type { AgentStreamEvent } from "./adapter.js";

export interface TrackedSubagent {
  ref: string;
  parentRef?: string;
  title: string;
  summary?: string;
  stoppedAt?: number;
}

/**
 * A stop reported this long before the agent's process ends is part of the shutdown. A stop
 * followed later by more work from the root agent was deliberate (the agent stopped it).
 */
export const CUT_OFF_WINDOW_MS = 5_000;

/**
 * Follows one agent process's subagents through its normalized stream: which are still open
 * (started, not finished) and which the harness stopped. When the process ends, both kinds were
 * cut off: a CLI that ends its turn stops the subagents still running in the background.
 */
export class SubagentTracker {
  private readonly open = new Map<string, TrackedSubagent>();
  private readonly stopped = new Map<string, TrackedSubagent>();

  constructor(
    private readonly windowMs = CUT_OFF_WINDOW_MS,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * Feeds one stream event. Returns subagents whose stop turned out to be deliberate: the root
   * agent kept working well after stopping them.
   */
  observe(event: AgentStreamEvent): TrackedSubagent[] {
    switch (event.kind) {
      case "subagent_started":
        if (!this.open.has(event.ref)) this.open.set(event.ref, { ref: event.ref, parentRef: event.parentRef, title: event.title });
        return [];
      case "subagent_finished": {
        const tracked = this.open.get(event.ref);
        this.open.delete(event.ref);
        if (event.stopped && tracked) this.stopped.set(event.ref, { ...tracked, summary: event.summary, stoppedAt: this.now() });
        return [];
      }
      case "message":
      case "activity":
      case "tool_call":
      case "tool_result":
        return event.agentRef === undefined ? this.takeDeliberateStops() : [];
      default:
        return [];
    }
  }

  /** Subagents started and not finished so far. */
  openSubagents(): TrackedSubagent[] {
    return [...this.open.values()];
  }

  /** Stopped by the harness, not yet known to be deliberate. */
  stoppedSubagents(): TrackedSubagent[] {
    return [...this.stopped.values()];
  }

  /** The process ended: every subagent still open or stopped during the shutdown was cut off. */
  settle(): TrackedSubagent[] {
    const cutOff = [...this.stopped.values(), ...this.open.values()];
    this.open.clear();
    this.stopped.clear();
    return cutOff;
  }

  private takeDeliberateStops(): TrackedSubagent[] {
    const now = this.now();
    const deliberate = [...this.stopped.values()].filter((item) => now - (item.stoppedAt ?? now) > this.windowMs);
    for (const item of deliberate) this.stopped.delete(item.ref);
    return deliberate;
  }
}
