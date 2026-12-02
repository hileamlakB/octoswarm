/**
 * Run event schema.
 *
 * Every run is an append-only JSONL log of these records. The log is the single source of
 * truth: the orchestrator folds it to resume, the UI folds it to render and replay, and the
 * OTel exporter maps it to GenAI spans (agent = `invoke_agent` span, tool call =
 * `execute_tool` span, usage = `gen_ai.usage.*` attributes). See docs/architecture.md.
 *
 * This module is shared with the browser bundle, so it must stay dependency-free.
 */

export type AgentRole = "orchestrator" | "planner" | "worker" | "subagent";

/** `cut_off`: a subagent stopped because its parent's process ended while it was still running. */
export type AgentStatus = "running" | "blocked" | "done" | "failed" | "cancelled" | "interrupted" | "cut_off";

export type TaskStatus =
  | "pending"
  | "queued"
  | "running"
  | "gating"
  | "merging"
  | "done"
  | "blocked"
  | "failed"
  | "cancelled";

export type RunStatus = "running" | "completed" | "stopped" | "failed";

/** `question` is a decision the user is asked to make; `note` is a caveat or FYI, never asked. */
/** `operator`: a human-only action the run worked around (credential, paid account, legal call); never blocks. */
export type MemoryKind = "goal" | "plan" | "decision" | "fact" | "question" | "note" | "handoff" | "progress" | "operator";

/** A choice an agent left for the user. If nobody answers, the recommended option is used. */
export interface DecisionAsk {
  question: string;
  /** Lettered options, "A" first. Empty for a question that takes a free-text answer. */
  options: { key: string; text: string }[];
  /** Key of the recommended option, the default when nobody answers. */
  recommended?: string;
  reason?: string;
  /** What happens if nobody answers, in the agent's words. */
  ifUnanswered?: string;
}

export interface TaskBudget {
  /** Advisory: shown to the worker, never enforced by the harness. */
  maxMinutes?: number;
  /** Advisory: shown to the worker, never enforced by the harness. */
  maxCostUsd?: number;
}

/** A frozen task spec produced by the planner. Specs never change once created. */
import type { BriefQuality, PlanShape } from "../plan/analysis.js";

/** Why one task waits for another: its code or API, a file both edit, data it produces, or only order. */
export type DependencyKind = "interface" | "file" | "data" | "order";
export const DEPENDENCY_KINDS: readonly DependencyKind[] = ["interface", "file", "data", "order"];

/** The planner's size estimate for a task, in rough units of work (see TASK_SIZE_UNITS). */
export type TaskSize = "xs" | "s" | "m" | "l" | "xl";
export const TASK_SIZE_UNITS: Record<TaskSize, number> = { xs: 0.5, s: 1, m: 2, l: 4, xl: 8 };

export interface DependencyReason {
  reason: string;
  kind?: DependencyKind;
}

export interface TaskSpec {
  id: string;
  title: string;
  objective: string;
  ownedPaths: string[];
  dependsOn: string[];
  /** The planner's reason for each dependency, by dependency id. */
  dependencyReasons?: Record<string, DependencyReason>;
  /** Interfaces, contracts or artifacts this task creates for others to build against. */
  provides?: string[];
  /** Interfaces, contracts or artifacts from other tasks this task builds against. */
  consumes?: string[];
  size?: TaskSize;
  /** Existing files the worker should read before starting. */
  readFirst?: string[];
  /** Exact commands that check this task's work, narrowed to its owned paths. */
  tests?: string[];
  definitionOfDone: string[];
  budget: TaskBudget;
  /** Named role profile from config (defaults to "worker"). Lets the planner pick a backend/model. */
  profile: string;
  /** Free-form planner guidance for the worker. */
  notes?: string;
  /** Planner's reason this work is its own task rather than part of another. */
  reason?: string;
  /** Why this task runs on its backend and model (planner's words, or "round-robin"). */
  profileReason?: string;
  /** Backend and model the planner chose for this task; absent means the named profile. */
  backend?: string;
  model?: string;
  /** Subagent policy the planner chose for this task. */
  subagents?: "off" | "allowed" | "encouraged";
  /** Plan revision that created this task. */
  revision: number;
  /**
   * Set for a managed agent's task: started by a running agent's `spawn` call. Its branch starts
   * from the caller's branch and merges back into it, not into the integration branch.
   */
  parent?: { taskId: string; agentId: string };
  /** A managed agent's first attempt starts from a copy of its caller's session (`spawn`'s `fork`). */
  fork?: boolean;
  /** The user's "add task" request (its steer id) this task was created for. */
  request?: string;
  /** Failing test ids this task makes pass; its merge goes ahead while the queue holds for fixes. */
  fixes?: string[];
}

/**
 * A task the user asked for mid-run. `planner`: the planner places it in the plan (dependencies,
 * owned paths, model). `direct`: the orchestrator creates it as written and starts it; the planner
 * is told on its next pass.
 */
export interface TaskRequest {
  title: string;
  description: string;
  /** Preferred worker model, "backend:model". */
  model?: string;
  priority?: "high";
  mode: "planner" | "direct";
}

/** Who started, resumed or stopped a run, and from where. Never contains secrets. */
export interface LaunchActor {
  via: "cli" | "dashboard";
  /** OS user of the process that launched it. */
  user?: string;
  host?: string;
  /** Dashboard only: the browser's address and user agent. */
  client?: string;
  userAgent?: string;
  /** Dashboard only: the launch record under `.octoswarm/launches/<id>/`. */
  launchId?: string;
  /** The command line, as started. */
  command?: string;
}

export interface TokenUsage {
  /** Every input token: uncached, cache reads and cache writes. */
  inputTokens: number;
  /** Includes reasoning/thinking tokens. */
  outputTokens: number;
  cachedInputTokens: number;
  /** Input tokens written to the prompt cache, billed above plain input. */
  cacheWriteInputTokens?: number;
  /** The part of `cacheWriteInputTokens` written to Anthropic's 1-hour cache. */
  cacheWrite1hInputTokens?: number;
}

export interface MemorySlice {
  source: string;
  kind: MemoryKind;
  chars: number;
  /** Set when the section was cut to fit the brief's memory budget: its full size. */
  fullChars?: number;
  /** List entries (decisions, facts, ...) left out. */
  omitted?: number;
}

export interface DiffStatFile {
  path: string;
  added: number;
  removed: number;
}

interface EventBase {
  /** Monotonic sequence number within the run, starting at 1. */
  seq: number;
  /** ISO-8601 timestamp. */
  ts: string;
}

export interface RunStartedEvent extends EventBase {
  type: "run_started";
  runId: string;
  goal: string;
  /** Set with `octoswarm run --title`. */
  title?: string;
  repo: string;
  baseSha: string;
  integrationBranch: string;
  /** Branch checked out when the run started; a completed run lands onto it. */
  baseBranch?: string;
  /** Absent: no limit (runs before this field became optional always logged one). */
  concurrency?: number;
  budget: { maxCostUsd?: number; maxTokens?: number; maxWallMinutes?: number };
  subagents?: "off" | "allowed" | "encouraged";
  limits?: { maxAgents?: number; maxDepth?: number };
  solo?: boolean;
  /** Configuration problems worth seeing up front, such as no command gate. */
  warnings?: string[];
  /** The worker models the user fixed with --workers or workerPool, first one the default. */
  workerPool?: PoolModel[];
  /** Who started the run and how. */
  launch?: LaunchActor;
  /** Set when agents never ask the user (`autonomy: "full"`); absent: they may. */
  autonomy?: "full";
  /** Set when finished branches merge into the queue and are tested on promotion (`merge.mode`); absent: gated. */
  mergeMode?: "mergeInQueue";
  /** When integration checks (promotions, in "mergeInQueue" mode) start; absent when none run or in older logs. */
  checkSchedule?: CheckSchedule;
}

/** `merge.promote` or `integrationGates` timing: after this many merges, minutes, or when the queue goes idle. */
export interface CheckSchedule {
  everyMerges?: number;
  everyMinutes?: number;
  onIdle?: boolean;
}

/** A worker model the user allowed, with their own words about when to use it. */
export interface PoolModel {
  backend: string;
  model: string;
  description?: string;
}

export interface RunResumedEvent extends EventBase {
  type: "run_resumed";
  interruptedAgents: string[];
  requeuedTasks: string[];
  /** Agent processes from the previous session that were still alive, and were stopped. */
  orphans?: { agentId: string; pid: number }[];
  /** Who resumed the run and how. */
  launch?: LaunchActor;
  /** The autonomy from this session on (a resume can turn full autonomy on or off). */
  autonomy?: "ask" | "full";
  /** The merge mode from this session on, when it differs from the session before. */
  mergeMode?: "mergeInQueue" | "gated";
  /** The check schedule from this session on; absent when none run or in older logs. */
  checkSchedule?: CheckSchedule;
}

