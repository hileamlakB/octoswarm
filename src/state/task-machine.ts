import type { TaskStatus } from "../events/types.js";

/**
 * Legal task transitions. `queued -> running -> gating -> merging -> done` is the happy path;
 * `running -> queued` is a retry (crash resume or a failed attempt with attempts left).
 * `blocked|failed -> gating` is the planner accepting the branch as it is.
 */
const TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
  pending: ["queued", "cancelled", "failed"],
  queued: ["running", "cancelled", "pending"],
  running: ["gating", "blocked", "failed", "queued", "cancelled"],
  gating: ["merging", "failed", "queued", "blocked"],
  // merging -> gating: a resumed run re-checks a merge that a crash interrupted.
  merging: ["done", "failed", "queued", "gating"],
  blocked: ["queued", "cancelled", "gating"],
  failed: ["queued", "cancelled", "gating"],
  done: [],
  cancelled: [],
};

const TERMINAL: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled", "blocked"]);
const ACTIVE: ReadonlySet<TaskStatus> = new Set(["running", "gating", "merging"]);

export class TaskTransitionError extends Error {
  constructor(
    readonly taskId: string,
    readonly from: TaskStatus,
    readonly to: TaskStatus,
  ) {
    super(`Illegal task transition for ${taskId}: ${from} -> ${to}`);
    this.name = "TaskTransitionError";
  }
}

export function canTransition(from: TaskStatus, to: TaskStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(taskId: string, from: TaskStatus, to: TaskStatus): void {
  if (!canTransition(from, to)) throw new TaskTransitionError(taskId, from, to);
}

/** Terminal for scheduling purposes: nothing more happens without a planner decision. */
export function isSettled(status: TaskStatus): boolean {
  return TERMINAL.has(status);
}

export function isActive(status: TaskStatus): boolean {
  return ACTIVE.has(status);
}
