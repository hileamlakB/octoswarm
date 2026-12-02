import type { TaskStatus } from "../../../src/events/types.js";
import type { RunState } from "../../../src/state/run-state.js";
import { taskDisplayStatus, type DisplayStatus } from "./format.js";
import { areaKeys, landedKeys, rootTask, taskOf, type GroupKey } from "./grouping.js";

export type TaskGroupBy = "none" | "status" | "task" | "area" | "landed";

export const TASK_GROUP_OPTIONS: { id: TaskGroupBy; label: string }[] = [
  { id: "none", label: "None" },
  { id: "status", label: "Status" },
  { id: "task", label: "Task" },
  { id: "area", label: "Area" },
  { id: "landed", label: "Landed together" },
];

export function isTaskGroupBy(value: string | null | undefined): value is TaskGroupBy {
  return TASK_GROUP_OPTIONS.some((option) => option.id === value);
}

/** `queued`: ready, waiting for a slot; `pending`: dependencies not done, or blocked on an answer. */
export type TaskFilter = "running" | "queued" | "pending" | "failed" | "done" | "cancelled";
export const TASK_FILTERS: TaskFilter[] = ["running", "queued", "pending", "failed", "done", "cancelled"];
export const TASK_FILTER_LABELS: Record<TaskFilter, string> = { running: "Running", queued: "Queued", pending: "Pending/blocked", failed: "Failed", done: "Done", cancelled: "Cancelled" };

/** Runs with more tasks than this start with done and cancelled groups collapsed. */
const BIG_RUN = 40;

export type TaskSortKey = "status" | "title" | "area" | "attempts" | "agent" | "duration" | "cost" | "deps" | "merge" | "updated";
export interface TaskSort {
  key: TaskSortKey;
  desc: boolean;
}
export const DEFAULT_TASK_SORT: TaskSort = { key: "status", desc: false };

const SORT_KEYS: TaskSortKey[] = ["status", "title", "area", "attempts", "agent", "duration", "cost", "deps", "merge", "updated"];

/** "cost-desc" from the URL. */
export function parseTaskSort(value: string | null | undefined): TaskSort | undefined {
  const [key, order] = (value ?? "").split("-");
  if (!SORT_KEYS.includes(key as TaskSortKey)) return undefined;
  return { key: key as TaskSortKey, desc: order === "desc" };
}

export function taskSortParam(sort: TaskSort): string | undefined {
  return sort.key === DEFAULT_TASK_SORT.key && sort.desc === DEFAULT_TASK_SORT.desc ? undefined : `${sort.key}-${sort.desc ? "desc" : "asc"}`;
}

/** Running and blocked work first, finished work last. */
const STATUS_RANK: Record<TaskStatus, number> = { running: 0, gating: 0, merging: 0, blocked: 1, failed: 2, queued: 3, pending: 4, done: 5, cancelled: 6 };

/** Where its work is: not merged, in the merge queue, in an untested or checked integration commit, on the base branch. */
export interface MergeState {
  kind: "none" | "queue" | "untested" | "check" | "main";
  label: string;
  /** The check's result for `check`. */
  result?: "passed" | "failed" | "running" | "none";
  title?: string;
}
const MERGE_RANK: Record<MergeState["kind"], number> = { none: 0, queue: 1, untested: 2, check: 3, main: 4 };

export interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  display: DisplayStatus;
  area: GroupKey;
  attempts: number;
  /** The latest worker, and its model. */
  agentId?: string;
  model?: string;
  /** A word or two on where it is: "checking", "waits on 2", "merged 1a2b3c4". */
  state: string;
  /** Hover text for `state`: the failure reason, the dependencies it waits on. */
  stateTitle?: string;
  startedAt?: string;
  finishedAt?: string;
  costUsd: number;
  deps: number;
  /** Dependencies not done yet. */
  openDeps: string[];
  merge: MergeState;
  updatedAt: string;
}

export interface TaskRowGroup {
  id: string;
  label: string;
  detail?: string;
  rows: TaskRow[];
  counts: Record<"running" | "attention" | "done" | "stopped", number>;
  /** Open unless toggled: it holds running or blocked work. */
  openByDefault: boolean;
}

function filterOf(row: Pick<TaskRow, "status" | "openDeps">): TaskFilter {
  switch (row.status) {
    case "running":
    case "gating":
    case "merging":
      return "running";
    case "queued":
      return row.openDeps.length > 0 ? "pending" : "queued";
    case "pending":
    case "blocked":
      return "pending";
    default:
      return row.status;
  }
}

