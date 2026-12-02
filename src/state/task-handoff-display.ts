/**
 * Short handoff sync/check summaries for CLI status and the dashboard. Shared with the UI bundle.
 */
import type { HandoffSyncOutcome } from "../events/types.js";
import type { TaskHandoff, TaskNode } from "./run-state.js";

const SYNC_PROBLEM: ReadonlySet<HandoffSyncOutcome> = new Set(["conflict", "unresolved", "error"]);

function gateLabel(gate: string, name?: string): string {
  return name ?? gate.replace(/^command: /, "");
}

function syncNote(sync: NonNullable<TaskHandoff["sync"]>): string | undefined {
  if (!SYNC_PROBLEM.has(sync.outcome)) return undefined;
  const files = sync.files?.length;
  const suffix = files ? ` (${files} file${files === 1 ? "" : "s"})` : "";
  return `sync ${sync.outcome}${suffix}${sync.round > 0 ? ` (round ${sync.round})` : ""}`;
}

function checkNote(check: NonNullable<TaskHandoff["check"]>): string | undefined {
  if (check.passed) return undefined;
  const label = gateLabel(check.gate, check.name);
  return `check "${label}" failed${check.round > 0 ? ` (round ${check.round})` : ""}`;
}

/** One line for `octoswarm status`, when a task is still in flight and handoff sync/check needs attention. */
export function taskHandoffStatusNote(task: Pick<TaskNode, "status" | "handoff">): string | undefined {
  if (task.status !== "running" && task.status !== "gating") return undefined;
  const handoff = task.handoff;
  if (!handoff) return undefined;
  const parts = [handoff.sync && syncNote(handoff.sync), handoff.check && checkNote(handoff.check)].filter(Boolean);
  return parts.length > 0 ? `handoff: ${parts.join("; ")}` : undefined;
}

function syncSummary(sync: NonNullable<TaskHandoff["sync"]>): string {
  const mode = sync.outcome === "up_to_date" ? "already up to date" : sync.outcome;
  const files =
    sync.files && sync.files.length > 0
      ? `: ${sync.files.slice(0, 8).join(", ")}${sync.files.length > 8 ? `, +${sync.files.length - 8} more` : ""}`
      : "";
  const round = sync.round > 0 ? ` (round ${sync.round})` : "";
  return `Sync with ${sync.base}: ${mode}${files}${round}`;
}

function checkSummary(check: NonNullable<TaskHandoff["check"]>): string {
  const label = gateLabel(check.gate, check.name);
  const round = check.round > 0 ? ` (round ${check.round})` : "";
  return `Check ${label}: ${check.passed ? "passed" : "failed"}${round}`;
}

/** Task panel / details: latest pre-merge handoff sync and check, if any. */
export function formatTaskHandoffSummary(handoff: TaskHandoff): string[] {
  const lines: string[] = [];
  if (handoff.sync) lines.push(syncSummary(handoff.sync));
  if (handoff.check) lines.push(checkSummary(handoff.check));
  return lines;
}