/** An agent's OS process started. Recorded so a resumed run can stop orphans. */
export interface AgentProcessEvent extends EventBase {
  type: "agent_process";
  agentId: string;
  pid: number;
  command: string;
}

/**
 * What a forked session was copied from: a warm base session holding the shared brief, the
 * failed attempt it retries, or the agent that spawned it.
 */
export type ForkKind = "base" | "retry" | "parent";

/** The backend session an agent runs in, so a later attempt can continue it. */
export interface AgentSessionEvent extends EventBase {
  type: "agent_session";
  agentId: string;
  sessionId: string;
  /** Set when this agent continued an earlier attempt's session. */
  resumedFrom?: string;
  /** Set when the session is a fork of this one; its usage totals include the source's. */
  forkedFrom?: string;
  fork?: ForkKind;
  /** The agent whose session was forked, for `retry` and `parent`. */
  forkedFromAgent?: string;
}

/**
 * A warm base session is ready: a session holding the shared part of the worker brief, which
 * fresh workers on the same backend, model and settings fork from. Its cost is the run's.
 */
export interface ForkBaseReadyEvent extends EventBase {
  type: "fork_base_ready";
  key: string;
  backend: string;
  model: string;
  sessionId: string;
  /** Hash of the shared brief it holds; a worker forks it only while its own shared part matches. */
  sharedHash: string;
  usage: TokenUsage;
  costUsd?: number;
  estimated?: boolean;
  durationMs: number;
}

/** Priming a base failed; workers start fresh until the next attempt. */
export interface ForkBaseFailedEvent extends EventBase {
  type: "fork_base_failed";
  key: string;
  backend: string;
  model: string;
  error: string;
  usage?: TokenUsage;
  costUsd?: number;
}

/** The orchestrator is alive. Logged on a timer while the run is running. */
export interface HeartbeatEvent extends EventBase {
  type: "heartbeat";
  running: number;
  /** The running worker that has gone longest without output. */
  quietest?: { agentId: string; idleSeconds: number };
}

/** A running agent produced no output for too long and was stopped so its task can retry. */
export interface AgentHungEvent extends EventBase {
  type: "agent_hung";
  agentId: string;
  idleSeconds: number;
  /** The tool call still open when it was stopped (`recovery.toolHungMinutes`), if any. */
  openTool?: string;
}

/** An agent's process stayed alive after its final result; it was stopped and the result kept. */
export interface AgentLingeredEvent extends EventBase {
  type: "agent_lingered";
  agentId: string;
  graceSeconds: number;
}

/**
 * An attempt ended early (stopped by the watchdog, timed out, failed or over budget) but left
 * commits and a handoff, so it goes through the gates and merges instead of being retried.
 */
export interface AttemptSalvagedEvent extends EventBase {
  type: "attempt_salvaged";
  taskId: string;
  agentId: string;
  reason: string;
  commits: number;
  /** The planner accepted a failed or blocked task's branch as it was (`accept`). */
  accepted?: boolean;
}

/**
 * A failed attempt's retry moves up the configured `escalation` ladder: the task's next attempts
 * run on `to` instead of `from`.
 */
export interface TaskEscalatedEvent extends EventBase {
  type: "task_escalated";
  taskId: string;
  /** `backend:model` of the attempt that failed. */
  from: string;
  to: { backend: string; model: string; effort?: string; extraArgs?: string[] };
  /** The attempt that runs on `to`. */
  attempt: number;
  reason: string;
}

/**
 * A snapshot of a running worker's uncommitted files, kept on a ref outside every branch
 * (`refs/octoswarm/wip/<run>/<task>`), so work survives losing the worktree.
 */
export interface WipCheckpointEvent extends EventBase {
  type: "wip_checkpoint";
  taskId: string;
  agentId?: string;
  ref: string;
  sha: string;
  pushed?: boolean;
}

/**
 * An abandoned task's worktree was removed to free disk (see `prune`). Its branch is kept, so the
 * worktree can be recreated from it until a `branch_pruned` follows.
 */
export interface AttemptPrunedEvent extends EventBase {
  type: "attempt_pruned";
  taskId: string;
  /** The task's worker attempts: all abandoned, or (`merged`) its branch merged. */
  agentIds: string[];
  /** `merged`: removed after the task's branch merged (`prune.merged`). Unset: abandoned. */
  reason?: "merged";
  worktree: string;
  branch: string;
  branchSha?: string;
  /** Uncommitted files were snapshotted to the task's WIP ref first. */
  wipSha?: string;
  bytes: number;
  by: "orchestrator" | "cli";
}

/** A pruned task's branch (and WIP ref) was deleted after `prune.branchRetentionDays`. */
export interface BranchPrunedEvent extends EventBase {
  type: "branch_pruned";
  taskId: string;
  branch: string;
  sha?: string;
  /** `merged`: its commits are in the branch it merged into. Unset: abandoned. */
  reason?: "merged";
}

/** A merged task's worktree was kept, with its gitignored files (build outputs, caches) removed (`prune.merged: "clean"`). */
export interface WorktreeCleanedEvent extends EventBase {
  type: "worktree_cleaned";
  taskId: string;
  worktree: string;
  bytes: number;
  by: "orchestrator" | "cli";
}

/** A pruned task's worktree was recreated from its branch (the planner accepted it, for example). */
export interface WorktreeRestoredEvent extends EventBase {
  type: "worktree_restored";
  taskId: string;
  worktree: string;
  branch: string;
  reason: string;
}

/** A stop was asked for: by the user (a signal such as Ctrl-C), a budget or a cap. */
export interface StopRequestedEvent extends EventBase {
  type: "stop_requested";
  reason: string;
  /** The signal that asked for it; SIGINT is Ctrl-C. */
  signal?: string;
  /** Running agents are stopped now instead of finishing within the grace period. */
  immediate?: boolean;
  /** Set when the stop came from the dashboard. */
  by?: LaunchActor;
}

export interface RunFinishedEvent extends EventBase {
  type: "run_finished";
  status: Exclude<RunStatus, "running">;
  reason: string;
  integrationSha?: string;
}

export interface AgentSpawnedEvent extends EventBase {
  type: "agent_spawned";
  agentId: string;
  parentId?: string;
  role: AgentRole;
  backend: string;
  model: string;
  title: string;
  taskId?: string;
  /** Brief given to the agent (truncated). Absent for nested subagents. */
  brief?: string;
  briefHash?: string;
  /** The full brief, relative to the run directory (`raw/<agent>.brief.md`). */
  briefPath?: string;
  /** Native id inside the backend (session id, tool_use id, thread id). */
  nativeId?: string;
  worktree?: string;
  branch?: string;
  /** Started by another agent's `spawn` call: Octoswarm runs, gates and merges it like a worker. */
  managed?: boolean;
}

export interface AgentStatusEvent extends EventBase {
  type: "agent_status";
  agentId: string;
  status: AgentStatus;
  activity?: string;
  reason?: string;
}

export interface AgentActivityEvent extends EventBase {
  type: "agent_activity";
  agentId: string;
  activity: string;
}

/** What a model is producing while its turn is in progress. */
export type AgentProgressPhase = "thinking" | "writing" | "tool";

/**
 * A long turn is still alive: written a few seconds into a phase and then every few seconds while
 * the stream keeps going, so a planner writing a long plan does not look idle. Readers may ignore it.
 */
export interface AgentProgressEvent extends EventBase {
  type: "agent_progress";
  agentId: string;
  /** Thinking, writing its reply (a planner's plan), or writing the input of a tool call. */
  phase: AgentProgressPhase;
  /** The tool whose input is being written (phase "tool"). */
  tool?: string;
  /** When this phase began. */
  since: string;
  /** The last streamed output; `ts` is when the event was written. */
  activeAt: string;
  /** Output tokens of the response so far; estimated from the streamed text where the backend reports none. */
  outputTokens?: number;
}

export interface MessageEvent extends EventBase {
  type: "message";
  agentId: string;
  role: "assistant" | "user";
  text: string;
}

export interface ToolCallEvent extends EventBase {
  type: "tool_call";
  agentId: string;
  callId: string;
  name: string;
  input: string;
  files?: string[];
}

export interface ToolResultEvent extends EventBase {
  type: "tool_result";
  agentId: string;
  callId: string;
  ok: boolean;
  output: string;
}

export interface UsageEvent extends EventBase {
  type: "usage";
  agentId: string;
  model: string;
  usage: TokenUsage;
  costUsd?: number;
  /** True when `costUsd` comes from the price table rather than the backend's own report. */
  estimated?: boolean;
  /** True when this usage is already included in an ancestor's usage (nested subagents). */
  rolledUp?: boolean;
  /** The backend session it was counted for, so a resumed session is not counted twice. */
  sessionId?: string;
  /** Tokens in the context this turn read, where the backend reports it per turn (Claude Code). */
  contextTokens?: number;
  /** The backend reported the session's totals here; the session's counted totals now match them. */
  settled?: boolean;
}

