import type { AgentStatus } from "../../../src/events/types.js";
import type { AgentNode, MergeRecord, RunState } from "../../../src/state/run-state.js";
import { backendIdentity } from "./backends.js";

export type GroupBy = "none" | "task" | "landed" | "area" | "status" | "role" | "model";

export const GROUP_OPTIONS: { id: GroupBy; label: string }[] = [
  { id: "none", label: "No grouping" },
  { id: "task", label: "Task" },
  { id: "landed", label: "Landed together" },
  { id: "area", label: "Area" },
  { id: "status", label: "Status" },
  { id: "role", label: "Role" },
  { id: "model", label: "Model" },
];

export function isGroupBy(value: string | null | undefined): value is GroupBy {
  return GROUP_OPTIONS.some((option) => option.id === value);
}

/** Past this many agents the graph opens grouped by task. */
export const AUTO_GROUP_AGENTS = 100;

export function defaultGroupBy(state: Pick<RunState, "agentOrder" | "agents">): GroupBy {
  let count = 0;
  for (const id of state.agentOrder) if (state.agents[id]?.role !== "orchestrator") count++;
  return count > AUTO_GROUP_AGENTS ? "task" : "none";
}

export type StatusBucket = "running" | "attention" | "done" | "stopped";

export function statusBucket(status: AgentStatus): StatusBucket {
  if (status === "running") return "running";
  if (status === "failed" || status === "blocked") return "attention";
  if (status === "done") return "done";
  return "stopped";
}

export interface AgentGroup {
  id: string;
  label: string;
  /** A quiet second line: the task id, a commit, a model. */
  detail?: string;
  agentIds: string[];
  counts: Record<StatusBucket, number>;
  costUsd: number;
  startedAt: string;
  /** Latest finish; undefined while any member runs. */
  endedAt?: string;
}

export interface GroupKey {
  id: string;
  label: string;
  detail?: string;
  /** Lower sorts first among groups with no running agents (status order, landing order). */
  rank?: number;
}

/** The task an agent works for: its own, else its nearest ancestor's. */
export function taskOf(state: RunState, agent: AgentNode): string | undefined {
  let current: AgentNode | undefined = agent;
  for (let depth = 0; current && depth < 50; depth++) {
    if (current.taskId) return current.taskId;
    current = current.parentId ? state.agents[current.parentId] : undefined;
  }
  return undefined;
}

/** A spawned task belongs to (and merges into) its caller's: the top-level task it serves. */
export function rootTask(state: RunState, taskId: string): string {
  let id = taskId;
  for (let depth = 0; depth < 50; depth++) {
    const parent = state.tasks[id]?.spec.parent?.taskId;
    if (!parent || !state.tasks[parent]) return id;
    id = parent;
  }
  return id;
}

const PLANNING: GroupKey = { id: "planning", label: "Planning" };
const OTHER: GroupKey = { id: "other", label: "Other" };

function taskKey(state: RunState, agent: AgentNode): GroupKey {
  if (agent.role === "planner") return PLANNING;
  const own = taskOf(state, agent);
  if (!own) return OTHER;
  const taskId = rootTask(state, own);
  const task = state.tasks[taskId];
  return { id: `task:${taskId}`, label: task?.spec.title || taskId, detail: taskId };
}

/** First token of the task id ("mission-06-gameplay" is "mission"), when ids share tokens; else the task's profile. */
export function areaKeys(state: RunState): (taskId: string) => GroupKey {
  const token = (id: string): string | undefined => {
    const match = /^([a-z][a-z0-9]*?)[-_./]/i.exec(id);
    return match?.[1]?.toLowerCase();
  };
  const sizes = new Map<string, number>();
  const tasks = state.taskOrder.filter((id) => state.tasks[id]);
  for (const id of tasks) {
    const area = token(rootTask(state, id));
    if (area) sizes.set(area, (sizes.get(area) ?? 0) + 1);
  }
  const shared = [...sizes.values()].filter((size) => size > 1).length;
  const byToken = shared >= 2;
  return (taskId) => {
    const root = rootTask(state, taskId);
    if (byToken) {
      const area = token(root);
      if (area && (sizes.get(area) ?? 0) > 1) return { id: `area:${area}`, label: area.charAt(0).toUpperCase() + area.slice(1) };
      return OTHER;
    }
    const profile = state.tasks[root]?.spec.profile;
    return profile ? { id: `area:${profile}`, label: profile.charAt(0).toUpperCase() + profile.slice(1) } : OTHER;
  };
}

/**
 * Where each task's work landed: the first checked or promoted integration commit holding its merge
 * (merges in between land together), else its merge batch or commit when the run has no checks.
 */
