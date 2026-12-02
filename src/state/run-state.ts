/**
 * Folds a run's event log into a materialized view.
 *
 * Used by the orchestrator (resume, scheduling) and by the browser (live view, replay), so it
 * must stay dependency-free. `applyEvent` mutates the state for speed; each touched agent or
 * task gets its `rev` bumped so React can memoize on it.
 */
import type { BriefQuality, PlanShape } from "../plan/analysis.js";
import { applyHumanMessageEvent, type HumanMessage } from "../human/messages.js";
import { applyResourceRequestEvent, type ResourceRequest } from "../requests/requests.js";
export type { HumanMessage } from "../human/messages.js";
export type { ResourceRequest } from "../requests/requests.js";
import { forkedTotals, settledSnapshot, type SessionTotals } from "../orchestrator/session-usage.js";
import type {
  ClassifiedTest,
  HealthAction,
  HealthDetector,
  HealthSeverity,
  CheckSchedule,
  IntegrationCheckReason,
  PlanRevisedEvent,
  ConflictRetryResultEvent,
  AnswerAction,
  AgentProgressPhase,
  AnswerSource,
  CoordinationResolution,
  AgentRole,
  AgentStatus,
  CatalogEvent,
  CommitRejectedEvent,
  DecisionAsk,
  CoordinationDelivery,
  CoordinationEvent,
  LeaseConflict,
  LeaseReleaseReason,
  LeaseTargetKind,
  DiffStatFile,
  PlanChoice,
  PlanReconciled,
  PoolModel,
  RunChoices,
  SettledRunChoices,
  MemoryKind,
  MemorySlice,
  RunEvent,
  RunStatus,
  ContinuationReason,
  HandoffSyncOutcome,
  ForkKind,
  SteerMethod,
  SteerSource,
  LaunchActor,
  PressureLevel,
  ResourceStatusEvent,
  RunawayReason,
  TaskRequest,
  TaskSpec,
  TaskStatus,
  TokenUsage,
} from "../events/types.js";
import { CUT_OFF_SUMMARY, ORCHESTRATOR_ID } from "../events/types.js";
import { DEFAULT_PRICING, findPricing, priceUsage } from "../config/pricing.js";
import { classifyLegacy, stripProvenance } from "../memory/asks.js";
import { goalSummary, runTitle } from "./goal.js";
import { applyArtifactEvent, createArtifactState, type ArtifactState } from "../artifacts/kinds.js";

/** Key of a gate pass that a later check of the same gate on the same tree may reuse. */
export function gatePassKey(gate: string, tree: string): string {
  return `${gate}\u0000${tree}`;
}

export const TRANSCRIPT_LIMIT = 400;

export type TranscriptItem =
  | { kind: "message"; seq: number; ts: string; role: "assistant" | "user"; text: string }
  | { kind: "tool"; seq: number; ts: string; callId: string; name: string; input: string; output?: string; ok?: boolean }
  /** A message the user sent this agent; its delivery status is in `RunState.steers`. */
  | { kind: "steer"; seq: number; ts: string; steerId: string; text: string }
  /** Processes it (or a gate checking its work) left running, stopped when that ended. */
  | { kind: "reaped"; seq: number; ts: string; reason: "attempt" | "gate" | "orphan"; gate?: string; processes: number; forced: number; freedBytes: number; heaviest: { name: string; rssBytes: number }[]; containers?: string[] };

export interface AgentProgress {
  phase: AgentProgressPhase;
  tool?: string;
  since: string;
  activeAt: string;
  outputTokens?: number;
}

export interface AgentNode {
  id: string;
  /** A worker attempt that runs on a stronger model after a failed attempt: the failed attempt's `backend:model`. */
  escalatedFrom?: string;
  parentId?: string;
  role: AgentRole;
  backend: string;
  model: string;
  title: string;
  taskId?: string;
  status: AgentStatus;
  activity?: string;
  spawnedAt: string;
  finishedAt?: string;
  usage: TokenUsage;
  costUsd: number;
  costEstimated?: boolean;
  /** The backend reported the agent's cost in dollars; that report replaced Octoswarm's estimates. */
  costReported?: boolean;
  /** Some tokens had no reported cost and no price, so costUsd leaves them out (shown as n/a). */
  costUnpriced?: boolean;
  /** Part of costUsd that is a live estimate awaiting the backend's usage report. */
  pendingCostUsd?: number;
  rolledUp: boolean;
  /** Logged cost minus `costUsd`; see `RunTotals.costCorrectionUsd`. */
  costCorrectionUsd?: number;
  children: string[];
  transcript: TranscriptItem[];
  toolCalls: number;
  files: string[];
  brief?: string;
  memoryGiven: MemorySlice[];
  memoryAdded: MemoryEntry[];
  handoff?: { kind: "handoff" | "blocked"; content: string };
  diffStat?: { commits: number; files: DiffStatFile[] };
  summary?: string;
  worktree?: string;
  branch?: string;
  /** Started by another agent's `spawn` call; run, gated and merged by Octoswarm like a worker. */
  managed?: boolean;
  pid?: number;
  processCommand?: string;
  sessionId?: string;
  /** Session of an earlier attempt this agent continued. */
  resumedFrom?: string;
  /** Started from a copy of another session (see docs/forking.md) rather than an empty one. */
  fork?: { kind: ForkKind; from: string; fromAgent?: string };
  /**
   * Its first request: what it read from the prompt cache and what it wrote. Only where the
   * backend reports usage per request (Claude Code); `costUsd` is that request's price.
   */
  firstRequest?: { inputTokens: number; cachedInputTokens: number; cacheWriteInputTokens: number; costUsd?: number };
  /** Times the orchestrator resumed this agent's session because it ended its turn too early. */
  continuations?: number;
  /** Tokens in its context on its latest turn, and the most it reached; only where the backend reports it per turn. */
  contextTokens?: number;
  maxContextTokens?: number;
  /** Times its context was reset to a fresh session (`context.strategy`). */
  contextResets?: number;
  /** Last time this agent (or one of its subagents) produced output. */
  lastOutputAt?: string;
  /** Tool calls started and not yet answered: call id to start time and tool. */
  openTools?: Record<string, { ts: string; name: string }>;
  /** The response streaming in now, from `agent_progress`; cleared once it lands as a message or tool call. */
  progress?: AgentProgress;
  hung?: boolean;
  /** The kernel's OOM killer stopped its CLI; the next attempt continues its session. */
  oomKilled?: boolean;
  /** Its process stayed alive after its final result and was stopped; the result counted. */
  lingered?: boolean;
  /** Its task's worktree was removed as abandoned; `worktree` no longer exists on disk. */
  worktreePruned?: boolean;
  /** Processes stopped when it (or a gate checking its work) ended, summed over every reap. */
  reaped?: { processes: number; freedBytes: number };
  /** What a planner's revision did to the plan. */
  planResult?: { added: string[]; cancelled: string[]; goalComplete: boolean };
  /** Event seqs of information flows, used by the UI to draw and animate edges. */
  flows: AgentFlows;
  depth: number;
  rev: number;
}

export interface AgentFlows {
  spawned: number;
  /** Result returned to the parent: final summary, handoff or blocker note. */
  returned?: number;
  memoryRead?: number;
  memoryWrite?: number;
}

export interface TaskNode {
  spec: TaskSpec;
  status: TaskStatus;
  agentIds: string[];
  attempt: number;
  reason?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  mergeSha?: string;
  mergeSeq?: number;
  /** A queued retry does not start before this time. */
  notBefore?: string;
  /** When it took its current status; unset while it is still the first one (`createdAt`). */
  statusAt?: string;
  /** Set once a failed attempt escalated: later attempts run on this model, not the planned one. */
  runner?: { backend: string; model: string; effort?: string; extraArgs?: string[] };
  /** Every escalation of this task, oldest first. */
  escalations?: { from: string; to: string; attempt: number; reason: string; ts: string }[];
  /** Its worktree was removed as abandoned, or (`reason: "merged"`) after it merged; cleared when it is recreated. */
  pruned?: { seq: number; ts: string; worktree: string; branch: string; branchSha?: string; wipSha?: string; bytes: number; reason?: "merged" };
  /** Its worktree's gitignored files were removed after it merged. */
  worktreeCleaned?: { seq: number; ts: string; bytes: number };
  /** Its branch was deleted after the retention period; nothing can recreate the worktree now. */
  branchPruned?: { seq: number; ts: string; sha?: string };
  /** The latest handoff of a worker that said it was done: its sync with the merge target, then its checks. */
  handoff?: TaskHandoff;
  /** Its latest in-session conflict retry (`merge.conflictRetries`); `count` is how many it has had. */
  conflictRetry?: { attempt: number; count: number; open: boolean; files: string[]; waitsFor?: string; outcome?: ConflictRetryResultEvent["outcome"] };
  /** The planner's merge tasks for its conflicts ran out (`merge.maxMergeTasks`): it needs a person. */
  needsAttention?: { seq: number; origin: string; history: { taskId: string; files: string[] }[] };
  rev: number;
}

export interface TaskHandoff {
  agentId: string;
  sync?: { outcome: HandoffSyncOutcome; base: string; files?: string[]; round: number; seq: number };
  /** The last check run; `passed` false names the one that failed. */
  check?: { gate: string; name?: string; passed: boolean; round: number; seq: number };
}

export interface MemoryEntry {
  seq: number;
  ts: string;
  agentId: string;
  kind: MemoryKind;
  file: string;
  text: string;
  taskId?: string;
}

export interface Blocker {
  taskId: string;
  agentId?: string;
  reason: string;
  ts: string;
  resolved: boolean;
}

/**
 * A decision left for the user, by the planner or a worker's handoff or blocker note. Unanswered
 * decisions never block: the next planning pass takes the recommended option (`defaultTaken`),
 * unless the run waits for the user. An answer later still overrides it.
 */
export interface Question {
  /** `q<seq>` of the memory_write that recorded it; what `octoswarm answer` takes. */
  ref: string;
  seq: number;
  ts: string;
  /** The memory line, e.g. "[plan r1] Which database? Options: ...". */
  text: string;
  ask: DecisionAsk;
  agentId: string;
  taskId?: string;
  answerId?: string;
  /** The planner went ahead with the recommended option (or without one, for a free-text question). */
  defaultTaken?: { seq: number; ts: string; option?: string };
}

/** A caveat, risk or FYI from a handoff or the planner. Shown as a note, never as a question. */
export interface RunNote {
  /** `n<seq>` of its memory_write. */
  ref: string;
  seq: number;
  ts: string;
  /** Without the "[source]" prefix. */
  text: string;
  /** "plan r2", or the task id that wrote it. */
  source: string;
  agentId: string;
  taskId?: string;
}

export interface UserAnswer {
  seq: number;
  ts: string;
  answerId: string;
  taskId?: string;
  questionRef?: string;
  text: string;
  option?: string;
  action: AnswerAction;
  requested?: AnswerAction;
  /** `planner`: the planner answered in the user's place, under full autonomy. */
  source?: AnswerSource;
  reason?: string;
  agentId?: string;
  /** The answer is in decisions.md (a memory_write with its id was logged). */
  recorded: boolean;
}

/** One plan revision: why the planner was called and what it decided. */
export interface PlanRecord {
  revision: number;
  seq: number;
  ts: string;
  agentId: string;
  trigger: string;
  summary: string;
  title?: string;
  added: string[];
  cancelled: string[];
  goalComplete: boolean;
  /** The user's feedback this pass read (steer ids) and the messages it passed on. */
  feedback?: string[];
  forwards?: string[];
  /** Orchestrator mail this pass read (message ids), when the log records it. */
  mail?: string[];
  prioritized?: string[];
  accepted?: { taskId: string; reason: string }[];
  compactedDecisions?: { before: number; after: number; beforeChars: number };
  unblocked?: { taskId: string; removed: string[]; reason: string }[];
  shape?: PlanShape;
  briefs?: BriefQuality;
  critic?: { draftAgentId: string; before: PlanShape };
  /** Plan edits checked against tasks that moved on while the planner ran. */
  reconciled?: PlanReconciled[];
  /** Running tasks this plan cancelled; a resume cancels any still unfinished instead of requeueing them. */
  stopping?: string[];
}

/** A warm base session: workers with the same setup fork it (see orchestrator/fork-base.ts). */
export interface ForkBase {
  key: string;
  backend: string;
  model: string;
  sessionId: string;
  /** Hash of the shared brief it holds. */
  sharedHash: string;
  readyAt: string;
  costUsd: number;
}

export interface RunTotals {
  spawned: number;
  active: number;
  done: number;
  failed: number;
  /** Subagents stopped because their parent's process ended while they ran. */
  cutOff: number;
  usage: TokenUsage;
  costUsd: number;
  /** Some cost comes from the price table, not a backend report. */
  costEstimated: boolean;
  /** Some tokens have no price, so costUsd leaves them out. */
  costUnpriced?: boolean;
  /**
   * Logged cost minus `costUsd`, for logs written before usage was counted per session: their
   * resumed sessions were billed again and live estimates were added on top of reported totals.
   */
  costCorrectionUsd: number;
  toolCalls: number;
  /** Sum of agents' first-request cost (`AgentNode.firstRequest`), where it is known. */
  coldStartUsd: number;
  /** Agents whose first request cost is known, and how many of them started from a fork. */
  coldStarts: number;
  forked: number;
  /** Warm base sessions primed (see orchestrator/fork-base.ts) and what they cost; in `costUsd` too. */
  forkBases: number;
  forkBaseUsd: number;
}