/** A long-lived agent's next pass starts a fresh session instead of resuming a large one (`context.strategy`). */
export interface ContextResetEvent extends EventBase {
  type: "context_reset";
  agentId: string;
  /** The context size that triggered it, and the configured threshold. */
  contextTokens: number;
  compactAtTokens: number;
  /** The session it did not resume. */
  sessionId?: string;
}

export interface AgentFinishedEvent extends EventBase {
  type: "agent_finished";
  agentId: string;
  status: Exclude<AgentStatus, "running">;
  summary?: string;
  durationMs?: number;
}

/** An agent ended its turn while subagents it started were still running; they stopped with it. */
export interface SubagentCutOffEvent extends EventBase {
  type: "subagent_cut_off";
  agentId: string;
  subagentIds: string[];
  titles: string[];
}

/**
 * `steer`: the user sent a message the agent had not received when its turn ended (or the user
 * interrupted it). `managed_children`: it ended its turn while managed agents it spawned still ran.
 * `handoff_sync` / `handoff_check`: it said it was done, but bringing its branch up to date
 * conflicted, or a handoff check failed (see `handoff` in the config).
 */
export type ContinuationReason = "cut_off" | "unfinished" | "steer" | "managed_children" | "handoff_sync" | "handoff_check";

export type SteerSource = "cli" | "ui" | "planner";

/** The address of the planner for the user's messages ("feedback"): there is no single planner agent between passes. */
export const PLANNER_TARGET = "planner";

/**
 * How a steer message reached the model: `hook` after a tool call or at a stop (Claude Code and
 * Codex hooks), `hook-subagent` the same inside the addressed subagent, `via-parent` through the
 * subagent's parent, `resume` by resuming the session after its turn ended, `interrupt` by
 * stopping the turn and resuming with the message, `brief` in the next attempt's brief.
 */
export type SteerMethod = "hook" | "hook-subagent" | "via-parent" | "resume" | "interrupt" | "brief";

/**
 * The user sent a message to a running agent. Only the orchestrator appends this, after taking
 * it from the run's inbox, so each message is recorded exactly once.
 */
export interface UserSteerEvent extends EventBase {
  type: "user_steer";
  steerId: string;
  /** The agent the user addressed: a worker, a managed agent or a subagent. */
  agentId: string;
  text: string;
  /** Stop the agent's current turn and resume its session with the message. */
  interrupt?: boolean;
  source?: SteerSource;
  submittedAt?: string;
  /** Feedback that asks the planner for a new task. */
  task?: TaskRequest;
  /** Dashboard only: who sent it. */
  by?: LaunchActor;
}

/** What a message to the human is: a result, a direction worth taking, work only a human can do, a question, or a warning. */
export const HUMAN_MESSAGE_KINDS = ["finding", "direction", "handoff", "question", "alert"] as const;
/** Kinds in the Inbox: what agents post, and `request`, the notice Octoswarm posts for each new resource request. */
export const HUMAN_INBOX_KINDS = [...HUMAN_MESSAGE_KINDS, "request"] as const;
export type HumanMessageKind = (typeof HUMAN_INBOX_KINDS)[number];

export const HUMAN_MESSAGE_IMPORTANCE = ["low", "normal", "high", "urgent"] as const;
export type HumanMessageImportance = (typeof HUMAN_MESSAGE_IMPORTANCE)[number];

/**
 * An agent posted a message to the human operator with the `message_human` coordination tool. It
 * shows in the dashboard's Inbox and in `octoswarm inbox`; nothing waits for an answer.
 */
export interface HumanMessagePostedEvent extends EventBase {
  type: "human_message_posted";
  /** `h1`, `h2`, ... in posting order. */
  messageId: string;
  /** The agent that posted it. */
  agentId: string;
  taskId?: string;
  kind: HumanMessageKind;
  title: string;
  /** Markdown. */
  body: string;
  importance: HumanMessageImportance;
  /** Repository paths, commits or URLs the message refers to. */
  links: string[];
  /** Kind `request`: the resource request it announces. */
  requestId?: string;
  /**
   * An earlier message (`h3`) this one replaces, named by the poster. Without it, the latest message
   * of the same kind and title replaces earlier ones. Replaced messages stay in the log as history.
   */
  supersedes?: string;
}

/**
 * The human marked messages read (`octoswarm inbox ack`, the dashboard). Like answers, acks reach the
 * log through the run's inbox, so only the orchestrator appends this.
 */
export interface HumanMessageAckedEvent extends EventBase {
  type: "human_message_acked";
  ackId: string;
  messageIds: string[];
  source: "cli" | "ui";
}

/** What a resource request asks for. */
export const RESOURCE_REQUEST_TYPES = ["credential", "dataset_access", "compute", "budget", "tool_install", "api_quota", "human_action", "other"] as const;
export type ResourceRequestType = (typeof RESOURCE_REQUEST_TYPES)[number];

/** `blocking`: work cannot go on without it even with the workaround (run health watches these). */
export const RESOURCE_REQUEST_URGENCY = ["low", "normal", "high", "blocking"] as const;
export type ResourceRequestUrgency = (typeof RESOURCE_REQUEST_URGENCY)[number];

/**
 * A machine check that a request is met. A request is satisfied when any of its checks passes.
 * `fileExists` may end in a `*` pattern (`/data/hcp/*.csv`); `envVar` is non-empty in the run's
 * configured environment; `command` exits 0 (`sh -c`, in the integration worktree, gate environment).
 */
export type SatisfiedCheck = { fileExists: string } | { envVar: string } | { command: string };

/**
 * An agent asked the human for a resource with the `request_resource` coordination tool. Filing the
 * same request again (same key, drop path, or type and title) while it is open logs this again with
 * the same id and the new fields (`refiled`). It never carries a secret: only where to put one.
 */
export interface ResourceRequestFiledEvent extends EventBase {
  type: "resource_request_filed";
  /** `r1`, `r2`, ... in filing order. */
  requestId: string;
  /** The agent that filed (or refiled) it. */
  agentId: string;
  taskId?: string;
  /** Matches refilings of the same request. */
  key: string;
  requestType: ResourceRequestType;
  title: string;
  /** Markdown: why it is needed and what it unblocks. */
  why: string;
  /** Exactly what the human should provide. */
  provide: string;
  /** Where a file or secret goes (inside `requests.secretsDir`). */
  dropPath?: string;
  /** What the human should do, when it is not a file. */
  action?: string;
  /** What the run does meanwhile. */
  workaround: string;
  /** The open routes tried before asking (mirrors, open-access copies, alternatives, building it). Absent in requests filed before it was required. */
  triedAlready?: string;
  urgency: ResourceRequestUrgency;
  /** Task ids it unblocks. */
  unblocks: string[];
  satisfiedWhen: SatisfiedCheck[];
  /** Commands that fulfill it, ready to copy (rendered from `requests.cli` and `requests.ssh`). */
  commands: string[];
  refiled?: true;
}

/** How a request was settled: a check passed, the human provided it, the human declined it, or the agent withdrew it. */
export type ResourceRequestOutcome = "satisfied" | "fulfilled" | "declined" | "withdrawn";

/**
 * A request was settled. Human fulfils and declines reach the log through the run's inbox (like
 * answers), so only the orchestrator appends this.
 */
export interface ResourceRequestResolvedEvent extends EventBase {
  type: "resource_request_resolved";
  requestId: string;
  outcome: ResourceRequestOutcome;
  via: "check" | "cli" | "ui" | "agent";
  /** The check that passed, or what was installed (path and size, never content). */
  detail?: string;
  /** The human's note. */
  note?: string;
  /** Blocked tasks it requeued. */
  requeued?: string[];
}

/**
 * The orchestrator created a task the user asked to run as-is (`TaskRequest.mode: "direct"`).
 * The request stays queued for the planner, which reads it on its next pass.
 */
export interface TaskAddedEvent extends EventBase {
  type: "task_added";
  task: TaskSpec;
  steerId: string;
}

/** A message the planner sent a running agent in reply to the user's feedback (`PlanRevisedEvent.forwards`). */
export interface PlannerForward {
  steerId: string;
  /** The addressed agent. */
  agentId: string;
  /** The task id the planner named, when it named a task rather than an agent. */
  taskId?: string;
  text: string;
}

/** A steer message reached an agent's model. */
export interface SteerDeliveredEvent extends EventBase {
  type: "steer_delivered";
  steerId: string;
  /** The agent that received it: the addressed one, or its parent for `via-parent`. */
  agentId: string;
  method: SteerMethod;
}

/** A steer message that can no longer be delivered: its agent finished and nothing continues it. */
export interface SteerDroppedEvent extends EventBase {
  type: "steer_dropped";
  steerId: string;
  reason: string;
}

