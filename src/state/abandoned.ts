/**
 * Which worker attempts are abandoned: settled work nothing will come back for. The dashboard hides
 * them and `prune` removes their worktrees. Dependency-free, so the browser can import it.
 *
 * Worktrees and branches belong to a task, shared by all its attempts, and each attempt continues
 * the one before it (sessions, unread mail, parked leases). So abandonment is decided per task: an
 * attempt is abandoned only when every attempt of its task is, which makes a continued attempt
 * never abandoned. When in doubt, it is kept.
 */
import type { AgentNode, RunState, TaskNode } from "./run-state.js";

/** Why an attempt is kept. */
export type KeepReason =
  /** Its task is pending, queued (a retry or resume will continue it), running, gating, merging or blocked. */
  | "active"
  | "done"
  /** A later attempt of its task continues it and is kept. */
  | "continued"
  /** Its branch merged, or was already contained where it would have merged. */
  | "merged"
  /** Its merge conflicted; the planner is asked to merge the intact branch in a follow-up. */
  | "conflict"
  /** A managed child's work merged into its branch. */
  | "merged-children"
  /** A managed child task is still unsettled or kept. */
  | "children"
  /** It or one of its subagents holds an unexpired claim. */
  | "claims"
  /** It or one of its subagents is still running. */
  | "running";

export interface TaskVerdict {
  taskId: string;
  abandoned: boolean;
  reason?: KeepReason;
  /** Worker attempts, oldest first. */
  agentIds: string[];
  branch: string;
  worktree?: string;
  /** When the task settled (failed or cancelled). */
  settledAt?: string;
}

export interface AttemptVerdict {
  abandoned: boolean;
  reason?: KeepReason;
}

export interface Classification {
  tasks: Map<string, TaskVerdict>;
  /** Worker attempts only. */
  attempts: Map<string, AttemptVerdict>;
  /** Abandoned attempts and everything they spawned: what the dashboard hides. */
  hidden: Set<string>;
  /**
   * Earlier attempts of a kept task (interrupted, superseded or failed, then continued or retried),
   * mapped to its latest attempt: the dashboard draws the task once and folds these into it.
   */
  folded: Map<string, string>;
}

export interface ClassifyOptions {
  /** Claims expiring at or before this time no longer count. Default: the last event's time, so replays are stable. */
  nowMs?: number;
}

const SETTLED = new Set(["failed", "cancelled"]);

export function taskBranchOf(state: RunState, task: TaskNode): string {
  for (const id of task.agentIds) {
    const branch = state.agents[id]?.branch;
    if (branch) return branch;
  }
  return state.integrationBranch.replace(/\/integration$/, `/${task.spec.id}`);
}

function workersOf(state: RunState, task: TaskNode): AgentNode[] {
  return task.agentIds.map((id) => state.agents[id]).filter((agent): agent is AgentNode => agent?.role === "worker");
}

function withDescendants(state: RunState, roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const stack = [...roots];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const child of state.agents[id]?.children ?? []) stack.push(child);
  }
  return [...seen];
}