export interface MergeRecord {
  seq: number;
  ts: string;
  taskId: string;
  agentId?: string;
  branch?: string;
  status: "merging" | "merged" | "conflict" | "skipped";
  /** Set when a managed agent merged into its caller's branch instead of the integration branch. */
  into?: string;
  /** The merge batch it landed with. */
  batch?: string;
  /** Merge commit on the integration branch. */
  sha?: string;
  /** Its place among merges into the integration branch (1-based), once it merged there. */
  ordinal?: number;
  branchSha?: string;
  baseSha?: string;
  files: string[];
  commits?: number;
  /** Conflicting files, or why the merge was skipped. */
  detail?: string;
  conflictFiles?: string[];
  finishedSeq?: number;
}

export interface MergeBatchRecord {
  seq: number;
  ts: string;
  batch: string;
  members: string[];
  baseSha: string;
  files: string[];
  dropped: string[];
  status: "checking" | "landed" | "bisected" | "requeued";
  landed: string[];
  culprits: string[];
  sha?: string;
  failedGate?: string;
  detail?: string;
  finishedSeq?: number;
}

export interface RunSettings {
  /** Absent for runs recorded before the policy existed. */
  subagents?: "off" | "allowed" | "encouraged";
  limits: { maxAgents?: number; maxDepth?: number };
  solo: boolean;
  /** Worker models fixed with --workers or workerPool. */
  workerPool?: PoolModel[];
}

export interface CapNotice {
  kind: "agents" | "depth";
  used: number;
  limit: number;
  agentId?: string;
  ts: string;
}

export type SteerStatus = "queued" | "delivered" | "acknowledged" | "dropped";

/** A message the user sent a running agent, and how far it got. */
export interface SteerRecord {
  steerId: string;
  seq: number;
  ts: string;
  /** The agent the user addressed. */
  agentId: string;
  text: string;
  interrupt: boolean;
  source?: SteerSource;
  status: SteerStatus;
  /** The agent whose model received it: the addressed one, or its parent when routed through it. */
  deliveredTo?: string;
  method?: SteerMethod;
  deliveredAt?: string;
  /** The receiving agent's first output after delivery. */
  acknowledgedAt?: string;
  dropReason?: string;
  /** Set when the planner sent it: the planner agent, and the user's feedback it answers. */
  from?: string;
  inReplyTo?: string[];
  /** For feedback to the planner: the pass that acted on it and the messages it forwarded. */
  handled?: { revision: number; agentId: string; forwards: string[] };
  /** Feedback that asks for a new task, and the tasks created for it. */
  task?: TaskRequest;
  tasks?: string[];
  /** Who sent it, when it came from the dashboard. */
  by?: LaunchActor;
}

/** Something the user did to the whole run from the dashboard or the command line. */
export interface UserAction {
  kind: "launch" | "resume" | "stop";
  seq: number;
  ts: string;
  actor?: LaunchActor;
  /** Stop: running agents were stopped at once. */
  immediate?: boolean;
}

export interface CoordinationMessage {
  id: string;
  seq: number;
  ts: string;
  from: string;
  to: string;
  delivery: CoordinationDelivery;
  recipients: string[];
  subject: string;
  body: string;
  threadKey: string;
  /** Recipients that consumed the message via inbox(), with the read event's seq and time. */
  readBy: Record<string, { seq: number; ts: string; reader?: string }>;
  /** Mail to the orchestrator: the planner pass that read it. */
  handled?: { revision: number; agentId: string };
  /** The task id, title or alias the sender wrote, when it resolved to `to`. */
  addressedAs?: string;
  resolvedVia?: CoordinationResolution;
}

/** A message the coordinator refused to send; nobody received it. */
export interface MessageRejection {
  seq: number;
  ts: string;
  from: string;
  to: string;
  subject: string;
  reason: string;
  candidates?: string[];
}

export type LeaseStatus = "active" | "released" | "expired";

export interface LeaseRecord {
  id: string;
  agentId: string;
  sessionId: string;
  target: string;
  kind: LeaseTargetKind;
  exclusive: boolean;
  ttlSeconds: number;
  claimedSeq: number;
  claimedAt: string;
  expiresAt: string;
  status: LeaseStatus;
  renewals: { seq: number; ts: string; expiresAt: string; by: "agent" | "heartbeat" }[];
  endedSeq?: number;
  endedAt?: string;
  releaseReason?: LeaseReleaseReason;
}

export interface LeaseDenial {
  seq: number;
  ts: string;
  agentId: string;
  operation: "claim" | "renew" | "release";
  target?: string;
  kind?: LeaseTargetKind;
  exclusive?: boolean;
  leaseId?: string;
  reason: string;
  conflicts: LeaseConflict[];
}

export interface CommitRejection {
  seq: number;
  ts: string;
  agentId: string;
  taskId?: string;
  paths: string[];
  conflicts: CommitRejectedEvent["conflicts"];
}

/** Message box and lease history folded from coordination events. */
export interface CoordinationState {
  messages: CoordinationMessage[];
  /** Message id -> index into `messages`. */
  messageIndex: Record<string, number>;
  /** Recipient id -> unread message ids, oldest first. */
  unread: Record<string, string[]>;
  /** Sends the coordinator refused. Absent in states folded before rejections were logged. */
  rejected?: MessageRejection[];
  leases: Record<string, LeaseRecord>;
  leaseOrder: string[];
  denials: LeaseDenial[];
  commitRejections: CommitRejection[];
  rev: number;
}

export function createCoordinationState(): CoordinationState {
  return { messages: [], messageIndex: {}, unread: {}, rejected: [], leases: {}, leaseOrder: [], denials: [], commitRejections: [], rev: 0 };
}

export interface IntegrationGatesState {
  /** "mergeInQueue": these checks are the promotions of the merge queue (run_started / run_resumed). */
  mode: "mergeInQueue" | "gated";
  /** Merges into the integration branch (merge_succeeded events without `into`). */
  merges: number;
  lastGreenSha?: string;
  lastGreenAt?: string;
  /** `merges` the last green commit included. */
  lastGreenMerges: number;
  /** The last check (started or finished). */
  lastCheck?: {
    sha: string;
    merges: number;
    reason: IntegrationCheckReason;
    startedAt: string;
    passed?: boolean;
    gate?: string;
    detail?: string;
    finishedAt?: string;
  };
  running: boolean;
  lastBisect?: {
    culpritSha?: string;
    culpritTaskId?: string;
    gate: string;
    action: "fix" | "revert" | "none";
    revertSha?: string;
    at: string;
    candidates: number;
    tests: number;
  };
  /** "mergeInQueue": the last commit promoted, and whether it landed on the base branch. */
  promoted?: { sha: string; merges: number; at: string; landed: boolean; branch?: string; detail?: string };
  promotions: number;
  /** Every check and promotion of the integration branch, oldest first: `merges` is how many merges its commit holds. */
  checks: IntegrationCheck[];
  /** Failed checks since the last passing one. */
  failedInRow: number;
  /** The latest failed check since the last passing one: a promotion failure is reported once per head and gate. */
  lastFailure?: { sha: string; gate: string; at: string };
  /** When checks start (run_started / run_resumed `checkSchedule`); unset in older logs. */
  schedule?: CheckSchedule;
  /** A check waiting for a heavy slot long enough to hold agents' heavy commands back (`promotion_starved`), until it starts. */
  starved?: { gate: string; name: string; since: string; waitedMs: number };
  /** Fix-first: merges of tasks that fix nothing wait (`queue_hold_started`) until a promotion is green; `held` are those waiting. */
  hold?: { since: string; reason: string; held: string[] };
  /** The fix task the orchestrator added for each failing test id (`fix_task_created`). */
  fixTasks?: Record<string, string>;
}

export interface IntegrationCheck {
  sha: string;
  merges: number;
  ts: string;
  passed?: boolean;
  /** "mergeInQueue": promoted to the base branch. */
  promoted?: boolean;
  reason?: IntegrationCheckReason;
  gates?: string[];
  /** Merges the last green commit held when it started (0 before any): it tests the ones after. */
  fromMerges?: number;
  finishedAt?: string;
  durationMs?: number;
  /** The failing gate, and the end of its output. */
  gate?: string;
  detail?: string;
  /** Failing tests the gate's output counts ("12 failing tests", "Failing Tests 12"), when it does. */
  failing?: number;
  /** The planner pass that answered this failure, and the tasks it added. */
  answer?: { revision: number; agentId: string; ts: string; added: string[]; prioritize?: string[]; summary: string };
  /** Its failing tests rerun on the last green commit (`promotion_classified`). */
  classified?: { against: string; tests: ClassifiedTest[]; skipped?: string };
}

/** Kept of a failed check's output: its end holds the summary. */
const CHECK_DETAIL_CHARS = 1500;
const ANSWER_SUMMARY_CHARS = 400;

/** The end of a gate's output, without terminal colors. */
function detailTail(detail: string): string {
  // eslint-disable-next-line no-control-regex
  const plain = detail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").trimEnd();
  return plain.length > CHECK_DETAIL_CHARS ? `…${plain.slice(-CHECK_DETAIL_CHARS)}` : plain;
}

/** The failing-test count a test runner prints: "Failing Tests 12", "12 failing tests", "Tests: 3 failed". */
function failingTests(detail: string): number | undefined {
  // eslint-disable-next-line no-control-regex
  const plain = detail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const match = /failing tests?[ \t:]+(\d+)/i.exec(plain) ?? /(\d+) (?:failing|failed) tests?/i.exec(plain) ?? /tests?:[^\n]*?(\d+) failed/i.exec(plain);
  return match ? Number(match[1]) : undefined;
}

/** The commit a planner trigger reports a failed integration or promotion check on. */
const FAILED_CHECK_TRIGGER = /(?:Promotion|Integration) gate "[^"\n]*" failed on the integration branch[^\n]*? at ([0-9a-f]{7,40})/g;

export function createIntegrationGatesState(): IntegrationGatesState {
  return { mode: "gated", merges: 0, lastGreenMerges: 0, running: false, promotions: 0, checks: [], failedInRow: 0 };
}

/** The check of `sha` holding `merges` merges, added when new. */
function integrationCheck(gates: IntegrationGatesState, sha: string, merges: number, ts: string): IntegrationCheck {
  const checks = (gates.checks ??= []);
  const last = checks.at(-1);
  if (last?.sha === sha && last.merges === merges) return last;
  const check: IntegrationCheck = { sha, merges, ts };
  checks.push(check);
  return check;
}

/** Links the planner pass a failed check triggered to that check, once; one pass can answer several. */
function answerFailedCheck(gates: IntegrationGatesState, event: PlanRevisedEvent): void {
  if (!event.trigger?.includes(" failed on the integration branch")) return;
  for (const match of event.trigger.matchAll(FAILED_CHECK_TRIGGER)) {
    const sha = match[1]!;
    const check = [...(gates.checks ?? [])].reverse().find((item) => item.passed === false && item.sha.startsWith(sha));
    if (!check || check.answer) continue;
    check.answer = {
      revision: event.revision,
      agentId: event.agentId,
      ts: event.ts,
      added: event.added,
      ...(event.prioritize?.length ? { prioritize: event.prioritize } : {}),
      summary: event.summary.length > ANSWER_SUMMARY_CHARS ? `${event.summary.slice(0, ANSWER_SUMMARY_CHARS - 1)}…` : event.summary,
    };
  }
}

/** Merges into the integration branch since the last green commit (all merges when none passed yet). */
export function mergesSinceGreen(state: Pick<RunState, "integrationGates">): number {
  const gates = state.integrationGates;
  if (gates.lastGreenSha !== undefined) return gates.merges - gates.lastGreenMerges;
  return gates.merges;
}

function shaShort(sha: string): string {
  return sha.slice(0, 10);
}

/** Human-readable integration-gates line for `status`, when any check has run. */
const HEALTH_ORDER: Record<HealthSeverity, number> = { critical: 0, warn: 1, ok: 2 };

/** Open health findings, worst first. */
export function openHealthFindings(state: Pick<RunState, "health">): HealthFinding[] {
  return Object.values(state.health?.open ?? {}).sort((a, b) => HEALTH_ORDER[a.severity] - HEALTH_ORDER[b.severity] || a.ts.localeCompare(b.ts));
}

/** `octoswarm status` "health:" lines: open findings, the fix-first hold, the adaptive worker limit, tasks reaped most. */
export function healthStatusLines(state: Pick<RunState, "health" | "integrationGates" | "resources">): string[] {
  const findings = openHealthFindings(state);
  const hold = state.integrationGates.hold;
  const limit = state.resources?.concurrency?.limit;
  const reaped = Object.entries(state.resources?.taskReaps ?? {})
    .filter(([, count]) => count >= 2)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5);
  const lines: string[] = [];
  for (const finding of findings) {
    lines.push(`    ${finding.severity === "critical" ? "CRITICAL" : "warn"} ${finding.detector}${finding.subject ? ` (${finding.subject})` : ""}: ${finding.reason}`);
    const escalation = state.health?.escalations?.[finding.id];
    if (escalation) lines.push(`      escalation: ${escalationText(escalation)}`);
  }
  if (hold) lines.push(`    fix-first hold since ${hold.since.slice(11, 16)}Z (${hold.reason}); ${hold.held.length} ${hold.held.length === 1 ? "merge" : "merges"} waiting${hold.held.length > 0 ? `: ${hold.held.slice(0, 5).join(", ")}${hold.held.length > 5 ? ", \u2026" : ""}` : ""}`);
  if (limit !== undefined) lines.push(`    worker limit lowered to ${limit}: ${state.resources?.concurrency?.reason ?? ""}`);
  if (reaped.length > 0) lines.push(`    reaped most: ${reaped.map(([task, count]) => `${task} ${count}`).join(", ")}`);
  if (lines.length === 0) return state.health ? ["  health: ok"] : [];
  const human = findings.filter((finding) => state.health?.escalations?.[finding.id]?.status === "needs_human").length;
  return [`  health: ${findings.length > 0 ? `${findings.length} open` : "ok"}${human > 0 ? `, ${human} NEEDS A HUMAN` : ""}`, ...lines];
}

