export type IntegrationCheckReason = "merges" | "minutes";

export interface IntegrationScheduleInput {
  /** Check after this many new merges since the last check. Unset: not by merges. */
  everyMerges?: number;
  /** Check once this many minutes passed since the last check (or since `since` when none ran yet). Unset: not by time. */
  everyMinutes?: number;
  /** Merges into the integration branch so far. */
  merges: number;
  /** Merges the last check covered (0 when none ran). */
  checkedMerges: number;
  /** Epoch ms the last check started; undefined when none ran yet. */
  lastCheckAt?: number;
  /** Epoch ms to measure from when no check ran yet (when the orchestrator started watching). */
  since: number;
  now: number;
  /** A check is running now. */
  running: boolean;
}

/** Why a periodic check should start now, or undefined when none is due. Whichever threshold is reached first wins; nothing is due without new merges. */
export function integrationCheckDue(input: IntegrationScheduleInput): IntegrationCheckReason | undefined {
  if (input.running) return undefined;
  const newMerges = input.merges - input.checkedMerges;
  if (newMerges <= 0) return undefined;
  if (input.everyMerges !== undefined && newMerges >= input.everyMerges) return "merges";
  if (input.everyMinutes !== undefined) {
    const baseline = input.lastCheckAt ?? input.since;
    if (input.now - baseline >= input.everyMinutes * 60_000) return "minutes";
  }
  return undefined;
}

/** Milliseconds until the time threshold would be reached (for a timer), or undefined when `everyMinutes` is unset. Never negative. */
export function msUntilTimeDue(input: Pick<IntegrationScheduleInput, "everyMinutes" | "lastCheckAt" | "since" | "now">): number | undefined {
  if (input.everyMinutes === undefined) return undefined;
  const baseline = input.lastCheckAt ?? input.since;
  const remaining = baseline + input.everyMinutes * 60_000 - input.now;
  return remaining <= 0 ? 0 : remaining;
}