export function landedKeys(state: RunState): (taskId: string) => GroupKey {
  const merged = new Map<string, MergeRecord>();
  for (const record of state.merges) if (record.status === "merged" && !record.into) merged.set(record.taskId, record);
  const checks = [...(state.integrationGates.checks ?? [])].sort((a, b) => a.merges - b.merges);
  const NOT_MERGED: GroupKey = { id: "landed:none", label: "Not merged yet", rank: 0 };
  const latest = 1e12;
  return (taskId) => {
    const record = merged.get(rootTask(state, taskId));
    if (!record) return NOT_MERGED;
    if (checks.length > 0 && record.ordinal !== undefined) {
      const index = checks.findIndex((check) => check.merges >= record.ordinal!);
      if (index < 0) return { id: "landed:waiting", label: "Merged since last check", detail: `merges ${checks.at(-1)!.merges + 1}+`, rank: 1 };
      const check = checks[index]!;
      const from = (checks[index - 1]?.merges ?? 0) + 1;
      const result = check.promoted ? "promoted" : check.passed === true ? "passed" : check.passed === false ? "failed" : state.integrationGates.running && index === checks.length - 1 ? "checking" : "no result";
      const range = from === check.merges ? `merge ${from}` : `merges ${from}–${check.merges}`;
      return { id: `landed:${check.sha}`, label: `Integration ${check.sha.slice(0, 7)}`, detail: `${range} · ${result}`, rank: 2 + checks.length - index };
    }
    if (record.batch) return { id: `landed:batch:${record.batch}`, label: `Batch ${record.batch}`, rank: latest - record.seq };
    if (record.sha) return { id: `landed:${record.sha}`, label: `Merge ${record.sha.slice(0, 7)}`, detail: record.taskId, rank: latest - record.seq };
    return { id: "landed:merged", label: "Merged", rank: latest - record.seq };
  };
}

const STATUS_KEYS: Record<StatusBucket, GroupKey> = {
  running: { id: "status:running", label: "Running", rank: 0 },
  attention: { id: "status:attention", label: "Needs attention", rank: 1 },
  done: { id: "status:done", label: "Done", rank: 2 },
  stopped: { id: "status:stopped", label: "Cancelled or interrupted", rank: 3 },
};

function roleKey(state: RunState, agent: AgentNode): GroupKey {
  if (agent.role === "planner") return { id: "role:planner", label: "Planners", rank: 0 };
  if (agent.role === "subagent") return { id: "role:subagent", label: "Subagents", rank: 3 };
  const taskId = agent.taskId;
  if (taskId && state.tasks[taskId]?.spec.parent) return { id: "role:spawned", label: "Spawned agents", rank: 2 };
  return { id: "role:worker", label: "Workers", rank: 1 };
}

function modelKey(agent: AgentNode): GroupKey {
  const backend = backendIdentity(agent.backend).label;
  return { id: `model:${agent.backend}:${agent.model}`, label: agent.model || backend, detail: backend };
}

/**
 * The run's agents (not the orchestrator) in groups, running groups first, then by `rank`, then by
 * latest activity. `runningOnly` keeps only running agents and `include` filters the rest; groups left empty drop out.
 */
export function groupAgents(state: RunState, by: Exclude<GroupBy, "none">, options: { runningOnly?: boolean; include?: (agent: AgentNode) => boolean } = {}): AgentGroup[] {
  const area = by === "area" ? areaKeys(state) : undefined;
  const landed = by === "landed" ? landedKeys(state) : undefined;
  const keyOf = (agent: AgentNode): GroupKey => {
    switch (by) {
      case "task":
        return taskKey(state, agent);
      case "status":
        return STATUS_KEYS[statusBucket(agent.status)];
      case "role":
        return roleKey(state, agent);
      case "model":
        return modelKey(agent);
      case "area":
      case "landed": {
        if (agent.role === "planner") return PLANNING;
        const taskId = taskOf(state, agent);
        if (!taskId) return OTHER;
        return (area ?? landed)!(taskId);
      }
    }
  };
  const groups = new Map<string, AgentGroup & { rank: number; lastTs: string }>();
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role === "orchestrator") continue;
    if (options.runningOnly && agent.status !== "running") continue;
    if (options.include && !options.include(agent)) continue;
    const key = keyOf(agent);
    let group = groups.get(key.id);
    if (!group) {
      group = { id: key.id, label: key.label, detail: key.detail, agentIds: [], counts: { running: 0, attention: 0, done: 0, stopped: 0 }, costUsd: 0, startedAt: agent.spawnedAt, endedAt: agent.finishedAt, rank: key.rank ?? 0, lastTs: agent.spawnedAt };
      groups.set(key.id, group);
    }
    group.agentIds.push(id);
    group.counts[statusBucket(agent.status)]++;
    if (!agent.rolledUp) group.costUsd += agent.costUsd;
    if (agent.spawnedAt < group.startedAt) group.startedAt = agent.spawnedAt;
    const last = agent.finishedAt ?? agent.lastOutputAt ?? agent.spawnedAt;
    if (last > group.lastTs) group.lastTs = last;
    if (agent.finishedAt && (!group.endedAt || agent.finishedAt > group.endedAt)) group.endedAt = agent.finishedAt;
  }
  for (const group of groups.values()) if (group.counts.running > 0) group.endedAt = undefined;
  return [...groups.values()]
    .sort((a, b) => Number(b.counts.running > 0) - Number(a.counts.running > 0) || a.rank - b.rank || b.lastTs.localeCompare(a.lastTs) || a.label.localeCompare(b.label))
    .map(({ rank: _rank, lastTs: _lastTs, ...group }) => group);
}