/** Open findings whose escalations ran out (`health_needs_human`). */
export function needsHumanFindings(state: Pick<RunState, "health">): HealthFinding[] {
  return openHealthFindings(state).filter((finding) => state.health?.escalations?.[finding.id]?.status === "needs_human");
}

/** One line on an escalation, e.g. "pass 2 unanswered at 14:05Z: no task names test_x". */
export function escalationText(escalation: HealthEscalation): string {
  const at = (ts: string | undefined): string => (ts ? `${ts.slice(11, 16)}Z` : "?");
  const detail = escalation.detail ? `: ${escalation.detail}` : "";
  switch (escalation.status) {
    case "escalated":
      return `pass ${escalation.passes} running since ${at(escalation.escalatedAt)}`;
    case "needs_human":
      return `NEEDS A HUMAN after ${escalation.passes} pass(es) at ${at(escalation.decidedAt)}${detail}`;
    case "unanswered":
      return `pass ${escalation.passes} unanswered at ${at(escalation.decidedAt)}${detail}`;
    default:
      return `pass ${escalation.passes} ${escalation.status} by plan r${escalation.revision ?? "?"} at ${at(escalation.decidedAt)}${escalation.plan ? ` (${escalation.plan.slice(0, 200)})` : ""}${detail}`;
  }
}

export function integrationStatusLine(state: Pick<RunState, "integrationGates">): string | undefined {
  const gates = state.integrationGates;
  const check = gates.lastCheck;
  if (gates.mode === "mergeInQueue") return queueStatusLine(gates);
  if (!check) return undefined;
  const since = mergesSinceGreen(state);
  const mergePhrase = `${since} ${since === 1 ? "merge" : "merges"}${gates.lastGreenSha !== undefined ? " since" : ""}`;
  const head = gates.lastGreenSha
    ? `last green ${shaShort(gates.lastGreenSha)} (${mergePhrase})`
    : `no green check yet (${mergePhrase})`;
  let tail: string | undefined;
  if (gates.running) tail = `checking ${shaShort(check.sha)}`;
  else if (check.passed === false) {
    const gateLabel = check.gate ? `"${check.gate}"` : "gate";
    tail = `last check failed on ${gateLabel}`;
    const bisect = gates.lastBisect;
    if (bisect && (bisect.culpritSha || bisect.culpritTaskId)) {
      const who = bisect.culpritTaskId ?? "?";
      const shaPart = bisect.culpritSha ? ` (${shaShort(bisect.culpritSha)})` : "";
      const action =
        bisect.action === "fix" ? "fix task" : bisect.action === "revert" ? "reverted" : "no action";
      tail += ` → culprit ${who}${shaPart}, ${action}`;
    }
  }
  return tail ? `  integration: ${head} · ${tail}` : `  integration: ${head}`;
}

/** The merge queue for `status` ("mergeInQueue"): last green and promoted commits, promotions so far, and the running or failed promotion. */
function queueStatusLine(gates: IntegrationGatesState): string | undefined {
  const check = gates.lastCheck;
  if (!check && gates.merges === 0) return undefined;
  const since = mergesSinceGreen({ integrationGates: gates });
  const untested = `${since} untested ${since === 1 ? "merge" : "merges"}`;
  const parts = [gates.lastGreenSha ? `last green ${shaShort(gates.lastGreenSha)} (${untested} since)` : `no green promotion yet (${untested})`];
  const promoted = gates.promoted;
  if (promoted) parts.push(promoted.landed && promoted.branch ? `promoted to ${promoted.branch} at ${shaShort(promoted.sha)}` : `promoted ${shaShort(promoted.sha)}${promoted.detail ? ` (not landed: ${promoted.detail})` : ""}`);
  if (gates.promotions > 0) parts.push(`${gates.promotions} ${gates.promotions === 1 ? "promotion" : "promotions"}`);
  if (gates.running && check) parts.push(`testing ${shaShort(check.sha)}`);
  if (gates.lastFailure) parts.push(`last promotion failed on "${gates.lastFailure.gate}" at ${shaShort(gates.lastFailure.sha)}, reported to the planner`);
  if (gates.hold) parts.push(`fix-first hold (${gates.hold.held.length} held)`);
  return `  queue: ${parts.join(" · ")}`;
}

export interface RunState {
  runId: string;
  goal: string;
  /** Set with `octoswarm run --title`. */
  title?: string;
  /** The latest title the planner gave the run. */
  plannerTitle?: string;
  plans: PlanRecord[];
  repo: string;
  integrationBranch: string;
  baseSha: string;
  status: RunStatus;
  finishReason?: string;
  startedAt: string;
  endedAt?: string;
  lastTs: string;
  lastSeq: number;
  agents: Record<string, AgentNode>;
  agentOrder: string[];
  tasks: Record<string, TaskNode>;
  taskOrder: string[];
  blockers: Blocker[];
  /** Decisions left for the user. */
  questions: Question[];
  notes: RunNote[];
  /** Human-only actions agents worked around ("Blocked on operator"); none of them blocks the run. */
  operatorItems: RunNote[];
  answers: UserAnswer[];
  /** `full`: agents never ask the user; the planner answers their questions. Set per session. */
  autonomy: "ask" | "full";
  /** Seq of the latest plan revision; answers after it are news to the next planner. */
  lastPlanSeq: number;
  /** The latest plan chose to wait for the user's answer; cleared by the next answer or plan. */
  waitingForUser: boolean;
  memory: MemoryEntry[];
  merges: MergeRecord[];
  mergeBatches: MergeBatchRecord[];
  /** Fast-forward of the branch the run started from, once the run completed. */
  landed?: { branch: string; fromSha: string; toSha: string; ts: string };
  baseBranch?: string;
  planRevision: number;
  goalComplete: boolean;
  totals: RunTotals;
  budget: { maxCostUsd?: number; maxTokens?: number; maxWallMinutes?: number };
  settings: RunSettings;
  caps: CapNotice[];
  /** Each time the run was resumed after a stop or crash. */
  resumes: { seq: number; ts: string; interrupted: number; orphans: number }[];
  /** Snapshots of running workers' uncommitted files. */
  wip: { seq: number; ts: string; taskId: string; agentId?: string; sha: string; pushed?: boolean }[];
  /** Last orchestrator heartbeat; a running run without recent ones has likely crashed. */
  lastHeartbeatAt?: string;
  /** Run-level settings the planner chose so far (later revisions override fields they set). */
  runChoices: SettledRunChoices;
  /** Every choice the planner recorded, with its reason and whether the user asked for it. */
  choices: (PlanChoice & { revision: number })[];
  /** The latest plan said merging its tasks completes the goal. */
  finishWhenDone: boolean;
  catalog?: Omit<CatalogEvent, "type" | "seq" | "ts">;
  /** Wall time accumulated across sessions; resumed runs do not count downtime. */
  activeMs: number;
  sessionStartedAt?: string;
  coordination: CoordinationState;
  /** Usage counted per backend session id; a resumed session reports totals that include it. */
  sessionUsage: Record<string, SessionTotals>;
  /**
   * Agents that ended (killed, interrupted) with a live estimate their backend never confirmed, by
   * session. A later report of that session's total includes those turns, so it drops the estimates.
   */
  unconfirmedEstimates: Record<string, string[]>;
  /** The session each forked session was copied from, except parent forks (their totals start empty). */
  sessionSources: Record<string, string>;
  /** The latest warm base session per worker setup key (see orchestrator/fork-base.ts). */
  forkBases: Record<string, ForkBase>;
  /** Gate passes by `gatePassKey(gate, tree)`, with the seq that recorded them; reused on the same tree. */
  gatePasses: Record<string, number>;
  /** For logs without per-session usage: what each agent's current process logged so far. */
  legacyProcessUsage: Record<string, TokenUsage & { costUsd: number }>;
  /** Messages the user sent to running agents, oldest first. */
  steers: SteerRecord[];
  /** Messages agents posted to the human (`message_human`), oldest first. */
  humanMessages: HumanMessage[];
  /** What agents asked the human for (`request_resource`), oldest first. */
  resourceRequests: ResourceRequest[];
  /** Task ids the planner asked to start first, most urgent first. */
  priority: string[];
  /** Starts, resumes and stops, with who did them. */
  userActions: UserAction[];
  /** Sessions the orchestrator resumed because the agent ended its turn early, with the message it sent. */
  continuations?: { seq: number; ts: string; agentId: string; reason: ContinuationReason; message: string }[];
  /** Screenshots, videos and reports agents produced. */
  artifacts: ArtifactState;
  /** Memory, CPU and process limits, admission pauses and OOM kills. */
  resources?: ResourceState;
  /** Integration gates (`integrationGates`): last green commit and the running/last check. */
  integrationGates: IntegrationGatesState;
  /** Run-health findings (`run_health`): the open ones by id, and the latest changes. */
  health?: HealthState;
}

export interface HealthFinding {
  id: string;
  detector: HealthDetector;
  severity: HealthSeverity;
  reason: string;
  since?: string;
  subject?: string;
  ts: string;
}

export interface HealthState {
  open: Record<string, HealthFinding>;
  history: HealthFinding[];
  /** Escalations of open findings (`health_escalated` and after), by finding id; dropped when the finding clears. */
  escalations?: Record<string, HealthEscalation>;
}

/**
 * Where an escalated finding stands: `escalated` while its pass runs, then `resolved` (answered and the
 * check passed), `acknowledged` (snoozed), `unanswered`, or `needs_human` once `maxPasses` passes did not fix it.
 */
export type EscalationStatus = "escalated" | "resolved" | "acknowledged" | "unanswered" | "needs_human";

export interface HealthEscalation {
  id: string;
  detector: HealthDetector;
  status: EscalationStatus;
  /** Escalation passes so far in this episode of the finding. */
  passes: number;
  /** Passes answered `acknowledged`; they do not count toward `maxPasses`. */
  acknowledged: number;
  /** When the last pass started. */
  escalatedAt: string;
  /** When the last pass was answered or found unanswered (or the finding needed a human). */
  decidedAt?: string;
  action?: HealthAction;
  plan?: string;
  /** The check's verdict on the answer, or why the pass went unanswered. */
  detail?: string;
  revision?: number;
}

const HEALTH_HISTORY_KEPT = 50;

export interface ResourceState {
  latest?: Omit<ResourceStatusEvent, "type" | "seq">;
  admissions: { seq: number; ts: string; level: PressureLevel; previous: PressureLevel; paused: boolean; reason: string }[];
  oomKills: { seq: number; ts: string; count: number; processes?: { name: string; agentId?: string }[]; agentId?: string }[];
  /** Runaways stopped while they ran (`process_reaped`), the last RUNAWAY_REAPS_KEPT. */
  reaps?: { seq: number; ts: string; owner: string; agentId?: string; taskId?: string; kind: "heavy" | "agent"; name: string; reason: RunawayReason; bytes: number; limitBytes?: number; durationMs: number; limitMs?: number; pressure?: "none" | "pressure" | "severe"; message: string; signature?: string; repeat?: number }[];
  /** Every runaway stopped per task, the whole run. */
  taskReaps?: Record<string, number>;
  /** Runaways stopped per task (or owner) and command, the whole run, with the most memory any of them used. */
  commands?: Record<string, { count: number; peakBytes: number; name: string; taskId?: string; lastReason: RunawayReason; lastAt: string; refused?: number }>;
  /** Heavy commands stopped per signature (task, command, checksum of its directory and arguments), and refused since. */
  signatures?: Record<string, { count: number; peakBytes: number; name: string; taskId?: string; refused?: number }>;
  /** The worker limit admission set (`concurrency_adjusted`); unset `limit`: none. */
  concurrency?: { limit?: number; reason: string; ts: string };
  /** Since when agents' heavy commands, and merge checks, have been waiting for a slot without a break (`resource_status`). */
  heavyWaitingSince?: string;
  gatesWaitingSince?: string;
}

const RUNAWAY_REAPS_KEPT = 50;

export function createRunState(): RunState {
  return {
    runId: "",
    goal: "",
    plans: [],
    repo: "",
    integrationBranch: "",
    baseSha: "",
    status: "running",
    startedAt: "",
    lastTs: "",
    lastSeq: 0,
    agents: {},
    agentOrder: [],
    tasks: {},
    taskOrder: [],
    blockers: [],
    questions: [],
    notes: [],
    operatorItems: [],
    answers: [],
    autonomy: "ask",
    lastPlanSeq: 0,
    waitingForUser: false,
    memory: [],
    merges: [],
    mergeBatches: [],
    planRevision: 0,
    goalComplete: false,
    totals: emptyTotals(),
    budget: {},
    settings: { limits: {}, solo: false },
    caps: [],
    resumes: [],
    wip: [],
    runChoices: {},
    choices: [],
    finishWhenDone: false,
    activeMs: 0,
    coordination: createCoordinationState(),
    sessionUsage: {},
    unconfirmedEstimates: {},
    sessionSources: {},
    forkBases: {},
    gatePasses: {},
    legacyProcessUsage: {},
    steers: [],
    humanMessages: [],
    resourceRequests: [],
    priority: [],
    userActions: [],
    continuations: [],
    artifacts: createArtifactState(),
    integrationGates: createIntegrationGatesState(),
  };
}

function emptyTotals(): RunTotals {
  return {
    spawned: 0,
    active: 0,
    done: 0,
    failed: 0,
    cutOff: 0,
    usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
    costUsd: 0,
    costEstimated: false,
    costCorrectionUsd: 0,
    toolCalls: 0,
    coldStartUsd: 0,
    coldStarts: 0,
    forked: 0,
    forkBases: 0,
    forkBaseUsd: 0,
  };
}