/** Each task's merge state, from its merge record and the integration checks around it. */
export function mergeStates(state: RunState): (taskId: string) => MergeState {
  const merged = new Map<string, { ordinal?: number; sha?: string }>();
  for (const record of state.merges) if (record.status === "merged" && !record.into) merged.set(record.taskId, record);
  const gates = state.integrationGates;
  const checks = [...(gates.checks ?? [])].sort((a, b) => a.merges - b.merges);
  const queueMode = gates.mode === "mergeInQueue";
  const green = gates.lastGreenSha !== undefined ? gates.lastGreenMerges : 0;
  const base = state.baseBranch ?? "base";
  return (taskId) => {
    const root = rootTask(state, taskId);
    const record = merged.get(root);
    if (!record) {
      const task = state.tasks[root];
      const queued = task && (task.status === "gating" || task.status === "merging" || task.conflictRetry?.open);
      return queued ? { kind: "queue", label: "in queue" } : { kind: "none", label: "" };
    }
    const sha = record.sha ? ` ${record.sha.slice(0, 7)}` : "";
    if (!queueMode || (record.ordinal !== undefined && record.ordinal <= green)) return { kind: "main", label: `on ${base}`, title: `merge #${record.ordinal ?? "?"}${sha}` };
    const check = record.ordinal === undefined ? undefined : checks.find((item) => item.merges >= record.ordinal!);
    if (!check) return { kind: "untested", label: "untested", title: `merge #${record.ordinal ?? "?"}${sha}, since the last check` };
    const result = check.passed === true ? "passed" : check.passed === false ? "failed" : gates.running && check === checks.at(-1) ? "running" : "none";
    return { kind: "check", label: `check ${check.sha.slice(0, 7)}`, result, title: `merge #${record.ordinal}${sha} \u00b7 check ${result === "none" ? "interrupted" : result}` };
  };
}

function stateOf(state: RunState, taskId: string, openDeps: string[], nowMs: number): { state: string; title?: string } {
  const task = state.tasks[taskId]!;
  switch (task.status) {
    case "running":
      return task.conflictRetry?.open ? { state: `conflict retry ${task.conflictRetry.count}`, title: task.conflictRetry.files.join("\n") } : { state: "working" };
    case "gating":
      return { state: "checking" };
    case "merging":
      return { state: "merging" };
    case "done":
      return { state: task.mergeSha ? `merged ${task.mergeSha.slice(0, 7)}` : "done" };
    case "blocked":
      return { state: "needs answer", title: task.reason };
    case "failed":
      return { state: task.needsAttention ? "needs a person" : "failed", title: task.reason };
    case "cancelled":
      return { state: "cancelled", title: task.reason };
    case "queued":
    case "pending":
      if (openDeps.length > 0) return { state: `waits on ${openDeps.length}`, title: openDeps.join("\n") };
      if (task.notBefore && Date.parse(task.notBefore) > nowMs) return { state: "retry soon", title: task.reason };
      return { state: task.status === "queued" ? "ready" : "waiting", title: task.reason };
  }
}

/** One row per task, in plan order. */
export function taskRows(state: RunState, nowMs: number): TaskRow[] {
  const costs = new Map<string, number>();
  const latest = new Map<string, string>();
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role === "orchestrator" || agent.role === "planner") continue;
    const taskId = taskOf(state, agent);
    if (!taskId) continue;
    if (!agent.rolledUp) costs.set(taskId, (costs.get(taskId) ?? 0) + agent.costUsd);
    const last = agent.finishedAt ?? agent.lastOutputAt ?? agent.spawnedAt;
    if (last > (latest.get(taskId) ?? "")) latest.set(taskId, last);
  }
  const area = areaKeys(state);
  const merge = mergeStates(state);
  const rows: TaskRow[] = [];
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (!task) continue;
    const openDeps = task.spec.dependsOn.filter((dep) => state.tasks[dep] && state.tasks[dep]!.status !== "done");
    const worker = [...task.agentIds].reverse().find((agentId) => state.agents[agentId]?.role === "worker");
    const where = stateOf(state, id, openDeps, nowMs);
    const updated = [task.finishedAt, task.startedAt, task.createdAt, latest.get(id)].filter((value): value is string => Boolean(value)).sort().at(-1) ?? task.createdAt;
    rows.push({
      id,
      title: task.spec.title || id,
      status: task.status,
      display: taskDisplayStatus(task.status),
      area: area(id),
      attempts: task.attempt,
      ...(worker ? { agentId: worker, ...(state.agents[worker]?.model ? { model: state.agents[worker]!.model } : {}) } : {}),
      state: where.state,
      ...(where.title ? { stateTitle: where.title } : {}),
      ...(task.startedAt ? { startedAt: task.startedAt } : {}),
      ...(task.finishedAt ? { finishedAt: task.finishedAt } : {}),
      costUsd: costs.get(id) ?? 0,
      deps: task.spec.dependsOn.length,
      openDeps,
      merge: merge(id),
      updatedAt: updated,
    });
  }
  return rows;
}

export function durationOf(row: Pick<TaskRow, "startedAt" | "finishedAt">, nowMs: number): number {
  if (!row.startedAt) return 0;
  return Math.max(0, (row.finishedAt ? Date.parse(row.finishedAt) : nowMs) - Date.parse(row.startedAt));
}

export function filterCounts(rows: readonly TaskRow[]): Record<TaskFilter, number> {
  const counts: Record<TaskFilter, number> = { running: 0, queued: 0, pending: 0, failed: 0, done: 0, cancelled: 0 };
  for (const row of rows) counts[filterOf(row)]++;
  return counts;
}