/** The agent's backend session is resumed because it ended its turn before its work was done. */
export interface ContinuationRequestedEvent extends EventBase {
  type: "continuation_requested";
  agentId: string;
  reason: ContinuationReason;
  /** 1 for the first continuation of this agent. */
  continuation: number;
  max: number;
  sessionId: string;
  /** The message sent to the resumed session. */
  message: string;
  /** For `unfinished`: the words that said the work is not finished. */
  evidence?: string;
}

/** No further continuation: the agent's result is accepted as it is, or its attempt fails. */
export interface ContinuationEndedEvent extends EventBase {
  type: "continuation_ended";
  agentId: string;
  reason: ContinuationReason;
  continuations: number;
  outcome: "accepted" | "failed";
  note: string;
}

export interface TaskCreatedEvent extends EventBase {
  type: "task_created";
  task: TaskSpec;
}

export interface TaskStatusEvent extends EventBase {
  type: "task_status";
  taskId: string;
  status: TaskStatus;
  agentId?: string;
  reason?: string;
  attempt?: number;
  /** A retry waits until this time (backoff). */
  notBefore?: string;
}

export interface PlanRevisedEvent extends EventBase {
  type: "plan_revised";
  revision: number;
  trigger: string;
  agentId: string;
  summary: string;
  /** The planner's short title for the run. */
  title?: string;
  added: string[];
  cancelled: string[];
  goalComplete: boolean;
  /** Merging the plan's tasks completes the goal; no review planner afterwards. */
  finishWhenDone?: boolean;
  run?: RunChoices;
  choices?: PlanChoice[];
  /**
   * The specs of `added`. When present, this one event creates and cancels the revision's tasks,
   * so a crash can never leave half a plan applied. Older logs used task_created events instead.
   */
  tasks?: TaskSpec[];
  /** The planner left blocked work for the user to answer instead of guessing. */
  waitForUser?: boolean;
  /** The user's feedback this pass read (steer ids to the planner); it counts as delivered to `agentId`. */
  feedback?: string[];
  /** The part of `feedback` that arrived during the pass and that the planner acknowledged as handled. */
  lateFeedback?: string[];
  /** Messages the planner sent running agents; each becomes a steer message from `agentId`. */
  forwards?: PlannerForward[];
  /**
   * Coordination messages to the orchestrator this pass read (message ids); message_read events
   * follow. Older logs leave it out: their orchestrator reads always follow the pass that read them.
   */
  mail?: string[];
  /** Task ids to start first when several are ready. */
  prioritize?: string[];
  /** Failed or blocked tasks the planner accepted as they are; the orchestrator gates and merges them. */
  accepted?: { taskId: string; reason: string }[];
  /** Dependency edges the planner dropped from tasks that had not started. */
  unblocked?: { taskId: string; removed: string[]; reason: string }[];
  /** The planner rewrote decisions.md into a shorter list. */
  compactedDecisions?: { before: number; after: number; beforeChars: number };
  /** The open part of the plan after this revision: critical path, width, parallelism, questionable edges. */
  shape?: PlanShape;
  /** A critic pass reviewed the draft's dependencies (`planning.critic`); this plan is its output. */
  critic?: { draftAgentId: string; before: PlanShape };
  /** How ready to execute this revision's new task briefs are. */
  briefs?: BriefQuality;
  /** What the planner read: the last event and the integration commit when its prompt was written. Older logs leave it out. */
  base?: { seq: number; sha: string };
  /** Plan edits for tasks that moved on while the planner ran, and what became of each. */
  reconciled?: PlanReconciled[];
  /** Running tasks this plan cancelled: they started after the planner read the task table, so their attempts are stopped. */
  stopping?: string[];
  /** A run-health escalation pass: the findings it was for, and the planner's answers. */
  escalation?: { ids: string[]; responses: HealthResponse[] };
}

/** A plan edit checked against a task whose status changed between the planner's snapshot and applying the plan. */
export interface PlanReconciled {
  taskId: string;
  edit: "add" | "cancel" | "accept" | "unblock";
  /** The task's status in the snapshot; unset when it did not exist yet. */
  was?: TaskStatus;
  now?: TaskStatus;
  /** `skipped`: the edit no longer applies; `stopped`: a cancel stops the task's running attempt. */
  outcome: "skipped" | "stopped";
}

export interface MemoryReadEvent extends EventBase {
  type: "memory_read";
  agentId: string;
  slices: MemorySlice[];
}

export interface MemoryWriteEvent extends EventBase {
  type: "memory_write";
  agentId: string;
  kind: MemoryKind;
  file: string;
  text: string;
  taskId?: string;
  /** Set when this write records a user answer, so a resumed run never records it twice. */
  answerId?: string;
  /** For a `question` write: the decision asked. Older logs have only `text`. */
  decision?: DecisionAsk;
  /** For a `decision` write: the planner took the default of this decision (`q<seq>`). */
  defaultFor?: string;
}

export type AnswerAction = "requeue" | "cancel" | "note";

/**
 * The user answered a blocked task or a decision. Only the orchestrator appends this, after
 * taking the answer from the run's inbox. The event alone applies the action: folding it requeues
 * or cancels the blocked task, so a crash leaves the answer either fully applied or still waiting.
 */
export interface UserAnswerEvent extends EventBase {
  type: "user_answer";
  /** Unique per submitted answer; the inbox file name. */
  answerId: string;
  taskId?: string;
  /** `q<seq>` of the question's memory_write event. */
  questionRef?: string;
  text: string;
  /** Key of the option the user picked, when the answer is one of the decision's options. */
  option?: string;
  /** What the answer did. */
  action: AnswerAction;
  /** What the user asked for, when it no longer applied (the task was not blocked anymore). */
  requested?: AnswerAction;
  /** `planner`: under full autonomy the planner answered in the user's place (`agentId` says which). */
  source?: AnswerSource;
  submittedAt?: string;
  /** The planner's one-line reason for its answer. */
  reason?: string;
  agentId?: string;
}

export type AnswerSource = "cli" | "ui" | "planner";

export interface HandoffEvent extends EventBase {
  type: "handoff";
  agentId: string;
  taskId: string;
  kind: "handoff" | "blocked";
  content: string;
}

export interface BlockedEvent extends EventBase {
  type: "blocked";
  taskId: string;
  agentId?: string;
  reason: string;
}

export interface GateResultEvent extends EventBase {
  type: "gate_result";
  taskId: string;
  gate: string;
  passed: boolean;
  detail: string;
  /** Git tree the gate checked (unset with uncommitted tracked changes); a pass on it is reused. */
  tree?: string;
  /** Not run: the same gate already passed on this tree. */
  reused?: boolean;
  /** Not run: the change did not touch its `paths` (or only its `skipPaths`); recorded as passed. */
  skipped?: boolean;
  /** Why it was skipped. */
  reason?: "paths";
  /** The gate's configured `name`, when it has one. */
  name?: string;
  /** Ran once on a merge batch's combined tree: the batch's id. */
  batch?: string;
}

/**
 * `up_to_date`: the branch already contains the target's head. `merged` / `rebased`: it does now.
 * `conflict`: the sync stopped on conflicts, left in the worktree for the worker to resolve.
 * `unresolved`: the worker did not resolve them within `handoff.maxSyncResumes`; the sync was
 * aborted and the branch gates as it was. `error`: git failed; the branch gates as it was.
 */
export type HandoffSyncOutcome = "up_to_date" | "merged" | "rebased" | "conflict" | "unresolved" | "error";

/** A worker said it was done: its branch was brought up to date with the branch it merges into. */
export interface HandoffSyncResultEvent extends EventBase {
  type: "handoff_sync_result";
  taskId: string;
  agentId: string;
  mode: "merge" | "rebase";
  /** The branch synced from: the integration branch, or a managed agent's caller's branch. */
  base: string;
  baseSha?: string;
  outcome: HandoffSyncOutcome;
  /** For `conflict` and `unresolved`: the files still conflicted. */
  files?: string[];
  /** 0 at the first sync of the attempt; then the number of sessions resumed to resolve conflicts. */
  round: number;
  detail?: string;
}

/** One handoff check (`handoff.checks`) run in the worker's worktree after the sync. */
export interface HandoffCheckResultEvent extends EventBase {
  type: "handoff_check_result";
  taskId: string;
  agentId: string;
  gate: string;
  name?: string;
  passed: boolean;
  detail: string;
  tree?: string;
  reused?: boolean;
  skipped?: boolean;
  reason?: "paths";
  /** 0 on the first run; then the number of sessions resumed to fix failed checks. */
  round: number;
}

/** One completion gate run on the integration branch before the run may be marked complete. */
export interface CompletionGateEvent extends EventBase {
  type: "completion_gate";
  gate: string;
  passed: boolean;
  detail: string;
  /** Integration branch commit it ran on. */
  sha: string;
  tree?: string;
  reused?: boolean;
  /** Not run: the run's changes did not touch its `paths` (or only its `skipPaths`); recorded as passed. */
  skipped?: boolean;
  reason?: "paths";
  name?: string;
  /** Set when this ran as the periodic final check (`tests.finalEvery`) after this many merges, not at completion. */
  afterMerges?: number;
}