/** The run's display title; see `runTitle`. */
export function runTitleOf(state: Pick<RunState, "goal" | "title" | "plannerTitle">): string {
  return runTitle({ goal: state.goal, title: state.title, plannerTitle: state.plannerTitle });
}

/** The run's one-line summary, beside its title. */
export function runSummaryOf(state: Pick<RunState, "goal" | "title" | "plannerTitle">): string {
  return goalSummary(state.goal, runTitleOf(state));
}

export function foldEvents(events: readonly RunEvent[], state: RunState = createRunState()): RunState {
  for (const event of events) applyEvent(state, event);
  return state;
}

function pushTranscript(agent: AgentNode, item: TranscriptItem): void {
  agent.transcript.push(item);
  if (agent.transcript.length > TRANSCRIPT_LIMIT) agent.transcript.splice(0, agent.transcript.length - TRANSCRIPT_LIMIT);
}

function addFiles(agent: AgentNode, files: readonly string[]): void {
  for (const file of files) if (!agent.files.includes(file)) agent.files.push(file);
}

function elapsedMs(from: string, to: string): number {
  return Math.max(0, Date.parse(to) - Date.parse(from));
}

function createTask(state: RunState, spec: TaskSpec, ts: string): void {
  if (state.tasks[spec.id]) return;
  state.tasks[spec.id] = { spec, status: "pending", agentIds: [], attempt: 0, createdAt: ts, rev: 1 };
  state.taskOrder.push(spec.id);
  if (!spec.request) return;
  const steer = state.steers.find((item) => item.steerId === spec.request);
  if (steer && !steer.tasks?.includes(spec.id)) steer.tasks = [...(steer.tasks ?? []), spec.id];
}

const OUTPUT_EVENTS = new Set<RunEvent["type"]>(["message", "tool_call", "tool_result", "agent_activity", "agent_progress", "usage", "usage_estimate"]);

/** Output from a subagent also counts for every ancestor: their session is busy, not hung. */
function markOutput(state: RunState, agentId: string, ts: string): void {
  let agent = state.agents[agentId];
  while (agent) {
    agent.lastOutputAt = ts;
    agent = agent.parentId ? state.agents[agent.parentId] : undefined;
    if (agent?.role === "orchestrator") return;
  }
}

/** The oldest tool call still open in this agent or its subagents: it is waiting on a tool, not silent. */
export function openToolCall(state: RunState, agentId: string): { ts: string; name: string } | undefined {
  let oldest: { ts: string; name: string } | undefined;
  const visit = (id: string, depth: number) => {
    const agent = state.agents[id];
    if (!agent || depth > 20) return;
    if (agent.status === "running" || agent.id === agentId) {
      for (const call of Object.values(agent.openTools ?? {})) if (!oldest || call.ts < oldest.ts) oldest = call;
    }
    for (const child of agent.children) visit(child, depth + 1);
  };
  visit(agentId, 0);
  return oldest;
}

