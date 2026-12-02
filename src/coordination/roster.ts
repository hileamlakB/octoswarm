/**
 * Who is running: the roster an agent reads before it sends mail.
 *
 * Built from RunState, the folded event log the mail directory (below) reads, so after a resume or a
 * replay it shows what addressing resolves: one row per task (its latest worker attempt), plus
 * tasks starting, gating, merging or queued. Rows are capped and the rest counted, to keep the
 * result cheap in an agent's context.
 */
import type { AgentNode, RunState, TaskNode } from "../state/run-state.js";
import { activeLeases } from "../state/run-state.js";
import type { DirectoryEntry } from "./recipients.js";
import { globsOverlap, normalizePathGlob } from "./targets.js";

export const ROSTER_DEFAULT_LIMIT = 20;
export const ROSTER_MAX_LIMIT = 100;
export const ROSTER_MAX_RECENT_MINUTES = 24 * 60;
const MAX_PATHS = 4;
const MAX_LAST_CHARS = 90;

export type RosterMark = "you" | "parent" | "child";

export interface RosterEntry {
  taskId: string;
  title: string;
  /** The task's latest worker attempt; absent while its first attempt is queued. */
  agentId?: string;
  /** `managed` when another agent spawned it. */
  role: "worker" | "managed";
  /** backend:model */
  runner: string;
  /** running, waiting on children, starting, gating, merging, queued; for recent rows how it ended. */
  status: string;
  /** The agent that spawned it: the current attempt of the spawning task. */
  parentId?: string;
  /** Owned paths from the task spec. */
  paths: string[];
  /** Path claims held now that the owned paths do not already name. */
  claims: string[];
  /** Seconds since this attempt started; for gating and merging, since its turn ended. */
  forSeconds?: number;
  /** Seconds since it finished (recent rows). */
  finishedSecondsAgo?: number;
  /** Seconds until a queued retry may start. */
  startsInSeconds?: number;
  /** Live progress (agent_progress) or its latest tool call; for recent rows, its summary. */
  last?: string;
  /** Managed agents it spawned that have not settled. */
  openChildren?: number;
  mark?: RosterMark;
}

export interface RosterView {
  entries: RosterEntry[];
  /** Rows that matched, before the cap. */
  total: number;
  omitted: number;
  limit: number;
  /** Matching rows by status, before the cap. */
  counts: Record<string, number>;
  planner: { status: "planning" | "idle"; agentId?: string };
  query?: string;
  recentMinutes?: number;
}

export interface RosterOptions {
  /** Words that each must match a task id, title, agent id, role, backend:model, status or mark, or overlap an owned or claimed path. */
  query?: string;
  /** Also list tasks whose latest attempt finished within this many minutes. */
  includeRecent?: number;
  limit?: number;
  now?: number;
  /** Whether the task's agent ended its turn and only waits for its managed agents. */
  waiting?: (taskId: string) => boolean;
}

const ACTIVE_RANK: Record<string, number> = { running: 0, "waiting on children": 0, starting: 1, gating: 1, merging: 1, queued: 2 };
const MARK_RANK: Record<RosterMark, number> = { you: 0, parent: 1, child: 2 };
const SETTLED = new Set<TaskNode["status"]>(["done", "failed", "cancelled", "blocked"]);

/** Worker attempts with their tasks, oldest first: who a send can address by task id or title. */
export function mailDirectory(state: RunState): Omit<DirectoryEntry, "live">[] {
  const entries: Omit<DirectoryEntry, "live">[] = [];
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (agent?.role !== "worker") continue;
    const task = agent.taskId ? state.tasks[agent.taskId] : undefined;
    entries.push({ agentId: id, taskId: agent.taskId, title: task?.spec.title ?? agent.title, parentId: agent.managed ? agent.parentId : undefined });
  }
  return entries;
}

/** The roster as `callerId` sees it, with itself, its parent and its children marked. */
export function buildRoster(state: RunState, callerId: string, options: RosterOptions = {}): RosterView {
  const now = options.now ?? Date.now();
  const recentMinutes = options.includeRecent && options.includeRecent > 0 ? Math.min(options.includeRecent, ROSTER_MAX_RECENT_MINUTES) : undefined;
  const limit = Math.max(1, Math.min(options.limit ?? ROSTER_DEFAULT_LIMIT, ROSTER_MAX_LIMIT));
  const caller = state.agents[callerId];
  const callerTask = caller?.role === "worker" ? caller.taskId : undefined;
  const parentTask = callerTask ? state.tasks[callerTask]?.spec.parent?.taskId : undefined;
  const claims = claimsByAgent(state, now);
  const words = (options.query ?? "").toLowerCase().split(/\s+/).filter(Boolean);

  const rows: { entry: RosterEntry; rank: number; order: number }[] = [];
  state.taskOrder.forEach((taskId, order) => {
    const task = state.tasks[taskId];
    if (!task) return;
    const agent = latestWorker(state, task);
    const status = rosterStatus(task, agent, options.waiting, recentMinutes, now);
    if (!status) return;
    const mark: RosterMark | undefined = taskId === callerTask ? "you" : taskId === parentTask ? "parent" : callerTask && task.spec.parent?.taskId === callerTask ? "child" : undefined;
    const entry = describe(state, task, agent, status, claims, now);
    if (mark) entry.mark = mark;
    if (!matches(entry, words)) return;
    rows.push({ entry, rank: mark ? MARK_RANK[mark] : 3 + (ACTIVE_RANK[status] ?? 3), order });
  });
  rows.sort((a, b) => a.rank - b.rank || a.order - b.order);

  const counts: Record<string, number> = {};
  for (const { entry } of rows) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  const planner = [...state.agentOrder].reverse().map((id) => state.agents[id]).find((agent) => agent?.role === "planner" && agent.status === "running");
  return {
    entries: rows.slice(0, limit).map((row) => row.entry),
    total: rows.length,
    omitted: Math.max(0, rows.length - limit),
    limit,
    counts,
    planner: planner ? { status: "planning", agentId: planner.id } : { status: "idle" },
    ...(words.length > 0 ? { query: options.query!.trim() } : {}),
    ...(recentMinutes ? { recentMinutes } : {}),
  };
}