/** Why an integration check ran: merge count, elapsed time, the completion check, or the queue going idle ("mergeInQueue" promotions). */
export type IntegrationCheckReason = "merges" | "minutes" | "completion" | "idle";

/** Integration gates started on the integration branch head (`integrationGates`, or a promotion in "mergeInQueue" mode). */
export interface IntegrationGateStartedEvent extends EventBase {
  type: "integration_gate_started";
  /** Integration branch commit being checked. */
  sha: string;
  /** Merges into the integration branch that commit includes. */
  merges: number;
  reason: IntegrationCheckReason;
  gates: string[];
}

/** Integration gates finished on `sha`. Passed: `sha` is the new last-green commit. */
export interface IntegrationGateResultEvent extends EventBase {
  type: "integration_gate_result";
  sha: string;
  merges: number;
  reason: IntegrationCheckReason;
  passed: boolean;
  /** The failing gate and its output tail, when it failed. */
  gate?: string;
  detail?: string;
  durationMs: number;
  tree?: string;
}

/** The merge a failed integration check was bisected to, and what was done about it. */
export interface IntegrationBisectResultEvent extends EventBase {
  type: "integration_bisect_result";
  /** The failing commit that was checked. */
  testedSha: string;
  /** Last commit known to pass (bisect start); unset when none passed yet. */
  lastGreenSha?: string;
  gate: string;
  /** First bad first-parent commit; unset when the failure predates every candidate (or bisect could not run). */
  culpritSha?: string;
  culpritTaskId?: string;
  /** First-parent commits between last green and the tested commit. */
  candidates: number;
  /** Gate runs the bisect took. */
  tests: number;
  detail: string;
  action: "fix" | "revert" | "none";
  /** The revert commit, when the culprit was reverted. */
  revertSha?: string;
}

/**
 * "mergeInQueue": the queue's head passed the promotion gates and became the last green commit;
 * `landed` when the branch the run started from was fast-forwarded to it.
 */
export interface PromotedEvent extends EventBase {
  type: "promoted";
  sha: string;
  merges: number;
  landed: boolean;
  /** The branch fast-forwarded, and its commit before. */
  branch?: string;
  fromSha?: string;
  /** Why it did not land, when it did not. */
  detail?: string;
}

/**
 * A gate step (merge, batch, handoff, completion or promotion check) died from SIGTERM/SIGKILL that
 * Octoswarm did not send; `retrying` when it runs again instead of failing.
 */
export interface GateKilledEvent extends EventBase {
  type: "gate_killed";
  /** The task, or the check's id (`completion`, `_integration-check`). */
  taskId: string;
  gate: string;
  signal: "SIGTERM" | "SIGKILL";
  /** Set when the shell exited with 128 + the signal. */
  exitCode?: number;
  /** Who most likely sent it, when Octoswarm can tell (the kernel's OOM killer). */
  sender?: string;
  /** Runs of this step so far, this one included. */
  attempt: number;
  retrying: boolean;
}

/**
 * A promotion, integration or completion check waited `resources.heavy.starvedGateMinutes` for a
 * heavy slot while the working set plus its estimate did not fit under the soft mark (`paused`):
 * agents' heavy commands wait (running ones keep going) until it starts or stops waiting (`resumed`).
 */
export interface PromotionStarvedEvent extends EventBase {
  type: "promotion_starved";
  phase: "paused" | "resumed";
  gate: "promotion" | "integration" | "completion";
  /** The check's slot name ("integration check", "merge check"). */
  name: string;
  /** Waited so far (paused), or in all before it started (resumed). */
  waitedMs: number;
  usedBytes: number;
  softBytes: number;
  limitBytes: number;
  /** What the check is expected to peak at. */
  estimateBytes: number;
  agentCommandsRunning: number;
  agentCommandsWaiting: number;
}

/** A failing test of a red promotion, rerun on the last green commit (`merge.promote.redQueue.rerun`). */
export type FailingTestVerdict = "regression" | "pre-existing" | "new" | "unknown";

export interface ClassifiedTest {
  id: string;
  /** "regression": passes on the green commit; "new": its file is not there; "pre-existing": fails there too. */
  verdict: FailingTestVerdict;
}

/** The failing tests of a red promotion, each rerun on the last green commit (or the run's base). */
export interface PromotionClassifiedEvent extends EventBase {
  type: "promotion_classified";
  /** The red head. */
  sha: string;
  /** What the tests were rerun on. */
  against: string;
  tests: ClassifiedTest[];
  /** Why nothing was rerun, when nothing was (no rerun command, no test ids in the output). */
  skipped?: string;
  /** Verdicts reused from an earlier rerun on the same commit. */
  cached?: number;
  durationMs?: number;
}

/** The orchestrator added a fix task for regressions no task of the planner's names. */
export interface FixTaskCreatedEvent extends EventBase {
  type: "fix_task_created";
  task: TaskSpec;
  tests: string[];
  /** The red head the tests fail on. */
  sha: string;
  /** "unowned after a planning pass" or "no planning pass answered in time". */
  reason: string;
}

/** Fix-first: merges of work that fixes nothing wait until a promotion is green. */
export interface QueueHoldStartedEvent extends EventBase {
  type: "queue_hold_started";
  reason: string;
  failedInRow: number;
  /** Minutes since the base branch last moved (or the run started). */
  greenAgeMinutes: number;
  untested: number;
}

export interface QueueHoldEndedEvent extends EventBase {
  type: "queue_hold_ended";
  reason: string;
  heldMs: number;
  /** Merges that waited and go ahead now. */
  released: number;
}

/** A finished task's merge waits for the fix-first hold to end. */
export interface MergeHeldEvent extends EventBase {
  type: "merge_held";
  taskId: string;
  reason: string;
}

export type HealthSeverity = "ok" | "warn" | "critical";
export const HEALTH_DETECTORS = ["main_stuck", "red_streak", "admission_paused", "reap_rate", "repeat_reaps", "planner_failing", "heavy_starved", "underutilized", "request_open"] as const;
export type HealthDetector = (typeof HEALTH_DETECTORS)[number];

/** A run-health finding opened, changed severity, or cleared ("ok"). */
export interface RunHealthEvent extends EventBase {
  type: "run_health";
  /** The detector, plus its subject when it has one ("repeat_reaps:task-a:godot"). */
  id: string;
  detector: HealthDetector;
  severity: HealthSeverity;
  reason: string;
  /** Since when the condition holds. */
  since?: string;
  subject?: string;
}

/** How the planner answered a run-health escalation: fixed by this plan, or known and legitimately waited on. */
export const HEALTH_ACTIONS = ["resolved", "acknowledged"] as const;
export type HealthAction = (typeof HEALTH_ACTIONS)[number];

/** The planner's required answer to an escalated finding (plan output `health`). */
export interface HealthResponse {
  /** The finding id, as escalated. */
  id: string;
  action: HealthAction;
  /** What the plan does about it, or why the run waits. */
  plan: string;
  /** The plan edits that address it ("added fix-x for test_y", "unblock qa-a from qa-b"). */
  changes: string[];
}

/**
 * A critical finding stayed open `health.escalation.afterMinutes`: a dedicated planning pass starts for
 * it (and any other finding due at the same time), whose brief leads with these facts and requires a
 * `health` answer. `pass` counts from 1 per episode of the finding; a pass the orchestrator lost to a
 * restart is escalated again with the same number.
 */
export interface HealthEscalatedEvent extends EventBase {
  type: "health_escalated";
  id: string;
  detector: HealthDetector;
  pass: number;
  reason: string;
  since?: string;
  subject?: string;
  /** The data the brief gave the planner, one line each. */
  facts: string[];
  /** What a `resolved` answer must show for this detector. */
  resolution: string;
}

/** The escalation pass answered the finding; `valid` says whether the orchestrator's check accepted it. */
export interface HealthEscalationAnsweredEvent extends EventBase {
  type: "health_escalation_answered";
  id: string;
  detector: HealthDetector;
  pass: number;
  agentId: string;
  revision: number;
  action: HealthAction;
  plan: string;
  changes: string[];
  valid: boolean;
  /** What the check found, e.g. "13 ready or running tasks, target 12" or "no task names test_x". */
  validation: string;
}

/** The escalation pass left the finding without a valid answer; it is escalated again after `repeatMinutes`. */
export interface HealthEscalationUnansweredEvent extends EventBase {
  type: "health_escalation_unanswered";
  id: string;
  detector: HealthDetector;
  pass: number;
  reason: string;
  revision?: number;
}

/** `maxPasses` escalations did not fix the finding: no more passes, a person has to look. */
export interface HealthNeedsHumanEvent extends EventBase {
  type: "health_needs_human";
  id: string;
  detector: HealthDetector;
  passes: number;
  reason: string;
}