export function applyEvent(state: RunState, event: RunEvent): void {
  state.lastSeq = event.seq;
  state.lastTs = event.ts;
  if (OUTPUT_EVENTS.has(event.type) && "agentId" in event && event.agentId) markOutput(state, event.agentId, event.ts);
  switch (event.type) {
    case "agent_process": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.pid = event.pid;
      agent.processCommand = event.command;
      agent.openTools = undefined;
      // A new OS process: its usage reports start from zero again. (Claude Code repeats its init
      // record, and so `agent_session`, within one process.)
      delete state.legacyProcessUsage[event.agentId];
      return;
    }
    case "agent_session": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.sessionId = event.sessionId;
      agent.resumedFrom = event.resumedFrom;
      if (event.forkedFrom && event.fork) {
        if (!agent.fork) state.totals.forked++;
        agent.fork = { kind: event.fork, from: event.forkedFrom, ...(event.forkedFromAgent ? { fromAgent: event.forkedFromAgent } : {}) };
        // The fork's reported totals include its source's; see orchestrator/session-usage.ts.
        state.sessionUsage[event.sessionId] ??= forkedTotals(state.sessionUsage[event.forkedFrom], event.fork);
        if (event.fork !== "parent" && event.forkedFrom !== event.sessionId) state.sessionSources[event.sessionId] = event.forkedFrom;
      }
      agent.rev++;
      return;
    }
    case "heartbeat":
      state.lastHeartbeatAt = event.ts;
      return;
    case "context_reset": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.contextResets = (agent.contextResets ?? 0) + 1;
      agent.rev++;
      return;
    }
    case "agent_hung": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.hung = true;
      agent.rev++;
      return;
    }
    case "agent_lingered": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.lingered = true;
      agent.rev++;
      return;
    }
    case "processes_reaped": {
      const agent = event.agentId ? state.agents[event.agentId] : undefined;
      if (!agent) return;
      agent.reaped = { processes: (agent.reaped?.processes ?? 0) + event.processes, freedBytes: (agent.reaped?.freedBytes ?? 0) + event.freedBytes };
      pushTranscript(agent, {
        kind: "reaped",
        seq: event.seq,
        ts: event.ts,
        reason: event.reason,
        ...(event.gate ? { gate: event.gate } : {}),
        processes: event.processes,
        forced: event.forced,
        freedBytes: event.freedBytes,
        heaviest: event.heaviest,
        ...(event.containers?.length ? { containers: event.containers } : {}),
      });
      agent.rev++;
      return;
    }
    case "wip_checkpoint":
      state.wip.push({ seq: event.seq, ts: event.ts, taskId: event.taskId, agentId: event.agentId, sha: event.sha, pushed: event.pushed });
      return;
    case "attempt_pruned":
    case "worktree_restored": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      const pruned = event.type === "attempt_pruned";
      task.pruned = pruned ? { seq: event.seq, ts: event.ts, worktree: event.worktree, branch: event.branch, branchSha: event.branchSha, wipSha: event.wipSha, bytes: event.bytes, ...(event.reason ? { reason: event.reason } : {}) } : undefined;
      task.rev++;
      for (const id of task.agentIds) {
        const agent = state.agents[id];
        if (!agent || agent.worktree === undefined) continue;
        agent.worktreePruned = pruned || undefined;
        agent.rev++;
      }
      return;
    }
    case "branch_pruned": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      task.branchPruned = { seq: event.seq, ts: event.ts, sha: event.sha };
      task.rev++;
      return;
    }
    case "worktree_cleaned": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      task.worktreeCleaned = { seq: event.seq, ts: event.ts, bytes: event.bytes };
      task.rev++;
      return;
    }
    case "run_started":
      state.runId = event.runId;
      state.goal = event.goal;
      state.title = event.title;
      state.repo = event.repo;
      state.baseSha = event.baseSha;
      state.integrationBranch = event.integrationBranch;
      state.startedAt = event.ts;
      state.sessionStartedAt = event.ts;
      state.budget = event.budget;
      state.baseBranch = event.baseBranch;
      state.settings = { subagents: event.subagents, limits: event.limits ?? {}, solo: event.solo ?? false, workerPool: event.workerPool };
      state.autonomy = event.autonomy ?? "ask";
      state.integrationGates.mode = event.mergeMode ?? "gated";
      if (event.checkSchedule) state.integrationGates.schedule = event.checkSchedule;
      state.status = "running";
      state.userActions.push({ kind: "launch", seq: event.seq, ts: event.ts, actor: event.launch });
      return;
    case "run_resumed": {
      state.status = "running";
      if (event.autonomy) state.autonomy = event.autonomy;
      if (event.mergeMode) state.integrationGates.mode = event.mergeMode;
      if (event.checkSchedule) state.integrationGates.schedule = event.checkSchedule;
      state.sessionStartedAt = event.ts;
      state.endedAt = undefined;
      state.finishReason = undefined;
      const orchestrator = Object.values(state.agents).find((agent) => agent.role === "orchestrator");
      if (orchestrator && orchestrator.status !== "running") reviveAgent(state, orchestrator);
      state.resumes.push({ seq: event.seq, ts: event.ts, interrupted: event.interruptedAgents.length, orphans: event.orphans?.length ?? 0 });
      state.userActions.push({ kind: "resume", seq: event.seq, ts: event.ts, actor: event.launch });
      for (const id of event.interruptedAgents) {
        const agent = state.agents[id];
        if (agent && agent.status === "running") finishAgent(state, agent, "interrupted", event.ts);
      }
      return;
    }
    case "run_finished":
      state.status = event.status;
      state.finishReason = event.reason;
      state.endedAt = event.ts;
      if (state.sessionStartedAt) state.activeMs += elapsedMs(state.sessionStartedAt, event.ts);
      state.sessionStartedAt = undefined;
      return;
    case "agent_spawned": {
      const parent = event.parentId ? state.agents[event.parentId] : undefined;
      const agent: AgentNode = {
        id: event.agentId,
        parentId: event.parentId,
        role: event.role,
        backend: event.backend,
        model: event.model,
        title: event.title,
        taskId: event.taskId,
        status: "running",
        spawnedAt: event.ts,
        usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 },
        costUsd: 0,
        rolledUp: false,
        children: [],
        transcript: [],
        toolCalls: 0,
        files: [],
        brief: event.brief,
        memoryGiven: [],
        memoryAdded: [],
        worktree: event.worktree,
        branch: event.branch,
        ...(event.managed ? { managed: true } : {}),
        flows: { spawned: event.seq },
        depth: parent ? parent.depth + 1 : 0,
        rev: 1,
      };
      state.agents[agent.id] = agent;
      state.agentOrder.push(agent.id);
      if (parent && !parent.children.includes(agent.id)) {
        parent.children.push(agent.id);
        parent.rev++;
      }
      if (event.taskId) {
        const task = state.tasks[event.taskId];
        if (task && !task.agentIds.includes(agent.id)) {
          task.agentIds.push(agent.id);
          task.rev++;
        }
        const escalation = task?.escalations?.at(-1);
        if (agent.role === "worker" && escalation && task?.runner?.backend === agent.backend && task.runner.model === agent.model) agent.escalatedFrom = escalation.from;
      }
      state.totals.spawned++;
      state.totals.active++;
      return;
    }
    case "agent_status": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      if (event.status !== "running" && agent.status === "running") {
        finishAgent(state, agent, event.status, event.ts);
      } else if (event.status === "running" && agent.status !== "running") {
        agent.status = "running";
        agent.finishedAt = undefined;
        state.totals.active++;
      } else {
        if (agent.status === "done" && event.status !== "done") state.totals.done = Math.max(0, state.totals.done - 1);
        agent.status = event.status;
      }
      if (event.activity !== undefined) agent.activity = event.activity;
      agent.rev++;
      return;
    }
    case "agent_activity": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.activity = event.activity;
      agent.rev++;
      return;
    }
    case "agent_progress": {
      const agent = state.agents[event.agentId];
      if (!agent || agent.status !== "running") return;
      agent.progress = { phase: event.phase, tool: event.tool, since: event.since, activeAt: event.activeAt, outputTokens: event.outputTokens };
      agent.rev++;
      return;
    }
    case "message": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      pushTranscript(agent, { kind: "message", seq: event.seq, ts: event.ts, role: event.role, text: event.text });
      if (event.role === "assistant") {
        acknowledgeSteers(state, event.agentId, event.ts);
        agent.progress = undefined;
      }
      agent.rev++;
      return;
    }
    case "tool_call": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      pushTranscript(agent, {
        kind: "tool",
        seq: event.seq,
        ts: event.ts,
        callId: event.callId,
        name: event.name,
        input: event.input,
      });
      agent.toolCalls++;
      agent.progress = undefined;
      if (event.callId) agent.openTools = { ...agent.openTools, [event.callId]: { ts: event.ts, name: `${event.name} ${event.input}`.slice(0, 120) } };
      agent.activity = `${event.name} ${event.input}`.slice(0, 120);
      if (event.files) addFiles(agent, event.files);
      state.totals.toolCalls++;
      acknowledgeSteers(state, event.agentId, event.ts);
      agent.rev++;
      return;
    }
    case "tool_result": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      if (agent.openTools?.[event.callId]) {
        const { [event.callId]: _closed, ...open } = agent.openTools;
        agent.openTools = Object.keys(open).length > 0 ? open : undefined;
      }
      for (let i = agent.transcript.length - 1; i >= 0; i--) {
        const item = agent.transcript[i];
        if (item && item.kind === "tool" && item.callId === event.callId) {
          item.output = event.output;
          item.ok = event.ok;
          break;
        }
      }
      agent.rev++;
      return;
    }
    case "fork_base_ready":
    case "fork_base_failed": {
      const cost = event.costUsd ?? 0;
      if (event.usage) {
        state.totals.usage.inputTokens += event.usage.inputTokens;
        state.totals.usage.outputTokens += event.usage.outputTokens;
        state.totals.usage.cachedInputTokens += event.usage.cachedInputTokens;
        if (event.usage.cacheWriteInputTokens) state.totals.usage.cacheWriteInputTokens = (state.totals.usage.cacheWriteInputTokens ?? 0) + event.usage.cacheWriteInputTokens;
      }
      state.totals.costUsd += cost;
      state.totals.forkBaseUsd += cost;
      if (event.type === "fork_base_failed") return;
      state.totals.forkBases++;
      if (event.estimated) state.totals.costEstimated = true;
      state.sessionUsage[event.sessionId] = { ...event.usage, costUsd: cost, estimatedUsd: 0, settled: settledSnapshot({ ...event.usage, costUsd: cost }) };
      state.forkBases[event.key] = { key: event.key, backend: event.backend, model: event.model, sessionId: event.sessionId, sharedHash: event.sharedHash, readyAt: event.ts, costUsd: cost };
      return;
    }
    case "usage_estimate": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      const delta = event.costUsd - (agent.pendingCostUsd ?? 0);
      agent.pendingCostUsd = event.costUsd;
      agent.costUsd += delta;
      agent.costEstimated = true;
      state.totals.costUsd += delta;
      state.totals.costEstimated = true;
      agent.rev++;
      return;
    }
    case "usage": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      if (event.contextTokens !== undefined && !event.rolledUp) {
        agent.contextTokens = event.contextTokens;
        agent.maxContextTokens = Math.max(agent.maxContextTokens ?? 0, event.contextTokens);
      }
      if (agent.pendingCostUsd) {
        agent.costUsd -= agent.pendingCostUsd;
        state.totals.costUsd -= agent.pendingCostUsd;
        agent.pendingCostUsd = undefined;
      }
      const fallback = event.costUsd === undefined && !event.rolledUp ? priceUsage(event.usage, findPricing(DEFAULT_PRICING, event.model)) : undefined;
      const logged = event.costUsd ?? fallback ?? 0;
      const estimated = event.estimated === true || fallback !== undefined;
      const session = event.rolledUp ? undefined : (event.sessionId ?? (LEGACY_SESSION_BACKENDS.has(agent.backend) ? agent.sessionId : undefined));
      const counted = session ? (state.sessionUsage[session] ??= { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0, estimatedUsd: 0 }) : undefined;
      let usage = event.usage;
      let cost = logged;
      let settles = !estimated;
      if (counted && session && !event.sessionId) {
        const corrected = correctLegacyUsage(state, agent, counted, event.usage, logged, estimated, event.model);
        usage = corrected.usage;
        cost = corrected.cost;
        settles = corrected.settles;
        if (Math.abs(logged - cost) > 1e-9) {
          agent.costCorrectionUsd = (agent.costCorrectionUsd ?? 0) + logged - cost;
          state.totals.costCorrectionUsd += logged - cost;
        }
      }
      agent.usage.inputTokens += usage.inputTokens;
      agent.usage.outputTokens += usage.outputTokens;
      agent.usage.cachedInputTokens += usage.cachedInputTokens;
      if (usage.cacheWriteInputTokens) agent.usage.cacheWriteInputTokens = (agent.usage.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
      if (!agent.firstRequest && !event.rolledUp && event.contextTokens !== undefined && usage.inputTokens > 0) {
        agent.firstRequest = { inputTokens: usage.inputTokens, cachedInputTokens: usage.cachedInputTokens, cacheWriteInputTokens: usage.cacheWriteInputTokens ?? 0, ...(cost ? { costUsd: cost } : {}) };
        state.totals.coldStarts++;
        state.totals.coldStartUsd += cost;
      }
      const unpriced = !event.rolledUp && event.costUsd === undefined && fallback === undefined && event.usage.inputTokens + event.usage.outputTokens > 0;
      agent.costUsd += cost;
      if (estimated) agent.costEstimated = true;
      else if (event.costUsd !== undefined && !event.rolledUp) agent.costReported = true;
      if (unpriced) agent.costUnpriced = true;
      agent.rolledUp = event.rolledUp ?? false;
      if (counted) {
        counted.inputTokens += usage.inputTokens;
        counted.outputTokens += usage.outputTokens;
        counted.cachedInputTokens += usage.cachedInputTokens;
        if (usage.cacheWriteInputTokens) counted.cacheWriteInputTokens = (counted.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
        counted.costUsd += cost;
        // A backend-reported cost settles the session's estimates (see orchestrator/session-usage.ts).
        counted.estimatedUsd = settles ? 0 : counted.estimatedUsd + cost;
        if (event.settled) counted.settled = settledSnapshot(counted);
      }
      if (!event.rolledUp) {
        state.totals.usage.inputTokens += usage.inputTokens;
        state.totals.usage.outputTokens += usage.outputTokens;
        state.totals.usage.cachedInputTokens += usage.cachedInputTokens;
        if (usage.cacheWriteInputTokens) state.totals.usage.cacheWriteInputTokens = (state.totals.usage.cacheWriteInputTokens ?? 0) + usage.cacheWriteInputTokens;
        state.totals.costUsd += cost;
        if (estimated) state.totals.costEstimated = true;
        if (unpriced) state.totals.costUnpriced = true;
      }
      if (session && reportsSessionTotal(agent, event)) dropUnconfirmedEstimates(state, session, agent.id);
      agent.rev++;
      return;
    }
    case "agent_finished": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      // The watchdog stops a silent agent through the same abort as a deliberate stop.
      const status = agent.hung && event.status === "cancelled" ? "failed" : event.status;
      agent.openTools = undefined;
      if (agent.status === "running") finishAgent(state, agent, status, event.ts);
      else agent.status = status;
      if (event.summary) agent.summary = event.summary;
      else if (status !== event.status) agent.summary = "Stopped by the watchdog: no output for too long";
      if (event.status === "done" && agent.role !== "orchestrator") agent.flows.returned = event.seq;
      agent.activity = undefined;
      agent.rev++;
      relabelCutOffChildren(state, agent, event.ts);
      return;
    }
    case "user_steer": {
      if (state.steers.some((steer) => steer.steerId === event.steerId)) return;
      state.steers.push({
        steerId: event.steerId,
        seq: event.seq,
        ts: event.ts,
        agentId: event.agentId,
        text: event.text,
        interrupt: event.interrupt === true,
        source: event.source,
        status: "queued",
        ...(event.task ? { task: event.task } : {}),
        ...(event.by ? { by: event.by } : {}),
      });
      const agent = state.agents[event.agentId];
      if (agent) {
        pushTranscript(agent, { kind: "steer", seq: event.seq, ts: event.ts, steerId: event.steerId, text: event.text });
        agent.rev++;
      }
      return;
    }
    case "human_message_posted":
    case "human_message_acked":
      applyHumanMessageEvent((state.humanMessages ??= []), event);
      return;
    case "resource_request_filed":
    case "resource_request_resolved":
      applyResourceRequestEvent((state.resourceRequests ??= []), event);
      return;
    case "steer_delivered": {
      const steer = state.steers.find((item) => item.steerId === event.steerId);
      if (!steer || steer.status !== "queued") return;
      steer.status = "delivered";
      steer.deliveredTo = event.agentId;
      steer.method = event.method;
      steer.deliveredAt = event.ts;
      bumpAgent(state, steer.agentId);
      return;
    }
    case "steer_dropped": {
      const steer = state.steers.find((item) => item.steerId === event.steerId);
      if (!steer || steer.status !== "queued") return;
      steer.status = "dropped";
      steer.dropReason = event.reason;
      bumpAgent(state, steer.agentId);
      return;
    }
    case "subagent_cut_off":
      return;
    case "continuation_requested": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      if (event.reason === "cut_off" || event.reason === "unfinished") agent.continuations = event.continuation;
      pushTranscript(agent, { kind: "message", seq: event.seq, ts: event.ts, role: "user", text: event.message });
      agent.rev++;
      (state.continuations ??= []).push({ seq: event.seq, ts: event.ts, agentId: event.agentId, reason: event.reason, message: event.message });
      return;
    }
    case "continuation_ended":
      return;
    case "task_created":
      createTask(state, event.task, event.ts);
      return;
    case "task_added":
      createTask(state, { ...event.task, request: event.steerId }, event.ts);
      state.priority = [event.task.id, ...state.priority.filter((id) => id !== event.task.id)];
      return;
    case "task_status": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      if (task.status !== event.status) task.statusAt = event.ts;
      task.status = event.status;
      task.reason = event.reason;
      task.notBefore = event.notBefore;
      if (event.attempt !== undefined) task.attempt = event.attempt;
      if (event.status === "running" && !task.startedAt) task.startedAt = event.ts;
      if (event.status === "done" || event.status === "failed" || event.status === "cancelled") task.finishedAt = event.ts;
      if (event.status === "queued" || event.status === "done" || event.status === "cancelled") {
        for (const blocker of state.blockers) if (blocker.taskId === task.spec.id) blocker.resolved = true;
      }
      task.rev++;
      return;
    }
    case "conflict_retry_started": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      task.conflictRetry = { attempt: event.attempt, count: event.retry, open: true, files: event.conflictFiles, ...(event.waitsFor ? { waitsFor: event.waitsFor } : {}) };
      task.rev++;
      return;
    }
    case "conflict_retry_result": {
      const task = state.tasks[event.taskId];
      if (!task?.conflictRetry) return;
      task.conflictRetry = { ...task.conflictRetry, open: false, outcome: event.outcome };
      task.rev++;
      return;
    }
    case "conflict_loop": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      if (task.conflictRetry?.open) task.conflictRetry = { ...task.conflictRetry, waitsFor: event.waitsFor };
      task.rev++;
      return;
    }
    case "merge_needs_attention": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      task.needsAttention = { seq: event.seq, origin: event.origin, history: event.history };
      task.rev++;
      return;
    }
    case "derived_resolved":
      return;
    case "task_escalated": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      task.runner = { ...event.to };
      (task.escalations ??= []).push({ from: event.from, to: `${event.to.backend}:${event.to.model}`, attempt: event.attempt, reason: event.reason, ts: event.ts });
      task.rev++;
      return;
    }
    case "plan_revised": {
      answerFailedCheck(state.integrationGates, event);
      if (event.tasks) {
        for (const spec of event.tasks) createTask(state, spec, event.ts);
        for (const item of event.unblocked ?? []) {
          const task = state.tasks[item.taskId];
          if (!task) continue;
          task.spec = dropDependencies(task.spec, item.removed);
          task.rev++;
        }
        for (const id of event.cancelled) {
          const task = state.tasks[id];
          if (!task) continue;
          task.status = "cancelled";
          task.reason = `cancelled by ${event.agentId}`;
          task.finishedAt = event.ts;
          task.rev++;
        }
      }
      state.planRevision = event.revision;
      state.lastPlanSeq = event.seq;
      if (event.title?.trim()) state.plannerTitle = event.title.trim();
      state.plans.push({
        revision: event.revision,
        seq: event.seq,
        ts: event.ts,
        agentId: event.agentId,
        trigger: event.trigger,
        summary: event.summary,
        title: event.title,
        added: event.added,
        cancelled: event.cancelled,
        goalComplete: event.goalComplete,
        ...(event.feedback?.length ? { feedback: event.feedback } : {}),
        ...(event.forwards?.length ? { forwards: event.forwards.map((forward) => forward.steerId) } : {}),
        ...(event.mail?.length ? { mail: event.mail } : {}),
        ...(event.prioritize?.length ? { prioritized: event.prioritize } : {}),
        ...(event.accepted?.length ? { accepted: event.accepted } : {}),
        ...(event.compactedDecisions ? { compactedDecisions: event.compactedDecisions } : {}),
        ...(event.unblocked?.length ? { unblocked: event.unblocked } : {}),
        ...(event.shape ? { shape: event.shape } : {}),
        ...(event.briefs ? { briefs: event.briefs } : {}),
        ...(event.critic ? { critic: event.critic } : {}),
        ...(event.reconciled?.length ? { reconciled: event.reconciled } : {}),
        ...(event.stopping?.length ? { stopping: event.stopping } : {}),
      });
      state.waitingForUser = event.waitForUser ?? false;
      state.finishWhenDone = event.finishWhenDone ?? false;
      if (event.run) {
        for (const [key, value] of Object.entries(event.run)) {
          if (value === null) delete state.runChoices[key as keyof RunChoices];
          else if (value !== undefined) Object.assign(state.runChoices, { [key]: value });
        }
      }
      for (const choice of event.choices ?? []) state.choices.push({ ...choice, revision: event.revision });
      state.goalComplete = event.goalComplete;
      if (event.prioritize?.length) state.priority = [...event.prioritize, ...state.priority.filter((id) => !event.prioritize?.includes(id))];
      for (const id of event.mail ?? []) {
        const index = state.coordination?.messageIndex[id];
        const message = index === undefined ? undefined : state.coordination?.messages[index];
        if (message) message.handled = { revision: event.revision, agentId: event.agentId };
      }
      const forwardIds = (event.forwards ?? []).map((forward) => forward.steerId);
      for (const id of event.feedback ?? []) {
        const steer = state.steers.find((item) => item.steerId === id);
        if (!steer) continue;
        steer.handled = { revision: event.revision, agentId: event.agentId, forwards: forwardIds };
        if (steer.status !== "queued") continue;
        Object.assign(steer, { status: "acknowledged", deliveredTo: event.agentId, method: "brief", deliveredAt: event.ts, acknowledgedAt: event.ts });
      }
      for (const forward of event.forwards ?? []) {
        if (state.steers.some((steer) => steer.steerId === forward.steerId)) continue;
        state.steers.push({
          steerId: forward.steerId,
          seq: event.seq,
          ts: event.ts,
          agentId: forward.agentId,
          text: forward.text,
          interrupt: false,
          source: "planner",
          status: "queued",
          from: event.agentId,
          inReplyTo: event.feedback,
        });
        const target = state.agents[forward.agentId];
        if (target) {
          pushTranscript(target, { kind: "steer", seq: event.seq, ts: event.ts, steerId: forward.steerId, text: forward.text });
          target.rev++;
        }
      }
      const planner = state.agents[event.agentId];
      if (planner) {
        planner.planResult = { added: event.added, cancelled: event.cancelled, goalComplete: event.goalComplete };
        planner.flows.returned = event.seq;
        planner.rev++;
      }
      return;
    }
    case "memory_read": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.memoryGiven = event.slices;
      agent.flows.memoryRead = event.seq;
      agent.rev++;
      return;
    }
    case "memory_write": {
      const entry: MemoryEntry = {
        seq: event.seq,
        ts: event.ts,
        agentId: event.agentId,
        kind: event.kind,
        file: event.file,
        text: event.text,
        taskId: event.taskId,
      };
      state.memory.push(entry);
      if (event.kind === "question" || event.kind === "note") recordAsk(state, event);
      if (event.kind === "operator") state.operatorItems.push({ ...noteFields(event), ref: `o${event.seq}` });
      if (event.defaultFor) {
        const question = state.questions.find((item) => item.ref === event.defaultFor);
        if (question && !question.defaultTaken) question.defaultTaken = { seq: event.seq, ts: event.ts, option: question.ask.recommended };
      }
      if (event.answerId) {
        const answer = state.answers.find((item) => item.answerId === event.answerId);
        if (answer) answer.recorded = true;
      }
      const agent = state.agents[event.agentId];
      if (agent) {
        agent.memoryAdded.push(entry);
        agent.flows.memoryWrite = event.seq;
        agent.rev++;
      }
      return;
    }
    case "user_answer":
      applyAnswer(state, event);
      return;
    case "handoff": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.handoff = { kind: event.kind, content: event.content };
      agent.flows.returned = event.seq;
      agent.rev++;
      return;
    }
    case "blocked":
      state.blockers.push({ taskId: event.taskId, agentId: event.agentId, reason: event.reason, ts: event.ts, resolved: false });
      return;
    case "gate_result":
    case "completion_gate":
      if (event.passed && event.tree && !event.reused && !event.skipped) state.gatePasses[gatePassKey(event.gate, event.tree)] = event.seq;
      return;
    case "integration_gate_started": {
      const check = integrationCheck(state.integrationGates, event.sha, event.merges, event.ts);
      check.reason = event.reason;
      check.gates = event.gates;
      check.fromMerges = state.integrationGates.lastGreenSha !== undefined ? state.integrationGates.lastGreenMerges : 0;
      delete state.integrationGates.starved;
      state.integrationGates.running = true;
      state.integrationGates.lastCheck = {
        sha: event.sha,
        merges: event.merges,
        reason: event.reason,
        startedAt: event.ts,
      };
      return;
    }
    case "integration_gate_result": {
      const gates = state.integrationGates;
      const record = integrationCheck(gates, event.sha, event.merges, event.ts);
      record.passed = event.passed;
      record.reason ??= event.reason;
      record.finishedAt = event.ts;
      record.durationMs = event.durationMs;
      if (event.gate !== undefined) record.gate = event.gate;
      if (event.detail !== undefined && !event.passed) {
        record.detail = detailTail(event.detail);
        const failing = failingTests(event.detail);
        if (failing !== undefined) record.failing = failing;
      }
      gates.running = false;
      const check = gates.lastCheck;
      gates.lastCheck = {
        sha: event.sha,
        merges: event.merges,
        reason: event.reason,
        startedAt: check?.sha === event.sha && check.startedAt ? check.startedAt : event.ts,
        passed: event.passed,
        ...(event.gate !== undefined ? { gate: event.gate } : {}),
        ...(event.detail !== undefined ? { detail: event.detail } : {}),
        finishedAt: event.ts,
      };
      if (event.passed) {
        gates.lastGreenSha = event.sha;
        gates.lastGreenAt = event.ts;
        gates.lastGreenMerges = event.merges;
        gates.failedInRow = 0;
        delete gates.lastFailure;
      } else {
        gates.failedInRow++;
        gates.lastFailure = { sha: event.sha, gate: event.gate ?? "a gate", at: event.ts };
      }
      return;
    }
    case "promoted": {
      const gates = state.integrationGates;
      if (event.landed) integrationCheck(gates, event.sha, event.merges, event.ts).promoted = true;
      gates.promotions++;
      gates.promoted = { sha: event.sha, merges: event.merges, at: event.ts, landed: event.landed, ...(event.branch ? { branch: event.branch } : {}), ...(event.detail ? { detail: event.detail } : {}) };
      return;
    }
    case "promotion_starved": {
      const gates = state.integrationGates;
      if (event.gate === "completion") return;
      if (event.phase === "paused") gates.starved = { gate: event.gate, name: event.name, since: gates.starved?.since ?? new Date(Date.parse(event.ts) - event.waitedMs).toISOString(), waitedMs: event.waitedMs };
      else delete gates.starved;
      return;
    }
    case "integration_bisect_result":
      state.integrationGates.lastBisect = {
        gate: event.gate,
        action: event.action,
        at: event.ts,
        candidates: event.candidates,
        tests: event.tests,
        ...(event.culpritSha !== undefined ? { culpritSha: event.culpritSha } : {}),
        ...(event.culpritTaskId !== undefined ? { culpritTaskId: event.culpritTaskId } : {}),
        ...(event.revertSha !== undefined ? { revertSha: event.revertSha } : {}),
      };
      return;
    case "handoff_sync_result": {
      const task = state.tasks[event.taskId];
      if (!task) return;
      const previous = task.handoff?.agentId === event.agentId ? task.handoff : undefined;
      task.handoff = { ...previous, agentId: event.agentId, sync: { outcome: event.outcome, base: event.base, ...(event.files ? { files: event.files } : {}), round: event.round, seq: event.seq } };
      task.rev++;
      return;
    }
    case "handoff_check_result": {
      if (event.passed && event.tree && !event.reused && !event.skipped) state.gatePasses[gatePassKey(event.gate, event.tree)] = event.seq;
      const task = state.tasks[event.taskId];
      if (!task) return;
      const previous = task.handoff?.agentId === event.agentId ? task.handoff : undefined;
      task.handoff = { ...previous, agentId: event.agentId, check: { gate: event.gate, ...(event.name ? { name: event.name } : {}), passed: event.passed, round: event.round, seq: event.seq } };
      task.rev++;
      return;
    }
    case "leftovers_committed":
      return;
    case "files_changed": {
      const agent = state.agents[event.agentId];
      if (!agent) return;
      agent.diffStat = { commits: event.commits, files: event.files };
      addFiles(
        agent,
        event.files.map((file) => file.path),
      );
      agent.rev++;
      return;
    }
    case "merge_started":
      state.merges.push({
        seq: event.seq,
        ts: event.ts,
        taskId: event.taskId,
        agentId: event.agentId,
        branch: event.branch,
        status: "merging",
        ...(event.into ? { into: event.into } : {}),
        ...(event.batch ? { batch: event.batch } : {}),
        branchSha: event.branchSha,
        baseSha: event.baseSha,
        files: event.files,
      });
      return;
    case "merge_batch_started": {
      (state.mergeBatches ??= []).push({
        seq: event.seq,
        ts: event.ts,
        batch: event.batch,
        members: event.members,
        baseSha: event.baseSha,
        files: event.files,
        dropped: (event.dropped ?? []).map((item) => item.taskId),
        status: "checking",
        landed: [],
        culprits: [],
      });
      return;
    }
    case "merge_batch_result": {
      (state.mergeBatches ??= []);
      let batchRecord = state.mergeBatches.findLast((item) => item.batch === event.batch);
      if (!batchRecord) {
        batchRecord = {
          seq: event.seq,
          ts: event.ts,
          batch: event.batch,
          members: [],
          baseSha: "",
          files: [],
          dropped: [],
          status: "checking",
          landed: [],
          culprits: [],
        };
        state.mergeBatches.push(batchRecord);
      }
      batchRecord.status = event.outcome;
      batchRecord.landed = event.landed;
      batchRecord.culprits = event.culprits;
      batchRecord.sha = event.sha;
      batchRecord.failedGate = event.failedGate;
      batchRecord.detail = event.detail;
      batchRecord.finishedSeq = event.seq;
      return;
    }
    case "merge_succeeded":
    case "merge_conflict":
    case "merge_skipped": {
      const record = finishMerge(state, event);
      if (event.type === "merge_succeeded" && !event.into) record.ordinal = ++state.integrationGates.merges;
      const hold = state.integrationGates.hold;
      if (hold) hold.held = hold.held.filter((id) => id !== event.taskId);
      const task = state.tasks[event.taskId];
      if (task && event.type === "merge_succeeded") {
        task.mergeSha = event.sha;
        task.mergeSeq = event.seq;
        task.rev++;
      }
      if (record.agentId) {
        const agent = state.agents[record.agentId];
        if (agent) agent.rev++;
      }
      return;
    }
    case "landed":
      state.landed = { branch: event.branch, fromSha: event.fromSha, toSha: event.toSha, ts: event.ts };
      return;
    case "merge": {
      state.merges.push({
        seq: event.seq,
        ts: event.ts,
        taskId: event.taskId,
        agentId: state.tasks[event.taskId]?.agentIds.at(-1),
        branch: event.branch,
        status: event.status,
        sha: event.sha,
        files: event.conflictFiles ?? [],
        detail: event.conflictFiles?.join(", "),
        finishedSeq: event.seq,
      });
      const task = state.tasks[event.taskId];
      if (task && event.sha) {
        task.mergeSha = event.sha;
        task.mergeSeq = event.seq;
        task.rev++;
      }
      return;
    }
    case "catalog": {
      const { type: _type, seq: _seq, ts: _ts, ...catalog } = event;
      state.catalog = catalog;
      return;
    }
    case "cap":
      state.caps.push({ kind: event.kind, used: event.used, limit: event.limit, agentId: event.agentId, ts: event.ts });
      return;
    case "checkpoint":
    case "budget":
      return;
    case "resource_status": {
      const { type: _type, seq: _seq, ...latest } = event;
      state.resources ??= { admissions: [], oomKills: [] };
      state.resources.latest = latest;
      if ((event.heavy?.waiting ?? 0) > 0) state.resources.heavyWaitingSince ??= event.ts;
      else delete state.resources.heavyWaitingSince;
      if ((event.gates?.waiting ?? 0) > 0) state.resources.gatesWaitingSince ??= event.ts;
      else delete state.resources.gatesWaitingSince;
      return;
    }
    case "resource_admission":
      state.resources ??= { admissions: [], oomKills: [] };
      state.resources.admissions.push({ seq: event.seq, ts: event.ts, level: event.level, previous: event.previous, paused: event.paused, reason: event.reason });
      if (state.resources.latest) state.resources.latest = { ...state.resources.latest, level: event.level };
      return;
    case "resource_oom_kill": {
      state.resources ??= { admissions: [], oomKills: [] };
      state.resources.oomKills.push({ seq: event.seq, ts: event.ts, count: event.count, processes: event.processes, agentId: event.agentId });
      const agent = event.agentId ? state.agents[event.agentId] : undefined;
      if (agent) {
        agent.oomKilled = true;
        agent.rev++;
      }
      return;
    }
    case "process_reaped": {
      state.resources ??= { admissions: [], oomKills: [] };
      const reaps = (state.resources.reaps ??= []);
      reaps.push({
        seq: event.seq,
        ts: event.ts,
        owner: event.owner,
        ...(event.agentId ? { agentId: event.agentId } : {}),
        ...(event.taskId ? { taskId: event.taskId } : {}),
        kind: event.kind,
        name: event.name,
        reason: event.reason,
        bytes: event.bytes,
        ...(event.limitBytes !== undefined ? { limitBytes: event.limitBytes } : {}),
        durationMs: event.durationMs,
        ...(event.limitMs !== undefined ? { limitMs: event.limitMs } : {}),
        ...(event.pressure ? { pressure: event.pressure } : {}),
        message: event.message,
        ...(event.signature ? { signature: event.signature, repeat: event.repeat } : {}),
      });
      if (reaps.length > RUNAWAY_REAPS_KEPT) reaps.splice(0, reaps.length - RUNAWAY_REAPS_KEPT);
      if (event.taskId) {
        const counts = (state.resources.taskReaps ??= {});
        counts[event.taskId] = (counts[event.taskId] ?? 0) + 1;
      }
      const commandKey = `${event.taskId ?? event.owner}:${event.name}`;
      const commands = (state.resources.commands ??= {});
      const command = (commands[commandKey] ??= { count: 0, peakBytes: 0, name: event.name, ...(event.taskId ? { taskId: event.taskId } : {}), lastReason: event.reason, lastAt: event.ts });
      command.count++;
      command.peakBytes = Math.max(command.peakBytes, event.bytes);
      command.lastReason = event.reason;
      command.lastAt = event.ts;
      if (event.signature) {
        const signatures = (state.resources.signatures ??= {});
        const entry = (signatures[event.signature] ??= { count: 0, peakBytes: 0, name: event.name, ...(event.taskId ? { taskId: event.taskId } : {}) });
        entry.count = Math.max(entry.count + 1, event.repeat ?? 0);
        entry.peakBytes = Math.max(entry.peakBytes, event.bytes);
      }
      return;
    }
    case "heavy_refused": {
      state.resources ??= { admissions: [], oomKills: [] };
      const signatures = (state.resources.signatures ??= {});
      const entry = (signatures[event.signature] ??= { count: event.reaps, peakBytes: event.peakBytes, name: event.name, ...(event.taskId ? { taskId: event.taskId } : {}) });
      entry.refused = (entry.refused ?? 0) + 1;
      const command = event.taskId ? state.resources.commands?.[`${event.taskId}:${event.name}`] : undefined;
      if (command) command.refused = (command.refused ?? 0) + 1;
      return;
    }
    case "concurrency_adjusted":
      state.resources ??= { admissions: [], oomKills: [] };
      state.resources.concurrency = { ...(event.to !== undefined ? { limit: event.to } : {}), reason: event.reason, ts: event.ts };
      return;
    case "promotion_classified": {
      const check = state.integrationGates.checks.findLast((item) => item.sha === event.sha);
      if (check) check.classified = { against: event.against, tests: event.tests, ...(event.skipped ? { skipped: event.skipped } : {}) };
      return;
    }
    case "fix_task_created": {
      createTask(state, event.task, event.ts);
      state.priority = [event.task.id, ...state.priority.filter((id) => id !== event.task.id)];
      const fixTasks = (state.integrationGates.fixTasks ??= {});
      for (const test of event.tests) fixTasks[test] = event.task.id;
      return;
    }
    case "queue_hold_started":
      state.integrationGates.hold = { since: event.ts, reason: event.reason, held: state.integrationGates.hold?.held ?? [] };
      return;
    case "queue_hold_ended":
      delete state.integrationGates.hold;
      return;
    case "merge_held": {
      const hold = state.integrationGates.hold;
      if (hold && !hold.held.includes(event.taskId)) hold.held.push(event.taskId);
      const task = state.tasks[event.taskId];
      if (task) task.rev++;
      return;
    }
    case "run_health": {
      const health = (state.health ??= { open: {}, history: [] });
      const finding: HealthFinding = { id: event.id, detector: event.detector, severity: event.severity, reason: event.reason, ts: event.ts, ...(event.since ? { since: event.since } : {}), ...(event.subject ? { subject: event.subject } : {}) };
      if (event.severity === "ok") {
        delete health.open[event.id];
        if (health.escalations) delete health.escalations[event.id];
      } else health.open[event.id] = finding;
      health.history.push(finding);
      if (health.history.length > HEALTH_HISTORY_KEPT) health.history.splice(0, health.history.length - HEALTH_HISTORY_KEPT);
      return;
    }
    case "health_escalated": {
      const escalations = ((state.health ??= { open: {}, history: [] }).escalations ??= {});
      const before = escalations[event.id];
      escalations[event.id] = { id: event.id, detector: event.detector, status: "escalated", passes: event.pass, acknowledged: before?.acknowledged ?? 0, escalatedAt: event.ts };
      return;
    }
    case "health_escalation_answered":
    case "health_escalation_unanswered":
    case "health_needs_human": {
      const escalation = state.health?.escalations?.[event.id];
      if (!escalation) return;
      escalation.decidedAt = event.ts;
      if (event.type === "health_needs_human") {
        escalation.status = "needs_human";
        escalation.detail = event.reason;
      } else if (event.type === "health_escalation_unanswered") {
        escalation.status = "unanswered";
        escalation.detail = event.reason;
        if (event.revision !== undefined) escalation.revision = event.revision;
      } else {
        escalation.action = event.action;
        escalation.plan = event.plan;
        escalation.detail = event.validation;
        escalation.revision = event.revision;
        // A failed check is followed by health_escalation_unanswered, which sets the status.
        if (event.valid) {
          escalation.status = event.action;
          if (event.action === "acknowledged") escalation.acknowledged++;
        }
      }
      return;
    }
    case "stop_requested":
      state.userActions.push({ kind: "stop", seq: event.seq, ts: event.ts, actor: event.by, immediate: event.immediate });
      return;
    case "message_read": {
      state.coordination ??= createCoordinationState();
      applyCoordinationEvent(state.coordination, event);
      // Older logs lack plan_revised.mail; the orchestrator only ever reads mail right after a planner pass.
      const index = state.coordination.messageIndex[event.messageId];
      const message = index === undefined ? undefined : state.coordination.messages[index];
      const plan = state.plans.at(-1);
      if (event.agentId === ORCHESTRATOR_ID && message && !message.handled && plan) message.handled = { revision: plan.revision, agentId: plan.agentId };
      return;
    }
    case "artifact":
    case "artifact_processed":
      state.artifacts ??= createArtifactState();
      applyArtifactEvent(state.artifacts, event);
      if (event.type === "artifact" && state.agents[event.agentId]) state.agents[event.agentId]!.rev++;
      return;
    case "message_sent":
    case "message_rejected":
    case "lease_claimed":
    case "lease_renewed":
    case "lease_released":
    case "lease_expired":
    case "lease_denied":
    case "commit_rejected":
      state.coordination ??= createCoordinationState();
      applyCoordinationEvent(state.coordination, event);
      return;
  }
}