/** One header line, then one line per row: compact enough to call before every send. */
export function formatRoster(view: RosterView): string {
  const active = Object.keys(ACTIVE_RANK)
    .filter((status) => view.counts[status])
    .map((status) => `${view.counts[status]} ${status}`);
  const recent = Object.entries(view.counts)
    .filter(([status]) => !(status in ACTIVE_RANK))
    .reduce((sum, [, count]) => sum + count, 0);
  const scope = [view.query ? `matching "${view.query}"` : "", view.recentMinutes ? `plus ${recent} finished in the last ${view.recentMinutes}m` : ""].filter(Boolean).join(", ");
  const summary = active.length > 0 ? active.join(", ") : "nothing active";
  const planner = view.planner.status === "planning" ? `planning now (${view.planner.agentId})` : "idle";
  const lines = [
    `Roster${scope ? ` (${scope})` : ""}: ${summary}. Planner: ${planner}, reached as "orchestrator".`,
    `Send by task id (the first field); it reaches whoever works on that task now.`,
  ];
  for (const entry of view.entries) lines.push(formatEntry(entry));
  if (view.total === 0) lines.push(view.query ? "No task matches; try a shorter query." : "No other agent is running.");
  if (view.omitted > 0) lines.push(`... ${view.omitted} more not shown (limit ${view.limit}); narrow with query (task, title, path, role or model).`);
  return lines.join("\n");
}

function formatEntry(entry: RosterEntry): string {
  const parts = [`${entry.mark ? `[${entry.mark}] ` : ""}${entry.taskId} "${entry.title}"`];
  parts.push(entry.agentId ? `agent ${entry.agentId}` : "no agent yet");
  parts.push(`${entry.role} ${entry.runner}`);
  let status = entry.status;
  if (entry.forSeconds !== undefined) status += ` ${duration(entry.forSeconds)}`;
  if (entry.startsInSeconds !== undefined) status += `, starts in ${duration(entry.startsInSeconds)}`;
  if (entry.finishedSecondsAgo !== undefined) status += ` ${duration(entry.finishedSecondsAgo)} ago`;
  if (entry.openChildren) status += `, ${entry.openChildren} open child${entry.openChildren === 1 ? "" : "ren"}`;
  parts.push(status);
  if (entry.parentId) parts.push(`parent ${entry.parentId}`);
  if (entry.paths.length > 0) parts.push(`owns ${listPaths(entry.paths)}`);
  if (entry.claims.length > 0) parts.push(`claims ${listPaths(entry.claims)}`);
  if (entry.last) parts.push(`last: ${entry.last}`);
  return `- ${parts.join(" | ")}`;
}

function rosterStatus(task: TaskNode, agent: AgentNode | undefined, waiting: RosterOptions["waiting"], recentMinutes: number | undefined, now: number): string | undefined {
  if (agent?.status === "running") return waiting?.(task.spec.id) || inCoordinationWait(agent) ? "waiting on children" : "running";
  if (task.status === "running") return "starting";
  if (task.status === "gating" || task.status === "merging" || task.status === "queued") return task.status;
  if (!recentMinutes || !agent?.finishedAt) return undefined;
  if (now - Date.parse(agent.finishedAt) > recentMinutes * 60_000) return undefined;
  return SETTLED.has(task.status) ? task.status : agent.status;
}