export function classifyAttempts(state: RunState, options: ClassifyOptions = {}): Classification {
  const nowMs = options.nowMs ?? (Date.parse(state.lastTs) || 0);
  const childrenOf = new Map<string, TaskNode[]>();
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    const parent = task?.spec.parent?.taskId;
    if (!task || !parent) continue;
    const list = childrenOf.get(parent);
    if (list) list.push(task);
    else childrenOf.set(parent, [task]);
  }
  const mergesOf = new Map<string, RunState["merges"]>();
  const mergedInto = new Set<string>();
  for (const merge of state.merges) {
    const list = mergesOf.get(merge.taskId);
    if (list) list.push(merge);
    else mergesOf.set(merge.taskId, [merge]);
    if (merge.into && (merge.status === "merged" || merge.status === "skipped")) mergedInto.add(merge.into);
  }
  const claimants = new Set<string>();
  for (const id of state.coordination.leaseOrder) {
    const lease = state.coordination.leases[id];
    if (lease?.status === "active" && !(Date.parse(lease.expiresAt) <= nowMs)) claimants.add(lease.agentId);
  }

  const tasks = new Map<string, TaskVerdict>();
  const visiting = new Set<string>();
  const verdict = (task: TaskNode): TaskVerdict => {
    const known = tasks.get(task.spec.id);
    if (known) return known;
    const workers = workersOf(state, task);
    const result: TaskVerdict = {
      taskId: task.spec.id,
      abandoned: false,
      agentIds: workers.map((agent) => agent.id),
      branch: taskBranchOf(state, task),
      worktree: workers.find((agent) => agent.worktree)?.worktree,
      settledAt: SETTLED.has(task.status) ? task.finishedAt : undefined,
    };
    // A cycle in parent links is malformed; keep everything on it.
    if (visiting.has(task.spec.id)) return { ...result, reason: "children" };
    visiting.add(task.spec.id);
    result.reason = keepReason(task, result);
    visiting.delete(task.spec.id);
    result.abandoned = result.reason === undefined;
    tasks.set(task.spec.id, result);
    return result;
  };

  const keepReason = (task: TaskNode, result: TaskVerdict): KeepReason | undefined => {
    if (task.status === "done") return "done";
    if (!SETTLED.has(task.status)) return "active";
    if (task.mergeSha) return "merged";
    const merges = mergesOf.get(task.spec.id) ?? [];
    if (merges.some((merge) => merge.status === "merged" || merge.status === "skipped")) return "merged";
    if (merges.some((merge) => merge.status === "conflict" && !merge.into)) return "conflict";
    if (mergedInto.has(result.branch)) return "merged-children";
    for (const child of childrenOf.get(task.spec.id) ?? []) {
      if (child.status === "done") return "merged-children";
      const childVerdict = verdict(child);
      if (!SETTLED.has(child.status) || (!childVerdict.abandoned && child.agentIds.length > 0)) return "children";
    }
    const everyone = withDescendants(state, result.agentIds);
    if (everyone.some((id) => state.agents[id]?.status === "running")) return "running";
    if (everyone.some((id) => claimants.has(id))) return "claims";
    return undefined;
  };

  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (task) verdict(task);
  }

  const attempts = new Map<string, AttemptVerdict>();
  const hidden = new Set<string>();
  const folded = new Map<string, string>();
  for (const task of tasks.values()) {
    const latest = task.agentIds.at(-1);
    // A done task is drawn as the attempt that finished it, even if a later one failed after.
    const shown = task.reason === "done" ? ([...task.agentIds].reverse().find((id) => state.agents[id]?.status === "done") ?? latest) : latest;
    for (const id of task.agentIds) {
      if (task.abandoned) attempts.set(id, { abandoned: true });
      else attempts.set(id, { abandoned: false, reason: id === latest ? task.reason : "continued" });
      // Attempts of a task share its worktree and never run together, so an earlier attempt still
      // marked running was cut off without a record (a runner crash) and is folded like the rest.
      if (!task.abandoned && shown && id !== shown) folded.set(id, shown);
    }
    if (task.abandoned) for (const id of withDescendants(state, task.agentIds)) hidden.add(id);
  }
  return { tasks, attempts, hidden, folded };
}

/** A task's worker attempts, oldest first, with whether the next one continued each one's session. */
/**
 * An earlier attempt still marked running was cut off without a record, since a task's attempts never
 * run together: show it as superseded, not as working.
 */
export function attemptStatus(state: RunState, agent: AgentNode): AgentNode["status"] | "superseded" {
  if (agent.status !== "running" || agent.role !== "worker" || !agent.taskId) return agent.status;
  const workers = state.tasks[agent.taskId]?.agentIds.filter((id) => state.agents[id]?.role === "worker") ?? [];
  return workers.indexOf(agent.id) < workers.length - 1 ? "superseded" : agent.status;
}

export function attemptsOf(state: RunState, agentId: string): { agent: AgentNode; number: number; sessionContinued?: boolean }[] {
  const taskId = state.agents[agentId]?.taskId;
  const task = taskId ? state.tasks[taskId] : undefined;
  if (!task) return [];
  const workers = workersOf(state, task);
  return workers.map((agent, index) => {
    const next = workers[index + 1];
    const session = agent.sessionId;
    return { agent, number: index + 1, sessionContinued: next ? session !== undefined && (next.resumedFrom === session || next.fork?.from === session) : undefined };
  });
}

/** Abandoned tasks that have attempts, in plan order. */
export function abandonedTasks(classification: Classification): TaskVerdict[] {
  return [...classification.tasks.values()].filter((task) => task.abandoned && task.agentIds.length > 0);
}

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
}