/**
 * Folds one coordination event. Shared by RunState replay and the live coordinator, so the
 * coordinator's decisions and a replayed view can never disagree.
 */
/** A correction worth labelling: at least half a cent. */
export function costCorrected(correctionUsd: number | undefined): boolean {
  return Math.abs(correctionUsd ?? 0) >= 0.005;
}

/** Backends whose final usage report is a total for the whole session (verified for both). */
const LEGACY_SESSION_BACKENDS = new Set(["claude-code", "codex"]);

/**
 * A usage event that is a session total (the backend's final report), so it includes turns of
 * killed processes on that session. Logs before `settled` was recorded: a final report of a
 * session-total backend, which carries no context size, unlike per-message usage.
 */
function reportsSessionTotal(agent: AgentNode, event: Extract<RunEvent, { type: "usage" }>): boolean {
  if (event.rolledUp) return false;
  return event.settled === true || (LEGACY_SESSION_BACKENDS.has(agent.backend) && event.contextTokens === undefined);
}

/**
 * The session (or a session it was forked from) just reported its total, which covers the turns of
 * agents that ended before their own report: their live estimates are dropped, not counted twice.
 */
function dropUnconfirmedEstimates(state: RunState, sessionId: string, reporter: string): void {
  const seen = new Set<string>();
  for (let session: string | undefined = sessionId; session && !seen.has(session); session = state.sessionSources[session]) {
    seen.add(session);
    const waiting = state.unconfirmedEstimates[session];
    if (!waiting) continue;
    delete state.unconfirmedEstimates[session];
    for (const id of waiting) {
      const agent = state.agents[id];
      const pending = agent?.pendingCostUsd;
      if (!agent || !pending || id === reporter) continue;
      agent.costUsd -= pending;
      agent.costCorrectionUsd = (agent.costCorrectionUsd ?? 0) + pending;
      agent.pendingCostUsd = undefined;
      state.totals.costUsd -= pending;
      state.totals.costCorrectionUsd += pending;
      agent.rev++;
    }
  }
}