/** A heavy command reaped `maxRepeats` times was refused instead of run again unchanged. */
export interface HeavyRefusedEvent extends EventBase {
  type: "heavy_refused";
  agentId?: string;
  taskId?: string;
  name: string;
  signature: string;
  reaps: number;
  peakBytes: number;
  message: string;
}

/** The effective worker limit moved with the reap rate and memory (`resources.admission.adaptive`). */
export interface ConcurrencyAdjustedEvent extends EventBase {
  type: "concurrency_adjusted";
  /** Unset: no limit from admission. */
  from?: number;
  to?: number;
  reason: string;
  reapsLastHour: number;
}

/** The affected tests chosen for a task branch from the files it changed (`tests.affected`). */
export interface TestsSelectedEvent extends EventBase {
  type: "tests_selected";
  taskId: string;
  /** Files the branch changed against its merge target. */
  files: number;
  /** The selected commands, `{changedFiles}` filled in. */
  commands: string[];
  /** Changed files no `tests.affected` entry covers. */
  unmapped: string[];
}

/** A new worktree's node_modules seeded from another checkout (`caches.nodeModules`), or why not. */
export interface DependenciesSeededEvent extends EventBase {
  type: "dependencies_seeded";
  /** Unset for the integration worktree. */
  taskId?: string;
  /** Repository-relative node_modules directories seeded. */
  dirs: string[];
  method?: "clone" | "copy";
  skipped?: string;
  ms: number;
}

/** Work the worker left uncommitted, committed by the orchestrator before gating. */
export interface LeftoversCommittedEvent extends EventBase {
  type: "leftovers_committed";
  taskId: string;
  agentId: string;
  files: string[];
  /** New symlinks left out of the commit. */
  skipped: string[];
  /** Tracked files found empty but not empty in HEAD (cut-short writes), restored from HEAD instead. */
  truncated?: string[];
}

export interface FilesChangedEvent extends EventBase {
  type: "files_changed";
  taskId: string;
  agentId: string;
  commits: number;
  files: DiffStatFile[];
}

/** Legacy merge record written by runs before the merge_* events existed; still folded on replay. */
export interface MergeEvent extends EventBase {
  type: "merge";
  taskId: string;
  branch: string;
  status: "merged" | "conflict";
  sha?: string;
  conflictFiles?: string[];
}

interface MergeFields {
  taskId: string;
  /** Worker attempt whose branch is merged. */
  agentId?: string;
  branch: string;
  /** Tip of the task branch being merged. */
  branchSha: string;
  /** Integration branch tip before the merge. */
  baseSha: string;
  /** The branch merged into when it is not the integration branch: a managed agent's caller's branch. */
  into?: string;
  /** Landed as part of a merge batch: the batch's id. */
  batch?: string;
}

export interface MergeStartedEvent extends EventBase, MergeFields {
  type: "merge_started";
  files: string[];
}

export interface MergeSucceededEvent extends EventBase, MergeFields {
  type: "merge_succeeded";
  /** Merge commit on the integration branch. */
  sha: string;
  files: string[];
  commits: number;
}

export interface MergeConflictEvent extends EventBase, MergeFields {
  type: "merge_conflict";
  conflictFiles: string[];
}

/**
 * A task whose merge conflicted goes back to its own session and worktree to bring its branch up
 * to date and resolve the conflict, in the same attempt (`merge.conflictRetries`).
 */
export interface ConflictRetryStartedEvent extends EventBase {
  type: "conflict_retry_started";
  taskId: string;
  /** The worker attempt whose branch conflicted. */
  agentId?: string;
  /** The attempt the retry stays in. */
  attempt: number;
  /** 1-based, at most `max`. */
  retry: number;
  max: number;
  conflictFiles: string[];
  /** Set when the retry waits for this task to land first (a conflict loop). */
  waitsFor?: string;
}

/** How a conflict retry ended: its branch merged, it conflicted again, or it failed or blocked before merging. */
export interface ConflictRetryResultEvent extends EventBase {
  type: "conflict_retry_result";
  taskId: string;
  agentId?: string;
  retry: number;
  outcome: "merged" | "conflict" | "failed" | "blocked";
  detail?: string;
}

/**
 * Generated files (`merge.derived`) a merge settled without an agent: the integration branch's
 * side, then their regenerate commands. `ok: false`: a command failed and the merge went back.
 */
export interface DerivedResolvedEvent extends EventBase {
  type: "derived_resolved";
  taskId: string;
  files: string[];
  commands: string[];
  ok: boolean;
  /** Commit holding the regenerated files, when the commands changed any. */
  sha?: string;
  detail?: string;
}

/** Two unfinished tasks keep conflicting on the same files: `taskId` waits for `waitsFor` to land, then rebases once. */
export interface ConflictLoopEvent extends EventBase {
  type: "conflict_loop";
  taskId: string;
  waitsFor: string;
  files: string[];
  conflicts: number;
}

/** The planner already made `merge.maxMergeTasks` merge tasks for `origin`'s conflicts: it needs a person, not another one. */
export interface MergeNeedsAttentionEvent extends EventBase {
  type: "merge_needs_attention";
  taskId: string;
  origin: string;
  history: { taskId: string; files: string[] }[];
}

export interface MergeSkippedEvent extends EventBase, MergeFields {
  type: "merge_skipped";
  reason: string;
}

/**
 * A merge batch (`merge.batch`): ready branches with disjoint changed files merged in order onto the
 * integration branch's tip in a scratch checkout, so their merge gates run once on the combined tree.
 */
export interface MergeBatchStartedEvent extends EventBase {
  type: "merge_batch_started";
  batch: string;
  /** Task ids in merge order (after conflicting branches were dropped). */
  members: string[];
  /** Integration branch commit the batch was built on. */
  baseSha: string;
  /** Union of the members' changed files. */
  files: string[];
  /** Branches whose merge into the batch conflicted; they take the usual merge path. */
  dropped?: { taskId: string; files: string[] }[];
}

export interface MergeBatchResultEvent extends EventBase {
  type: "merge_batch_result";
  batch: string;
  /** landed: gates passed, the integration branch fast-forwarded to the batch. bisected: gates failed; `landed` passed on a re-check and `culprits` failed. requeued: the integration branch moved before landing; the members merge one by one. */
  outcome: "landed" | "bisected" | "requeued";
  landed: string[];
  culprits: string[];
  /** Integration branch commit after landing. */
  sha?: string;
  /** The gate that failed on the whole batch. */
  failedGate?: string;
  detail?: string;
}

/** The finished integration branch was fast-forwarded onto the branch the run started from. */
export interface LandedEvent extends EventBase {
  type: "landed";
  branch: string;
  fromSha: string;
  toSha: string;
}

/** A choice the planner made, or a preference it took from the user's goal. */
export interface PlanChoice {
  topic: string;
  choice: string;
  reason: string;
  source: "user" | "planner";
}

/** Run-level settings the planner chose; limits here are enforced as hard caps. */
/** In a plan, `null` for a limit clears one an earlier revision set; folded state never holds `null`. */
export interface RunChoices {
  concurrency?: number | null;
  /** Worker models the goal allows, as "backend:model"; tasks may only use these. */
  workerModels?: string[];
  subagents?: "off" | "allowed" | "encouraged";
  maxCostUsd?: number | null;
  maxWallMinutes?: number | null;
  maxAgents?: number | null;
  /** The goal asks the run to wait for the user on blockers instead of working around them. */
  waitForUser?: boolean;
}

/** The run's choices after folding every plan: limits are numbers or absent. */
export type SettledRunChoices = { [K in keyof RunChoices]?: Exclude<RunChoices[K], null> };

/** What this machine can run, discovered before planning. */
export interface CatalogEvent extends EventBase {
  type: "catalog";
  backends: {
    backend: string;
    installed: boolean;
    version?: string;
    models: { model: string; status: "ok" | "failed" | "unprobed"; detail?: string }[];
    /** One shell command run through the backend as its agents run it. */
    sandbox?: { status: "ok" | "failed" | "unverified"; model: string; label: string; detail?: string };
  }[];
  machine: { platform: string; cpus: number; memoryGb: number; freeMemoryGb: number; freeDiskGb?: number };
  planner: { backend: string; model: string; reason: string };
  /** Settings fixed by flags or config, which the planner cannot change. */
  explicit: string[];
}

/**
 * Running cost estimate for usage the backend has not reported yet. Each one replaces the
 * agent's previous estimate; the next usage event replaces it with the real numbers.
 */
export interface UsageEstimateEvent extends EventBase {
  type: "usage_estimate";
  agentId: string;
  model: string;
  usage: TokenUsage;
  costUsd: number;
}

export interface CheckpointEvent extends EventBase {
  type: "checkpoint";
  integrationSha: string;
  /** Head of the run's memory branch after this checkpoint. */
  memorySha?: string;
  label: string;
}

