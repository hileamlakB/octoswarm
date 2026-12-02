/**
 * Rules that keep a run from spawning more agents than the goal needs: the single-task fast
 * path and the agent cap.
 */
import type { RunStatus } from "../events/types.js";
import type { RunState } from "../state/run-state.js";

/** Agents spawned so far, not counting the orchestrator. Subagents count. */
export function agentsSpawned(state: RunState): number {
  return Object.values(state.agents).filter((agent) => agent.role !== "orchestrator").length;
}

/**
 * When the latest plan said merging its tasks completes the goal (`finishWhenDone`, always set
 * for --solo), the run ends once they are all merged, with no review planner. A solo run has no
 * planner to recover a failed task, so it stops instead.
 */
export function planOutcome(state: RunState, solo: boolean): { status: Exclude<RunStatus, "running">; reason: string } | undefined {
  const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined && task.status !== "cancelled");
  if (tasks.length === 0) return undefined;
  if (state.finishWhenDone && tasks.every((task) => task?.status === "done")) {
    return { status: "completed", reason: `the plan's ${tasks.length === 1 ? "task" : `${tasks.length} tasks`} merged; the planner marked that as completing the goal` };
  }
  const failed = tasks.find((task) => task?.status === "failed" || task?.status === "blocked");
  if (solo && failed) return { status: "stopped", reason: `solo task ${failed.status}${failed.reason ? `: ${failed.reason}` : ""}` };
  return undefined;
}