/**
 * Usage logged before Octoswarm counted it per session. Claude Code's final report was logged as
 * the session total minus what the same process had reported (so a resumed session repeated its
 * earlier turns) and live per-message estimates came on top; Codex logged each process's thread
 * total as is. Reconstructs the session total at each final report and counts only what is new,
 * with the backend's reported cost replacing the estimates, as the runner now does. Those Codex
 * totals were priced with a table at about half of OpenAI's list prices, so they are priced again
 * from DEFAULT_PRICING (their output also counted reasoning twice, which cannot be undone).
 */
function correctLegacyUsage(
  state: RunState,
  agent: AgentNode,
  counted: TokenUsage & { costUsd: number; estimatedUsd: number },
  usage: TokenUsage,
  logged: number,
  estimated: boolean,
  model: string | undefined,
): { usage: TokenUsage; cost: number; settles: boolean } {
  const { backend } = agent;
  const process = (state.legacyProcessUsage[agent.id] ??= { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, costUsd: 0 });
  const claudeFinal = backend === "claude-code" && !estimated;
  if (backend === "claude-code") {
    process.inputTokens += usage.inputTokens;
    process.outputTokens += usage.outputTokens;
    process.cachedInputTokens += usage.cachedInputTokens;
    if (claudeFinal) process.costUsd += logged;
    if (!claudeFinal) return { usage, cost: logged, settles: false };
  }
  const repriced = estimated ? priceUsage(usage, findPricing(DEFAULT_PRICING, model ?? agent.model)) : undefined;
  const total = backend === "claude-code" ? process : { ...usage, costUsd: repriced ?? logged };
  const delta = {
    inputTokens: Math.max(0, total.inputTokens - counted.inputTokens),
    outputTokens: Math.max(0, total.outputTokens - counted.outputTokens),
    cachedInputTokens: Math.max(0, total.cachedInputTokens - counted.cachedInputTokens),
  };
  const reported = counted.costUsd - counted.estimatedUsd;
  const cost = Math.max(0, total.costUsd - reported) - counted.estimatedUsd;
  return { usage: delta, cost, settles: true };
}

function bumpAgent(state: RunState, agentId: string): void {
  const agent = state.agents[agentId];
  if (agent) agent.rev++;
}

/** The receiving agent produced output after a message reached it: it has the message in context. */
function acknowledgeSteers(state: RunState, agentId: string, ts: string): void {
  for (const steer of state.steers) {
    if (steer.status !== "delivered" || steer.deliveredTo !== agentId) continue;
    steer.status = "acknowledged";
    steer.acknowledgedAt = ts;
    bumpAgent(state, steer.agentId);
  }
}

/** Steer messages addressed to an agent that have not reached it yet. */
export function queuedSteers(state: RunState, agentId?: string): SteerRecord[] {
  return state.steers.filter((steer) => steer.status === "queued" && (agentId === undefined || steer.agentId === agentId));
}

/** Worker models a task request may name: the run's pool, else the goal's list, else every model that passed its probe. Empty: any. */
export function requestableModels(state: RunState): string[] {
  const pool = state.settings.workerPool ?? [];
  if (pool.length > 0) return pool.map((entry) => `${entry.backend}:${entry.model}`);
  const listed = state.runChoices.workerModels ?? [];
  if (listed.length > 0) return listed;
  return (state.catalog?.backends ?? []).flatMap((backend) => backend.models.filter((model) => model.status === "ok").map((model) => `${backend.backend}:${model.model}`));
}

export interface AgentCounts {
  /** Every agent except the orchestrator. */
  total: number;
  planners: number;
  /** Workers and agents started with `spawn`: own worktree, gates, merge, crash recovery. */
  managed: number;
  /** Subagents running inside another agent's process. */
  inProcess: number;
}

/** One agent tree; "managed" and "in-process" are kinds within it, not separate trees. */
export function agentCounts(state: Pick<RunState, "agents">): AgentCounts {
  const counts: AgentCounts = { total: 0, planners: 0, managed: 0, inProcess: 0 };
  for (const agent of Object.values(state.agents)) {
    if (agent.role === "orchestrator") continue;
    counts.total++;
    if (agent.role === "planner") counts.planners++;
    else if (agent.role === "subagent") counts.inProcess++;
    else counts.managed++;
  }
  return counts;
}

export function applyCoordinationEvent(coord: CoordinationState, event: CoordinationEvent): void {
  coord.rev++;
  switch (event.type) {
    case "message_sent": {
      if (coord.messageIndex[event.messageId] !== undefined) return;
      coord.messageIndex[event.messageId] = coord.messages.length;
      coord.messages.push({
        id: event.messageId,
        seq: event.seq,
        ts: event.ts,
        from: event.from,
        to: event.to,
        delivery: event.delivery,
        recipients: event.recipients,
        subject: event.subject,
        body: event.body,
        threadKey: event.threadKey,
        readBy: {},
        ...(event.addressedAs ? { addressedAs: event.addressedAs, resolvedVia: event.resolvedVia } : {}),
      });
      for (const recipient of event.recipients) (coord.unread[recipient] ??= []).push(event.messageId);
      return;
    }
    case "message_read": {
      const index = coord.messageIndex[event.messageId];
      const message = index === undefined ? undefined : coord.messages[index];
      if (message) message.readBy[event.agentId] = { seq: event.seq, ts: event.ts, ...(event.reader ? { reader: event.reader } : {}) };
      const unread = coord.unread[event.agentId];
      if (unread) {
        const at = unread.indexOf(event.messageId);
        if (at >= 0) unread.splice(at, 1);
      }
      return;
    }
    case "message_rejected":
      (coord.rejected ??= []).push({ seq: event.seq, ts: event.ts, from: event.from, to: event.to, subject: event.subject, reason: event.reason, ...(event.candidates ? { candidates: event.candidates } : {}) });
      return;
    case "lease_claimed":
      coord.leases[event.leaseId] = {
        id: event.leaseId,
        agentId: event.agentId,
        sessionId: event.sessionId,
        target: event.target,
        kind: event.kind,
        exclusive: event.exclusive,
        ttlSeconds: event.ttlSeconds,
        claimedSeq: event.seq,
        claimedAt: event.ts,
        expiresAt: event.expiresAt,
        status: "active",
        renewals: [],
      };
      coord.leaseOrder.push(event.leaseId);
      return;
    case "lease_renewed": {
      const lease = coord.leases[event.leaseId];
      if (!lease || lease.status !== "active") return;
      lease.expiresAt = event.expiresAt;
      lease.renewals.push({ seq: event.seq, ts: event.ts, expiresAt: event.expiresAt, by: event.by });
      return;
    }
    case "lease_released":
    case "lease_expired": {
      const lease = coord.leases[event.leaseId];
      if (!lease || lease.status !== "active") return;
      lease.status = event.type === "lease_released" ? "released" : "expired";
      lease.endedSeq = event.seq;
      lease.endedAt = event.ts;
      if (event.type === "lease_released") lease.releaseReason = event.reason;
      return;
    }
    case "lease_denied":
      coord.denials.push({
        seq: event.seq,
        ts: event.ts,
        agentId: event.agentId,
        operation: event.operation,
        target: event.target,
        kind: event.kind,
        exclusive: event.exclusive,
        leaseId: event.leaseId,
        reason: event.reason,
        conflicts: event.conflicts,
      });
      return;
    case "commit_rejected":
      coord.commitRejections.push({
        seq: event.seq,
        ts: event.ts,
        agentId: event.agentId,
        taskId: event.taskId,
        paths: event.paths,
        conflicts: event.conflicts,
      });
      return;
  }
}

/** Leases still active in the folded state (expiry is applied only by lease_expired events). */
export function activeLeases(coord: CoordinationState): LeaseRecord[] {
  return coord.leaseOrder.map((id) => coord.leases[id]).filter((lease): lease is LeaseRecord => lease?.status === "active");
}

/** Messages grouped by thread key, in first-message order. */
export function messageThreads(coord: CoordinationState): { threadKey: string; messages: CoordinationMessage[] }[] {
  const threads = new Map<string, CoordinationMessage[]>();
  for (const message of coord.messages) {
    const list = threads.get(message.threadKey);
    if (list) list.push(message);
    else threads.set(message.threadKey, [message]);
  }
  return [...threads].map(([threadKey, messages]) => ({ threadKey, messages }));
}