function describe(state: RunState, task: TaskNode, agent: AgentNode | undefined, status: string, claims: Map<string, string[]>, now: number): RosterEntry {
  const { spec } = task;
  const parent = spec.parent ? (latestWorker(state, state.tasks[spec.parent.taskId])?.id ?? spec.parent.agentId) : undefined;
  const paths = spec.ownedPaths ?? [];
  const held = agent ? (claims.get(agent.id) ?? []).filter((claim) => !paths.includes(claim)) : [];
  const entry: RosterEntry = {
    taskId: spec.id,
    title: spec.title,
    role: spec.parent ? "managed" : "worker",
    runner: agent ? `${agent.backend}:${agent.model}` : runnerOf(task),
    status,
    paths,
    claims: held,
  };
  if (agent) entry.agentId = agent.id;
  if (parent) entry.parentId = parent;
  const seconds = (from: string | undefined): number | undefined => (from ? Math.max(0, Math.round((now - Date.parse(from)) / 1000)) : undefined);
  if (status === "running" || status === "waiting on children") {
    entry.forSeconds = seconds(agent?.spawnedAt);
    entry.last = agent ? lastLine(agent, now) : undefined;
  } else if (status === "gating" || status === "merging") {
    entry.forSeconds = seconds(agent?.finishedAt);
  } else if (status === "queued") {
    if (task.notBefore && Date.parse(task.notBefore) > now) entry.startsInSeconds = Math.round((Date.parse(task.notBefore) - now) / 1000);
  } else if (status !== "starting") {
    entry.finishedSecondsAgo = seconds(agent?.finishedAt);
    const summary = agent?.summary?.split("\n").find((line) => line.trim());
    if (summary) entry.last = clip(summary.trim());
  }
  if (!entry.last) delete entry.last;
  const open = state.taskOrder.filter((id) => {
    const child = state.tasks[id];
    return child?.spec.parent?.taskId === spec.id && !SETTLED.has(child.status);
  }).length;
  if (open > 0) entry.openChildren = open;
  return entry;
}

/** What the agent is doing now: the response streaming in, else its latest tool call. */
function lastLine(agent: AgentNode, now: number): string | undefined {
  const progress = agent.progress;
  if (progress) {
    const what = progress.phase === "tool" ? `writing ${shortTool(progress.tool ?? "a tool")} input` : progress.phase;
    return `${what} for ${duration(Math.max(0, Math.round((now - Date.parse(progress.since)) / 1000)))}`;
  }
  if (!agent.activity) return undefined;
  const ago = agent.lastOutputAt ? ` (${duration(Math.max(0, Math.round((now - Date.parse(agent.lastOutputAt)) / 1000)))} ago)` : "";
  return `${clip(shortTool(agent.activity.replace(/\s+/g, " ").trim()))}${ago}`;
}

function matches(entry: RosterEntry, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const text = [entry.taskId, entry.title, entry.agentId, entry.role, entry.runner, entry.status, entry.parentId, entry.mark, ...entry.paths, ...entry.claims].filter(Boolean).join("\n").toLowerCase();
  const owned = [...entry.paths, ...entry.claims];
  return words.every((word) => text.includes(word) || (owned.length > 0 && overlapsPath(word, owned)));
}

function overlapsPath(word: string, owned: readonly string[]): boolean {
  if (!/[/*.]/.test(word)) return false;
  try {
    const glob = normalizePathGlob(word);
    return owned.some((path) => {
      try {
        return globsOverlap(normalizePathGlob(path.toLowerCase()), glob);
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

/** Active path claims by holder, unexpired at `now`. */
function claimsByAgent(state: RunState, now: number): Map<string, string[]> {
  const byAgent = new Map<string, string[]>();
  if (!state.coordination) return byAgent;
  for (const lease of activeLeases(state.coordination)) {
    if (lease.kind !== "path" || Date.parse(lease.expiresAt) <= now) continue;
    const list = byAgent.get(lease.agentId) ?? [];
    if (!list.includes(lease.target)) list.push(lease.target);
    byAgent.set(lease.agentId, list);
  }
  return byAgent;
}

function latestWorker(state: RunState, task: TaskNode | undefined): AgentNode | undefined {
  const ids = task?.agentIds ?? [];
  for (let index = ids.length - 1; index >= 0; index--) {
    const agent = state.agents[ids[index]!];
    if (agent?.role === "worker") return agent;
  }
  return undefined;
}

function runnerOf(task: TaskNode): string {
  const runner = task.runner ?? (task.spec.backend && task.spec.model ? { backend: task.spec.backend, model: task.spec.model } : undefined);
  return runner ? `${runner.backend}:${runner.model}` : task.spec.profile;
}

/** A coordination `wait` call is open: it blocks on the managed agents it spawned. Open calls are recorded as "name input". */
function inCoordinationWait(agent: AgentNode): boolean {
  return Object.values(agent.openTools ?? {}).some((call) => /coordination.*[^a-z]wait$/i.test(call.name.split(" ")[0] ?? ""));
}

function shortTool(name: string): string {
  return name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, "");
}

function listPaths(paths: readonly string[]): string {
  const shown = paths.slice(0, MAX_PATHS).join(", ");
  return paths.length > MAX_PATHS ? `${shown} +${paths.length - MAX_PATHS} more` : shown;
}

function clip(text: string): string {
  return text.length > MAX_LAST_CHARS ? `${text.slice(0, MAX_LAST_CHARS - 1)}…` : text;
}

/** 45s, 12m, 2h05m. */
export function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}