/** Rows matching every chip (any of them) and each word of `search` (id, title, area, agent or state). */
export function filterRows(rows: readonly TaskRow[], filters: ReadonlySet<TaskFilter>, search: string): TaskRow[] {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((row) => {
    if (filters.size > 0 && !filters.has(filterOf(row))) return false;
    if (words.length === 0) return true;
    const text = `${row.id} ${row.title} ${row.area.label} ${row.agentId ?? ""} ${row.model ?? ""} ${row.state} ${row.merge.label}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function sortRows(rows: readonly TaskRow[], sort: TaskSort, nowMs: number): TaskRow[] {
  const sign = sort.desc ? -1 : 1;
  const byStatus = (a: TaskRow, b: TaskRow): number => STATUS_RANK[a.status] - STATUS_RANK[b.status];
  const byUpdated = (a: TaskRow, b: TaskRow): number => b.updatedAt.localeCompare(a.updatedAt);
  const compare = (a: TaskRow, b: TaskRow): number => {
    switch (sort.key) {
      case "status":
        return byStatus(a, b);
      case "title":
        return a.title.localeCompare(b.title);
      case "area":
        return a.area.label.localeCompare(b.area.label);
      case "attempts":
        return a.attempts - b.attempts;
      case "agent":
        return (a.agentId ?? "").localeCompare(b.agentId ?? "");
      case "duration":
        return durationOf(a, nowMs) - durationOf(b, nowMs);
      case "cost":
        return a.costUsd - b.costUsd;
      case "deps":
        return a.openDeps.length - b.openDeps.length || a.deps - b.deps;
      case "merge":
        return MERGE_RANK[a.merge.kind] - MERGE_RANK[b.merge.kind] || a.merge.label.localeCompare(b.merge.label);
      case "updated":
        return -byUpdated(a, b);
    }
  };
  return [...rows].sort((a, b) => sign * compare(a, b) || byStatus(a, b) || byUpdated(a, b) || a.id.localeCompare(b.id));
}

const STATUS_GROUPS: { id: string; label: string; statuses: TaskStatus[] }[] = [
  { id: "status:running", label: "Running", statuses: ["running", "gating", "merging"] },
  { id: "status:blocked", label: "Blocked", statuses: ["blocked"] },
  { id: "status:failed", label: "Failed", statuses: ["failed"] },
  { id: "status:queued", label: "Queued", statuses: ["queued"] },
  { id: "status:pending", label: "Pending", statuses: ["pending"] },
  { id: "status:done", label: "Done", statuses: ["done"] },
  { id: "status:cancelled", label: "Cancelled", statuses: ["cancelled"] },
];

function bucket(status: TaskStatus): keyof TaskRowGroup["counts"] {
  if (status === "running" || status === "gating" || status === "merging") return "running";
  if (status === "blocked" || status === "failed") return "attention";
  if (status === "done") return "done";
  return "stopped";
}

/**
 * Sorted rows in groups, each keeping the rows' order. Status groups follow status order; task, area
 * and landed groups put those with running work first, then landing order, then label. In big runs,
 * groups holding only done or cancelled work start collapsed.
 */
export function groupRows(state: RunState, rows: readonly TaskRow[], by: Exclude<TaskGroupBy, "none">): TaskRowGroup[] {
  const groups = new Map<string, TaskRowGroup & { rank: number }>();
  const landed = by === "landed" ? landedKeys(state) : undefined;
  const big = rows.length > BIG_RUN;
  const keyOf = (row: TaskRow): GroupKey & { rank: number } => {
    if (by === "status") {
      const index = STATUS_GROUPS.findIndex((group) => group.statuses.includes(row.status));
      const group = STATUS_GROUPS[index]!;
      return { id: group.id, label: group.label, rank: index };
    }
    if (by === "task") {
      const root = rootTask(state, row.id);
      return { id: `task:${root}`, label: state.tasks[root]?.spec.title || root, detail: root, rank: 0 };
    }
    const key = by === "area" ? row.area : landed!(row.id);
    return { ...key, rank: key.rank ?? 0 };
  };
  for (const row of rows) {
    const key = keyOf(row);
    let group = groups.get(key.id);
    if (!group) {
      group = { id: key.id, label: key.label, ...(key.detail ? { detail: key.detail } : {}), rows: [], counts: { running: 0, attention: 0, done: 0, stopped: 0 }, openByDefault: false, rank: key.rank };
      groups.set(key.id, group);
    }
    group.rows.push(row);
    group.counts[bucket(row.status)]++;
    if (!big || (row.status !== "done" && row.status !== "cancelled")) group.openByDefault = true;
  }
  const list = [...groups.values()];
  if (by === "status") list.sort((a, b) => a.rank - b.rank);
  else if (by === "task") return list.map(({ rank: _rank, ...group }) => group);
  else list.sort((a, b) => Number(b.counts.running > 0) - Number(a.counts.running > 0) || a.rank - b.rank || a.label.localeCompare(b.label));
  return list.map(({ rank: _rank, ...group }) => group);
}