export interface BudgetEvent extends EventBase {
  type: "budget";
  kind: "cost" | "tokens" | "wall";
  used: number;
  limit: number;
  exhausted: boolean;
}

/** An agent cap was reached (agents: no new planner/worker starts) or exceeded by a subagent. */
export interface CapEvent extends EventBase {
  type: "cap";
  kind: "agents" | "depth";
  used: number;
  limit: number;
  /** Agent that crossed the cap, when one did. */
  agentId?: string;
}

/* ---------------------------------------------------------------------------------------------
 * Machine resources: the run adapts to its real memory and process limits (`resources.*`).
 * ------------------------------------------------------------------------------------------- */

/** ok: everything starts. soft: new agents and spawns queue. hard: heavy commands queue too. */
export type PressureLevel = "ok" | "soft" | "hard";

/** A reading of the run's memory, CPU and process limits; logged on change, at most every few seconds. */
export interface ResourceStatusEvent extends EventBase {
  type: "resource_status";
  level: PressureLevel;
  /** The run's cgroup (systemd slice, container) or the whole host. */
  source: "cgroup" | "host";
  cgroup?: string;
  /** usedBytes is the working set (cache excluded). */
  memory: { usedBytes: number; limitBytes: number; currentBytes?: number; highBytes?: number; swapBytes?: number };
  /** Pressure stall information, percent of the last 10 seconds. */
  pressure?: { memorySome: number; memoryFull: number; cpuSome?: number };
  cpu: { cores: number; quotaCores?: number; load1: number };
  pids: { current?: number; limit?: number };
  /** Each filesystem the run writes to, by its first watched path; under `floorBytes` free, new agents wait. */
  disk?: { path: string; freeBytes: number; totalBytes: number; floorBytes: number }[];
  runningAgents: number;
  /** Ready tasks held back by admission. */
  queuedTasks: number;
  /** Managed agents spawned while admission was paused, not started yet. */
  queuedSpawns: number;
  heavy?: { running: number; waiting: number };
  /** Merge and final checks holding a heavy slot, waiting for one, and the current limit (0: none; `auto`: it adapts to load). */
  gates?: { running: number; waiting: number; limit: number; auto: boolean };
}

/** Admission paused (soft or hard) or resumed, or pressure moved between soft and hard. */
export interface ResourceAdmissionEvent extends EventBase {
  type: "resource_admission";
  level: PressureLevel;
  previous: PressureLevel;
  paused: boolean;
  reason: string;
}

/** The kernel's OOM killer killed processes in the run's cgroup (or on the host). The run continues. */
export interface ResourceOomKillEvent extends EventBase {
  type: "resource_oom_kill";
  count: number;
  /** The cgroup's cumulative count. */
  total?: number;
  cgroup?: string;
  /** Heavy commands that ended with SIGKILL around then, with the agents that ran them. */
  processes?: { name: string; agentId?: string }[];
  /** An agent's own CLI was killed: its task is requeued without using an attempt and its session resumes. */
  agentId?: string;
}

/**
 * The event log accepted writes again after failing (disk full, I/O error). No agent or command
 * started in between; events that failed to write were never recorded.
 */
export interface EventLogRecoveredEvent extends EventBase {
  type: "event_log_recovered";
  /** The write error. */
  error: string;
  /** When writes started failing. */
  since: string;
}

/**
 * Git lock files a killed git process left behind (`index.lock`, `HEAD.lock`, ref locks), removed
 * when the session started or after an earlier session's processes were stopped. `held`: locks kept
 * because a running git process may own them.
 */
export interface GitLocksRemovedEvent extends EventBase {
  type: "git_locks_removed";
  locks: string[];
  held?: string[];
  /** `startup`: before the session touched git; `orphans`: after a resume stopped what the earlier session left running. */
  phase: "startup" | "orphans";
}

/**
 * Bookkeeping git work failed: a memory commit (retried later; the files stay on disk) or committing
 * what a worker left uncommitted (the attempt is retried, or an accepted branch is not merged). A
 * warning: the run continues.
 */
export interface BookkeepingFailedEvent extends EventBase {
  type: "bookkeeping_failed";
  what: "memory_commit" | "leftovers_commit";
  /** The memory commit's label. */
  label?: string;
  taskId?: string;
  error: string;
  /** Memory commits that failed in a row. */
  failures?: number;
  /** When the memory commit is tried again, unless another commit comes first. */
  retryInSeconds?: number;
}

/**
 * Processes an attempt or a gate command left running were stopped when it ended (SIGTERM, then
 * SIGKILL after `processes.graceSeconds`), or, after a crash, by the next session. See docs/resources.md.
 */
export interface ProcessesReapedEvent extends EventBase {
  type: "processes_reaped";
  /** `attempt`: its agent finished; `gate`: a check command ended; `orphan`: left by an earlier session. */
  reason: "attempt" | "gate" | "orphan";
  /** The attempt the processes belonged to; for a gate, the worker attempt whose work it checked. */
  agentId?: string;
  taskId?: string;
  /** The check command, for a gate. */
  gate?: string;
  processes: number;
  /** Still running after the grace period, so killed with SIGKILL. */
  forced: number;
  /** Resident memory of the stopped processes. */
  freedBytes: number;
  /** The largest by resident memory, largest first. */
  heaviest: { name: string; rssBytes: number }[];
  containers?: string[];
  /** Heavy-command slots it still held, now free. */
  heavySlots?: number;
  graceSeconds: number;
}

/** Why a running heavy command or agent tool was stopped as a runaway (see docs/resources.md#runaway-processes). */
export type RunawayReason = "memory" | "estimate" | "timeout" | "hung";

/**
 * Octoswarm stopped a runaway while it ran: a heavy command, or one tool of an agent, that went
 * over its memory limit, ran past its time limit, used several times its learned estimate under
 * severe pressure, or made no progress while memory was under pressure. Its agent was told why.
 */
export interface ProcessReapedEvent extends EventBase {
  type: "process_reaped";
  /** `OCTOSWARM_OWNER` of what was stopped (an agent id). */
  owner: string;
  agentId?: string;
  taskId?: string;
  /** `heavy`: a command holding a heavy slot; `agent`: one tool (process subtree or container) of an agent. */
  kind: "heavy" | "agent";
  /** The command's or tool's name. */
  name: string;
  reason: RunawayReason;
  /** Memory it used when stopped: processes plus containers. */
  bytes: number;
  /** The limit it went over (memory and estimate reasons). */
  limitBytes?: number;
  /** How long it had been running. */
  durationMs: number;
  /** The time limit it ran past, or how long it made no progress. */
  limitMs?: number;
  /** Memory pressure when it was stopped. */
  pressure: "none" | "pressure" | "severe";
  /** What its agent was told. */
  message: string;
  processes: number;
  forced: number;
  /** Still alive after SIGKILL (stuck in the kernel, or not this user's). */
  survivors: number;
  containers?: string[];
  /** What ran, for counting repeats: the task, the command and a checksum of its arguments and directory. */
  signature?: string;
  /** Times this signature has been reaped in the run, this one included. */
  repeat?: number;
}

/* ---------------------------------------------------------------------------------------------
 * Artifacts: screenshots, videos and reports an agent produced, copied into the run directory
 * (`artifacts/`) so they outlive the worktree and replay with the run.
 * ------------------------------------------------------------------------------------------- */

export type ArtifactKind = "image" | "video" | "report" | "file";

/**
 * How it was found: `tool` the agent called `attach_artifact`; `read` it opened the image with its
 * image-reading tool; `watch` it appeared in the worktree under `artifacts.watch`; `report` a
 * report it attached links to it.
 */
export type ArtifactSource = "tool" | "read" | "watch" | "report";

/** A stored file, relative to the run directory. */
export interface ArtifactFile {
  path: string;
  mime: string;
  size?: number;
}

/**
 * An agent produced an artifact. Recording the same content for the same agent again (same
 * `artifactId`) updates its caption and kind; it stays where it first appeared in the trace.
 */
export interface ArtifactEvent extends EventBase {
  type: "artifact";
  /** Stable per agent and content: `art-<sha256 prefix>-<agent hash>`. */
  artifactId: string;
  agentId: string;
  taskId?: string;
  kind: ArtifactKind;
  caption?: string;
  /** Where the agent wrote it, relative to its worktree (or absolute when outside it). */
  sourcePath: string;
  sha256: string;
  size: number;
  /** The copy as the agent wrote it. */
  original: ArtifactFile;
  /** Small preview: an image thumbnail, or a video's poster frame. */
  thumb?: ArtifactFile;
  /** A browser-playable copy of a video (MP4 H.264 or WebM) when the original is not. */
  playable?: ArtifactFile;
  width?: number;
  height?: number;
  durationMs?: number;
  source: ArtifactSource;
  /** The tool call it came from, when known. */
  callId?: string;
  /** Milestone it belongs to, from the agent or a `reports/<area>/<milestone>-<model>` name. */
  milestone?: string;
  /** For a report: artifacts it links to (its screenshots), by id. */
  links?: string[];
  /** Set while a video is being transcoded or its poster made; `artifact_processed` follows. */
  processing?: boolean;
}