/** What an answer can do now: requeue and cancel apply only to a task that is still blocked. */
export function effectiveAction(state: RunState, taskId: string | undefined, requested: AnswerAction): AnswerAction {
  if (requested === "note" || !taskId) return "note";
  return state.tasks[taskId]?.status === "blocked" ? requested : "note";
}

function applyAnswer(state: RunState, event: Extract<RunEvent, { type: "user_answer" }>): void {
  if (state.answers.some((item) => item.answerId === event.answerId)) return;
  state.answers.push({
    seq: event.seq,
    ts: event.ts,
    answerId: event.answerId,
    taskId: event.taskId,
    questionRef: event.questionRef,
    text: event.text,
    option: event.option,
    action: event.action,
    requested: event.requested,
    source: event.source,
    ...(event.reason ? { reason: event.reason } : {}),
    ...(event.agentId ? { agentId: event.agentId } : {}),
    recorded: false,
  });
  const by = event.source === "planner" ? "the planner" : "the user";
  state.waitingForUser = false;
  for (const question of state.questions) {
    if (question.answerId) continue;
    // An answer to one decision settles only that one; an answer to a blocked task settles its note's decisions.
    const targeted = event.questionRef ? question.ref === event.questionRef : event.taskId !== undefined && question.taskId === event.taskId;
    if (targeted) question.answerId = event.answerId;
  }
  const task = event.taskId ? state.tasks[event.taskId] : undefined;
  if (!task) return;
  for (const blocker of state.blockers) if (blocker.taskId === task.spec.id) blocker.resolved = true;
  if (task.status === "blocked" && event.action === "requeue") {
    task.status = "queued";
    task.reason = `answered by ${by}`;
    task.notBefore = undefined;
    // An answer is new information, so the task gets its full set of attempts again.
    task.attempt = 0;
  } else if (task.status === "blocked" && event.action === "cancel") {
    task.status = "cancelled";
    task.reason = `cancelled by ${by}`;
    task.finishedAt = event.ts;
  }
  task.rev++;
}

/** Blocked tasks, in plan order. */
export function blockedTasks(state: RunState): TaskNode[] {
  return state.taskOrder.map((id) => state.tasks[id]).filter((task): task is TaskNode => task?.status === "blocked");
}

/** A memory_write of kind question or note: a decision, or a note. Older logs wrote both as "question". */
function recordAsk(state: RunState, event: Extract<RunEvent, { type: "memory_write" }>): void {
  const body = stripProvenance(event.text);
  const ask = event.kind === "note" ? undefined : (event.decision ?? ("decision" in classifyLegacy(body) ? { question: body, options: [] } : undefined));
  if (ask) {
    state.questions.push({ seq: event.seq, ts: event.ts, agentId: event.agentId, taskId: event.taskId, ref: `q${event.seq}`, text: event.text, ask });
    return;
  }
  state.notes.push({ ...noteFields(event), ref: `n${event.seq}` });
}

/** A note-like memory line: its text without the "[source]" prefix, and that source. */
function noteFields(event: Extract<RunEvent, { type: "memory_write" }>): Omit<RunNote, "ref"> {
  const source = /^\[([^\]]+)\]/.exec(event.text)?.[1] ?? event.taskId ?? "";
  return { seq: event.seq, ts: event.ts, agentId: event.agentId, taskId: event.taskId, text: stripProvenance(event.text), source };
}

/** Decisions nobody answered yet, including ones whose default is in effect. Those from a blocked task's note are listed with the task. */
export function unansweredDecisions(state: RunState): Question[] {
  return state.questions.filter((question) => !question.answerId && !(question.taskId && state.tasks[question.taskId]?.status === "blocked"));
}

/** Decisions still waiting: unanswered, and the planner has not gone ahead with the default yet. */
export function openDecisions(state: RunState): Question[] {
  return unansweredDecisions(state).filter((question) => !question.defaultTaken);
}

/**
 * Blocked tasks plus decisions still waiting: what the run needs from the user. Notes never count.
 * Under full autonomy nothing does: the planner settles both, and operator items never block.
 */
export function needsYouCount(state: RunState): number {
  if (state.autonomy === "full") return 0;
  return blockedTasks(state).length + openDecisions(state).length;
}

/** The Needs-you (or, under full autonomy, Decisions) view has something to show. */
export function needsViewAvailable(state: RunState): boolean {
  return state.notes.length > 0 || state.operatorItems.length > 0 || unansweredDecisions(state).length > 0 || state.answers.some((answer) => answer.source === "planner");
}

/**
 * What agents decided in the user's place under full autonomy, newest first: the planner's answers
 * to their questions and blocked tasks, and the recommended options it went ahead with.
 */
export function decisionsMade(state: RunState): { ref: string; seq: number; ts: string; question: string; choice: string; reason?: string; taskId?: string; by: string }[] {
  const made: ReturnType<typeof decisionsMade> = [];
  for (const answer of state.answers) {
    if (answer.source !== "planner") continue;
    const question = answer.questionRef ? state.questions.find((item) => item.ref === answer.questionRef) : undefined;
    made.push({
      ref: answer.questionRef ?? answer.taskId ?? answer.answerId,
      seq: answer.seq,
      ts: answer.ts,
      question: question?.ask.question ?? `Blocked task ${answer.taskId}`,
      choice: answer.text,
      reason: answer.reason,
      taskId: answer.taskId,
      by: answer.agentId ?? "planner",
    });
  }
  for (const question of state.questions) {
    if (!question.defaultTaken || question.answerId) continue;
    const option = question.ask.options.find((item) => item.key === question.defaultTaken?.option);
    made.push({
      ref: question.ref,
      seq: question.defaultTaken.seq,
      ts: question.defaultTaken.ts,
      question: question.ask.question,
      choice: option ? `${option.key}) ${option.text}` : "went ahead without one",
      reason: question.ask.reason ? `recommended: ${question.ask.reason}` : "the recommended option",
      taskId: question.taskId,
      by: "planner",
    });
  }
  return made.sort((a, b) => b.seq - a.seq);
}

export function decisionsForTask(state: RunState, taskId: string): Question[] {
  return state.questions.filter((question) => question.taskId === taskId);
}

export function notesForTask(state: RunState, taskId: string): RunNote[] {
  return state.notes.filter((note) => note.taskId === taskId);
}

export function answersForTask(state: RunState, taskId: string): UserAnswer[] {
  return state.answers.filter((answer) => answer.taskId === taskId);
}

/** Answers the planner has not seen yet. Its own answers (full autonomy) are not news to it. */
export function answersSincePlan(state: RunState): UserAnswer[] {
  return state.answers.filter((answer) => answer.seq > state.lastPlanSeq && answer.source !== "planner");
}

/** The BLOCKED.md note of the task's most recent blocked attempt. */
export function blockedNote(state: RunState, taskId: string): { agentId: string; content: string } | undefined {
  const ids = state.tasks[taskId]?.agentIds ?? [];
  for (let index = ids.length - 1; index >= 0; index--) {
    const agent = state.agents[ids[index] as string];
    if (agent?.handoff?.kind === "blocked") return { agentId: agent.id, content: agent.handoff.content };
  }
  return undefined;
}

type MergeOutcomeEvent = Extract<RunEvent, { type: "merge_succeeded" | "merge_conflict" | "merge_skipped" }>;

/** Completes the open merge record for the task, or adds one when the start was not logged. */
function finishMerge(state: RunState, event: MergeOutcomeEvent): MergeRecord {
  let record = state.merges.findLast((item) => item.taskId === event.taskId && item.status === "merging");
  if (!record) {
    record = { seq: event.seq, ts: event.ts, taskId: event.taskId, files: [], status: "merging" };
    state.merges.push(record);
  }
  record.agentId ??= event.agentId;
  record.branch = event.branch;
  if (event.into) record.into ??= event.into;
  record.branchSha = event.branchSha;
  record.baseSha = event.baseSha;
  record.finishedSeq = event.seq;
  if (event.batch) record.batch ??= event.batch;
  if (event.type === "merge_succeeded") {
    record.status = "merged";
    record.sha = event.sha;
    record.files = event.files;
    record.commits = event.commits;
  } else if (event.type === "merge_conflict") {
    record.status = "conflict";
    record.detail = event.conflictFiles.join(", ");
    record.conflictFiles = event.conflictFiles;
  } else {
    record.status = "skipped";
    record.detail = event.reason;
  }
  return record;
}

/** Undoes `finishAgent` for an agent that runs again: the orchestrator of a resumed run. */
function reviveAgent(state: RunState, agent: AgentNode): void {
  if (agent.status === "done") state.totals.done = Math.max(0, state.totals.done - 1);
  if (agent.status === "failed" || agent.status === "interrupted") state.totals.failed = Math.max(0, state.totals.failed - 1);
  if (agent.status === "cut_off") state.totals.cutOff = Math.max(0, state.totals.cutOff - 1);
  agent.status = "running";
  agent.finishedAt = undefined;
  agent.summary = undefined;
  state.totals.active++;
  agent.rev++;
}

function finishAgent(state: RunState, agent: AgentNode, status: AgentStatus, ts: string): void {
  if (agent.pendingCostUsd && agent.sessionId) {
    const waiting = (state.unconfirmedEstimates[agent.sessionId] ??= []);
    if (!waiting.includes(agent.id)) waiting.push(agent.id);
  }
  agent.status = status;
  agent.finishedAt = ts;
  agent.activity = undefined;
  agent.progress = undefined;
  state.totals.active = Math.max(0, state.totals.active - 1);
  if (status === "done") state.totals.done++;
  if (status === "failed" || status === "interrupted") state.totals.failed++;
  if (status === "cut_off") state.totals.cutOff++;
  agent.rev++;
}

/** A subagent that "failed" this close to its parent's end, with no output of its own, was stopped by it. */
export const RETRO_CUT_OFF_WINDOW_MS = 1_000;

/**
 * Logs from before the `cut_off` status recorded a subagent stopped by its parent's exit as
 * `failed`, a fraction of a second before the parent finished, with its title as the only
 * summary. Those are shown as cut off; the log itself is not changed.
 */
/** No error output: the summary is empty or just the subagent's (possibly clipped) title. */
function onlyTitleAsSummary(agent: AgentNode): boolean {
  const summary = agent.summary?.trim();
  if (!summary) return true;
  const title = agent.title.trim();
  if (summary === title) return true;
  return title.endsWith("...") && !summary.includes("\n") && summary.startsWith(title.slice(0, -3));
}

function relabelCutOffChildren(state: RunState, parent: AgentNode, ts: string): void {
  const parentEnd = Date.parse(ts);
  for (const id of parent.children) {
    const child = state.agents[id];
    if (!child || child.role !== "subagent" || child.status !== "failed" || !child.finishedAt) continue;
    const gap = parentEnd - Date.parse(child.finishedAt);
    if (!(gap >= 0 && gap <= RETRO_CUT_OFF_WINDOW_MS)) continue;
    if (!onlyTitleAsSummary(child)) continue;
    child.status = "cut_off";
    child.summary = CUT_OFF_SUMMARY;
    state.totals.failed = Math.max(0, state.totals.failed - 1);
    state.totals.cutOff++;
    child.rev++;
  }
}

/** Wall time of the run so far, excluding downtime between sessions. */
/**
 * How a run that stopped logging without `run_finished` actually ended, by the orchestrator's
 * own rules: completed once the planner reported the goal complete, or, for a finish-when-done
 * plan, once every task finished. Logs from before `finishWhenDone` existed ended a one-task
 * first plan as soon as its task merged. Anything else was cut short.
 */
export function inferFinishedStatus(state: RunState): Exclude<RunStatus, "running"> {
  if (state.goalComplete) return "completed";
  const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
  const allFinished = tasks.every((task) => task.status === "done" || task.status === "cancelled");
  const anyDone = tasks.some((task) => task.status === "done");
  if (state.finishWhenDone && allFinished && anyDone) return "completed";
  const singleTaskDone = state.planRevision === 1 && tasks.length === 1 && tasks[0]?.status === "done";
  return singleTaskDone ? "completed" : "stopped";
}

/**
 * Closes a run whose process is gone but whose log never recorded `run_finished`: agents still
 * marked running are finished (the orchestrator as done when the run completed, others as
 * interrupted) and the run gets the inferred status. No-op for runs that already finished.
 */
export function settleAbandonedRun(state: RunState): void {
  if (state.status !== "running" || !state.runId) return;
  const status = inferFinishedStatus(state);
  const ts = state.lastTs || state.startedAt;
  const seq = state.lastSeq;
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (agent?.status !== "running") continue;
    const agentStatus = agent.role === "orchestrator" && status === "completed" ? "done" : "interrupted";
    applyEvent(state, { type: "agent_finished", agentId: id, status: agentStatus, seq, ts });
  }
  applyEvent(state, { type: "run_finished", status, reason: "the run process exited without recording a final event", seq, ts });
}

export function wallTimeMs(state: RunState, nowIso: string): number {
  const current = state.sessionStartedAt ? elapsedMs(state.sessionStartedAt, nowIso) : 0;
  return state.activeMs + current;
}

export function unresolvedBlockers(state: RunState): Blocker[] {
  return state.blockers.filter((blocker) => !blocker.resolved);
}

/** `spec` without the given dependencies (and their reasons). */
export function dropDependencies(spec: TaskSpec, removed: readonly string[]): TaskSpec {
  const drop = new Set(removed);
  const reasons = spec.dependencyReasons ? Object.fromEntries(Object.entries(spec.dependencyReasons).filter(([id]) => !drop.has(id))) : undefined;
  return { ...spec, dependsOn: spec.dependsOn.filter((id) => !drop.has(id)), ...(reasons ? { dependencyReasons: reasons } : {}) };
}
