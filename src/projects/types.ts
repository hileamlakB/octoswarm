/**
 * What the multi-project tracker serves. Shared with the UI, so this file imports nothing from Node.
 */
import type { RunStatus } from "../events/types.js";

export type ProjectKind = "octoswarm" | "loop";

/** Where the server found a project; one project can come from several sources. */
export type ProjectSource = "registry" | "root" | "path";

/**
 * One status per project row. `needs-you`: a running run has blocked tasks or decisions waiting.
 * `blocked`: a stopped run left blockers behind. `idle`: nothing has run, or a loop went quiet.
 */
export type ProjectStatus = "running" | "needs-you" | "blocked" | "done" | "failed" | "stopped" | "idle";

export interface BackendCount {
  backend: string;
  running: number;
  total: number;
  models: string[];
}

export interface ResourceStats {
  cpuPct: number;
  memBytes: number;
}

/** One agent of a run, for the sidebar tree and the log view. */
export interface AgentBrief {
  id: string;
  parentId?: string;
  role: string;
  backend: string;
  model: string;
  title: string;
  status: string;
  taskId?: string;
  pid?: number;
  activity?: string;
  spawnedAt: string;
  finishedAt?: string;
  costUsd: number;
  stats?: ResourceStats;
}

/** A running Docker container that bind-mounts the project folder (e.g. a loop's agent box). */
export interface ContainerSummary {
  id: string;
  name: string;
  state: string;
  startedAt?: string;
  stats?: ResourceStats;
}

export interface CheckItem {
  id: string;
  pass: number;
  total: number;
}

/** A named set of pass/total results, e.g. one test runner across milestones. */
export interface CheckGroup {
  name: string;
  items: CheckItem[];
  pass: number;
  total: number;
}

export interface Checks {
  /** Where the results came from, e.g. `.octoswarm/checks.json` or `.loop/progress.jsonl`. */
  source: string;
  updatedAt?: string;
  groups: CheckGroup[];
}

export interface ProjectRunSummary {
  runId: string;
  goal: string;
  /** Short display title (see `runTitle`). */
  title: string;
  /** One line on what the run is about; may be empty. */
  summary: string;
  runStatus: RunStatus;
  status: ProjectStatus;
  finishReason?: string;
  startedAt: string;
  endedAt?: string;
  lastActivity?: string;
  /** Wall time when the summary was made, excluding downtime between sessions. */
  wallMs: number;
  tasks: { done: number; total: number };
  agents: { running: number; total: number; backends: BackendCount[] };
  agentList: AgentBrief[];
  merges: number;
  costUsd: number;
  costEstimated: boolean;
  /** The cost was re-derived from a log that counted resumed sessions and live estimates twice. */
  costCorrected?: boolean;
  needsYou: number;
  /** Notes or open decisions exist, so the Needs-you section has something to show. */
  needsAvailable: boolean;
  /** Agents never ask the user; the Needs-you section shows the decisions made instead. */
  autonomy?: "full";
  /** Agents' messages to the human not marked read, when there are any. */
  inboxUnread?: number;
  /** Resource requests waiting for the human, when there are any. */
  requestsOpen?: number;
  live: boolean;
  simulated: boolean;
  statusInferred: boolean;
}

export interface LoopSession {
  session: number;
  start?: string;
  end?: string;
  durationS?: number;
  exitCode?: number;
  costUsd?: number;
  newCommits?: number;
  commit?: string;
  declaredDone?: boolean;
  checks: CheckGroup[];
}

export interface LoopSummary {
  sessions: number;
  /** A session the driver started and has not finished. */
  current?: { session: number; startedAt: string };
  backend?: string;
  model?: string;
  lastCommit?: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  path: string;
  kind: ProjectKind;
  sources: ProjectSource[];
  status: ProjectStatus;
  /** Short reason: why a loop stopped, how a run finished. */
  detail?: string;
  /** The latest run's goal; absent for loops. */
  title?: string;
  /** The latest run's display title and one-line summary. */
  runTitle?: string;
  runSummary?: string;
  runId?: string;
  startedAt?: string;
  endedAt?: string;
  wallMs?: number;
  tasks?: { done: number; total: number };
  agents: { running: number; total: number; backends: BackendCount[] };
  merges?: number;
  /** The latest run's cost (a loop: all sessions). */
  costUsd: number;
  costEstimated: boolean;
  costCorrected?: boolean;
  /** Every run in the project. */
  totalCostUsd: number;
  lastActivity?: string;
  needsYou: number;
  runCount: number;
  checks?: Checks;
  runs: ProjectRunSummary[];
  loop?: LoopSummary;
  containers: ContainerSummary[];
  error?: string;
}

export interface HostInfo {
  id: string;
  name: string;
}

export interface Overview {
  generatedAt: string;
  host: HostInfo;
  projects: ProjectSummary[];
}

export interface Commit {
  sha: string;
  date: string;
  author: string;
  subject: string;
}

export interface LoopDetail {
  sessions: LoopSession[];
  commits: Commit[];
  logTail: string[];
  stopped?: string;
}

export interface ProjectDetail {
  project: ProjectSummary;
  loop?: LoopDetail;
}

/** The group with the lowest pass rate: the one number a summary row shows. */
export function weakestGroup(groups: readonly CheckGroup[]): CheckGroup | undefined {
  const rate = (group: CheckGroup): number => (group.total === 0 ? 0 : group.pass / group.total);
  return [...groups].sort((a, b) => rate(a) - rate(b) || b.total - a.total)[0];
}

const ACTIVE: ReadonlySet<ProjectStatus> = new Set(["running", "needs-you"]);

export function isActiveStatus(status: ProjectStatus): boolean {
  return ACTIVE.has(status);
}

/** Running work first, then the most recent activity. */
export function compareProjects(a: Pick<ProjectSummary, "status" | "lastActivity" | "name">, b: Pick<ProjectSummary, "status" | "lastActivity" | "name">): number {
  const active = Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status));
  if (active !== 0) return active;
  const activity = (b.lastActivity ?? "").localeCompare(a.lastActivity ?? "");
  return activity !== 0 ? activity : a.name.localeCompare(b.name);
}