/** A video's poster and playable copy are ready (or could not be made). */
export interface ArtifactProcessedEvent extends EventBase {
  type: "artifact_processed";
  artifactId: string;
  thumb?: ArtifactFile;
  playable?: ArtifactFile;
  width?: number;
  height?: number;
  durationMs?: number;
  /** Why no playable copy was made (no ffmpeg, transcoding off or failed); the original stays downloadable. */
  note?: string;
}

/* ---------------------------------------------------------------------------------------------
 * Coordination: message box and leases. Written only by the per-run coordinator
 * (src/coordination) through the EventLog. Credentials never appear in these events.
 * ------------------------------------------------------------------------------------------- */

/** `to` as given by the sender: a parent agent id, "orchestrator" or "all". */
export type CoordinationAddress = string;

export type CoordinationDelivery = "direct" | "orchestrator" | "broadcast";

/** How a send's `to` was matched: an agent id, a task id, a task title, or an alias such as "planner". */
export type CoordinationResolution = "agent" | "task" | "title" | "alias";

export type LeaseTargetKind = "task" | "path";

/** An active lease that blocked an operation. */
export interface LeaseConflict {
  leaseId: string;
  agentId: string;
  target: string;
  kind: LeaseTargetKind;
  exclusive: boolean;
  expiresAt: string;
}

export interface CoordinationMessageSentEvent extends EventBase {
  type: "message_sent";
  messageId: string;
  from: string;
  to: CoordinationAddress;
  delivery: CoordinationDelivery;
  /** Snapshot of identities that received the message (excludes the sender). */
  recipients: string[];
  subject: string;
  body: string;
  /** Stable key grouping reciprocal messages: sorted participants + normalized subject. */
  threadKey: string;
  /** The address as the sender wrote it, when it was a task, title or alias that resolved to `to`. */
  addressedAs?: string;
  resolvedVia?: CoordinationResolution;
}

export interface CoordinationMessageReadEvent extends EventBase {
  type: "message_read";
  messageId: string;
  /** Recipient whose inbox() call consumed the message. */
  agentId: string;
  from: string;
  threadKey: string;
  /** The agent whose call read it when that is not `agentId`: a later attempt reading an earlier attempt's mail. */
  reader?: string;
}

/** A send() the coordinator refused (unknown recipient, empty or oversized message); nothing was delivered. */
export interface CoordinationMessageRejectedEvent extends EventBase {
  type: "message_rejected";
  from: string;
  /** The address as given by the sender. */
  to: string;
  subject: string;
  /** The error returned to the sender. */
  reason: string;
  /** Close matches offered in the error. */
  candidates?: string[];
}

export interface LeaseClaimedEvent extends EventBase {
  type: "lease_claimed";
  leaseId: string;
  agentId: string;
  /** Harness process session that owns the lease; interrupted sessions lose their leases. */
  sessionId: string;
  /** Normalized target: a task id or a repository-relative path glob. */
  target: string;
  kind: LeaseTargetKind;
  exclusive: boolean;
  ttlSeconds: number;
  expiresAt: string;
}

export interface LeaseRenewedEvent extends EventBase {
  type: "lease_renewed";
  leaseId: string;
  agentId: string;
  target: string;
  expiresAt: string;
  by: "agent" | "heartbeat";
}

export type LeaseReleaseReason = "released" | "agent_exited" | "session_interrupted" | "service_closed" | "handed_over";

export interface LeaseReleasedEvent extends EventBase {
  type: "lease_released";
  leaseId: string;
  agentId: string;
  target: string;
  reason: LeaseReleaseReason;
}

export interface LeaseExpiredEvent extends EventBase {
  type: "lease_expired";
  leaseId: string;
  agentId: string;
  target: string;
  expiredAt: string;
}

export interface LeaseDeniedEvent extends EventBase {
  type: "lease_denied";
  agentId: string;
  operation: "claim" | "renew" | "release";
  /** Requested target (claim) or the lease's target (renew/release), when known. */
  target?: string;
  kind?: LeaseTargetKind;
  exclusive?: boolean;
  leaseId?: string;
  reason: string;
  conflicts: LeaseConflict[];
}

export interface CommitRejectedEvent extends EventBase {
  type: "commit_rejected";
  agentId: string;
  taskId?: string;
  /** Staged paths that were checked. */
  paths: string[];
  conflicts: (LeaseConflict & { path: string })[];
}

export type CoordinationEvent =
  | CoordinationMessageSentEvent
  | CoordinationMessageReadEvent
  | CoordinationMessageRejectedEvent
  | LeaseClaimedEvent
  | LeaseRenewedEvent
  | LeaseReleasedEvent
  | LeaseExpiredEvent
  | LeaseDeniedEvent
  | CommitRejectedEvent;

export type RunEvent =
  | RunStartedEvent
  | RunResumedEvent
  | StopRequestedEvent
  | RunFinishedEvent
  | AgentSpawnedEvent
  | AgentStatusEvent
  | AgentActivityEvent
  | AgentProgressEvent
  | MessageEvent
  | ToolCallEvent
  | ToolResultEvent
  | UsageEvent
  | UsageEstimateEvent
  | AgentProcessEvent
  | AgentSessionEvent
  | ForkBaseReadyEvent
  | ForkBaseFailedEvent
  | HeartbeatEvent
  | AgentHungEvent
  | AgentLingeredEvent
  | AttemptSalvagedEvent
  | TaskEscalatedEvent
  | WipCheckpointEvent
  | AttemptPrunedEvent
  | BranchPrunedEvent
  | WorktreeCleanedEvent
  | WorktreeRestoredEvent
  | AgentFinishedEvent
  | SubagentCutOffEvent
  | ContinuationRequestedEvent
  | ContinuationEndedEvent
  | UserSteerEvent
  | HumanMessagePostedEvent
  | HumanMessageAckedEvent
  | ResourceRequestFiledEvent
  | ResourceRequestResolvedEvent
  | SteerDeliveredEvent
  | SteerDroppedEvent
  | TaskCreatedEvent
  | TaskAddedEvent
  | TaskStatusEvent
  | PlanRevisedEvent
  | MemoryReadEvent
  | MemoryWriteEvent
  | HandoffEvent
  | BlockedEvent
  | UserAnswerEvent
  | GateResultEvent
  | CompletionGateEvent
  | IntegrationGateStartedEvent
  | IntegrationGateResultEvent
  | IntegrationBisectResultEvent
  | PromotedEvent
  | GateKilledEvent
  | PromotionStarvedEvent
  | HandoffSyncResultEvent
  | HandoffCheckResultEvent
  | ContextResetEvent
  | TestsSelectedEvent
  | DependenciesSeededEvent
  | LeftoversCommittedEvent
  | FilesChangedEvent
  | MergeEvent
  | MergeStartedEvent
  | MergeSucceededEvent
  | MergeConflictEvent
  | MergeSkippedEvent
  | ConflictRetryStartedEvent
  | ConflictRetryResultEvent
  | DerivedResolvedEvent
  | ConflictLoopEvent
  | MergeNeedsAttentionEvent
  | MergeBatchStartedEvent
  | MergeBatchResultEvent
  | LandedEvent
  | CatalogEvent
  | CheckpointEvent
  | BudgetEvent
  | CapEvent
  | ArtifactEvent
  | ArtifactProcessedEvent
  | ResourceStatusEvent
  | ResourceAdmissionEvent
  | ResourceOomKillEvent
  | EventLogRecoveredEvent
  | GitLocksRemovedEvent
  | BookkeepingFailedEvent
  | ProcessesReapedEvent
  | ProcessReapedEvent
  | HeavyRefusedEvent
  | ConcurrencyAdjustedEvent
  | PromotionClassifiedEvent
  | FixTaskCreatedEvent
  | QueueHoldStartedEvent
  | QueueHoldEndedEvent
  | MergeHeldEvent
  | RunHealthEvent
  | HealthEscalatedEvent
  | HealthEscalationAnsweredEvent
  | HealthEscalationUnansweredEvent
  | HealthNeedsHumanEvent
  | CoordinationEvent;

export type RunEventType = RunEvent["type"];

/** Event payload before the log assigns `seq` and `ts`. */
export type RunEventInput = RunEvent extends infer E
  ? E extends RunEvent
    ? Omit<E, "seq" | "ts"> & { ts?: string }
    : never
  : never;

export const ORCHESTRATOR_ID = "orchestrator";

/** Summary of a subagent that stopped because its parent's process ended while it was running. */
export const CUT_OFF_SUMMARY = "Cut off when its parent finished";

/** Author of memory entries that record the user's answers. Not an agent. */
export const USER_ID = "user";
