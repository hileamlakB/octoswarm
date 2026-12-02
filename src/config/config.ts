import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { CLEANUP_POLICIES, type CleanupPolicy } from "../git/cleanup.js";
import { SEED_MODES, type SeedMode } from "../git/seed.js";
import { MCP_MODES, type McpMode } from "../agents/mcp-isolation.js";
import { TargetError, normalizePathGlob } from "../coordination/targets.js";
import { PRODUCT_NAME, STATE_DIR } from "../name.js";
import { DEFAULT_PRICING, type Pricing } from "./pricing.js";
import { ENV_NAME, ENV_PATTERN, INTERNAL_ENV, templateError } from "./env.js";
import { DEFAULT_IGNORE, DEFAULT_WATCH } from "../artifacts/kinds.js";
import { DEFAULT_PROCESSES, type ProcessesConfig } from "../processes/reaper.js";
import type { CheckSchedule } from "../events/types.js";

/**
 * When the planner looks again besides the built-in triggers (a task blocks, fails for good or
 * conflicts, everything settles, the user answers or sends feedback).
 */
export interface ReplanConfig {
  /** Unread mail to the orchestrator starts a pass once no new mail came for `quietSeconds`. */
  onMail: boolean;
  /** A merged handoff with "Needs a decision" items starts a pass, batched the same way. */
  onDecisions: boolean;
  /** Seconds without new mail or decisions before they start a pass. */
  quietSeconds: number;
  /**
   * Tasks waiting only on dependencies that look unnecessary (ordering only, no reason, or
   * disjoint paths with no interface) start a pass once they have waited `quietSeconds`.
   */
  onUnderutilized: boolean;
  /** A pass after every this many merges into the integration branch. Unset: none. */
  afterMerges?: number;
}

/** How plans are checked before they run. */
export interface PlanningConfig {
  /**
   * `auto`: when a plan runs close to one task at a time while some of its dependencies look
   * unnecessary, one critic pass reviews every edge and may widen the plan. `off`: never.
   */
  critic: "auto" | "off";
  /** The critic's model, as a role profile name or `backend:model`. Unset: the planner's. */
  criticModel?: string;
  /** A planner (or critic) agent still working after this long is stopped and its attempt counts as failed. */
  timeoutMinutes: number;
  /**
   * What waits while a pass reads the user's feedback or answers. `named`: only ready tasks the
   * feedback or answers name by id; everything else keeps starting. `all`: no task starts until the pass lands.
   */
  feedbackHold: "named" | "all";
}

/** How a run survives crashes, hangs and failed attempts. */
export interface RecoveryConfig {
  /** A failed attempt retries after base * 2^(attempt-1) seconds, at most max. */
  retryBaseSeconds: number;
  retryMaxSeconds: number;
  heartbeatSeconds: number;
  /** A running agent with no output for this long is stopped and its task retried. 0 disables. */
  hungMinutes: number;
  /**
   * The same while one of its tool calls (a test run, a build, a `wait`) is still open: a long
   * foreground command is not silence. Also the longest foreground command Claude Code may run. 0: never.
   */
  toolHungMinutes: number;
  /**
   * An agent whose process is still alive this long after its final result (with no background
   * work left) is stopped and the result counts as its outcome. 0 leaves it to hungMinutes.
   */
  resultGraceSeconds: number;
  /** How often running workers' uncommitted files are snapshotted to a wip ref. 0 disables. */
  checkpointMinutes: number;
  /** Push wip refs and the run's integration and memory branches to origin at each checkpoint. */
  push: boolean;
  /** When a retry restores a wip snapshot, commit it on the task branch instead of leaving it uncommitted. */
  keepWip: boolean;
  /**
   * How often a worker's session is resumed after it ends its turn too early: with subagents
   * still running (they stop with it), or saying its work is unfinished. 0 disables.
   */
  maxContinuations: number;
}

/** A role profile: which backend and model run an agent. Any role can use any backend. */
export interface RoleProfile {
  backend: string;
  model: string;
  /** Backend-specific reasoning effort hint (e.g. Codex `model_reasoning_effort`). */
  effort?: string;
  /** Extra CLI args appended for this profile. */
  extraArgs?: string[];
  /** One-line description shown to the planner when it picks a profile for a task. */
  description?: string;
}

export interface BackendSettings {
  /** Executable name or path. */
  command?: string;
  /** Where `command` came from, for doctor. Unset: the default name, looked up on PATH. */
  commandSource?: CommandSource;
  /**
   * "isolated" (default): agents see Octoswarm's coordination server, the project's own MCP
   * servers and the global servers named in `mcpAllow`. "inherit": the user's global servers and
   * plugins load as in any session of the CLI.
   */
  mcp?: McpMode;
  /** Global MCP servers isolated agents may still use, by name. */
  mcpAllow?: string[];
  extraArgs?: string[];
  /** Claude Code `--setting-sources` (e.g. "project,local" to ignore user-level hooks/plugins). */
  settingSources?: string;
  /**
   * Codex: "bypass" runs every Codex agent, planners and probes included, with
   * --dangerously-bypass-approvals-and-sandbox, for hosts where Codex's bubblewrap sandbox cannot
   * start (e.g. Ubuntu's restriction on unprivileged user namespaces). Read-only roles are then
   * read-only by instruction only.
   *
   * Cursor: workers run with --force (no sandbox) by default. "enabled" runs their shell commands
   * in Cursor's sandbox instead (writes limited to the worktree and git dir, commands needing more
   * are rejected); "bypass" passes --sandbox disabled as well, overriding Cursor's own config.
   */
  sandbox?: SandboxSetting;
  /**
   * Claude Code only. How background tasks (background subagents and shells) run under `-p`:
   * "foreground" (default) disables them so subagents always finish inside the turn, "wait" lets
   * `-p` wait for them without a ceiling, "native" leaves Claude Code's own behaviour.
   */
  backgroundTasks?: "foreground" | "wait" | "native";
  /**
   * Claude Code only. Prompt cache lifetime: "1h" keeps an agent's cache through waits longer
   * than 5 minutes (writes cost 2x input instead of 1.25x), "5m" forces the short one. Unset: the CLI's choice.
   */
  promptCacheTtl?: "5m" | "1h";
  /**
   * Claude Code and Codex. How a user's message reaches a running agent: "hooks" (default) adds it
   * after the agent's next tool call through the CLI's hooks; "interrupt" stops the turn and
   * resumes the session with the message. Codex hooks run with --dangerously-bypass-hook-trust,
   * scoped to Octoswarm's own hook script.
   */
  steering?: "hooks" | "interrupt";
  /**
   * Cursor only. The Cursor Token Rate in USD per million tokens, added to every token of a
   * third-party model (Claude, GPT, Gemini, ...): 0.25 on Teams and Enterprise plans. Unset: 0,
   * as on individual plans. Cursor's own models (Composer, Grok) are exempt.
   */
  tokenRatePerMTok?: number;
}

export type SandboxSetting = "bypass" | "enabled";
export type CommandSource = "flag" | "env" | "config" | "octoswarm-tools";

/** Variables for one scope of agents or gates. */
export interface EnvScope {
  /** Values, with `${NAME}` read from the environment and env file; `null` removes the variable. */
  vars: Record<string, string | null>;
  /** Host variable names (`*` matches any run of name characters) kept with `env.inherit: false`. */
  passthrough: string[];
}

/** The kinds of agent `env.agents` scopes: merge and managed tasks are workers. */
export const ENV_AGENT_KINDS = ["planner", "critic", "worker"] as const;
export type EnvAgentKind = (typeof ENV_AGENT_KINDS)[number];

/** What agent CLIs and gate commands get in their environment; see config/env.ts for precedence. */
export interface EnvConfig {
  /** Env file to load (default `<repo>/.env`). */
  file?: string;
  /** Copy a variable into another when the target is unset (`target <- source`). */
  aliases: Record<string, string>;
  /** Agents and gates get the orchestrator's whole environment; false: baseline names, the env file and `passthrough` only. */
  inherit: boolean;
  passthrough: string[];
  /** For every agent CLI and gate command. */
  vars: Record<string, string | null>;
  agents: Partial<Record<EnvAgentKind, EnvScope>>;
  /** Gate, test and check commands. */
  gates: EnvScope;
  /** `backends.<id>.env` and `backends.<id>.passthrough`, kept here so backend settings never carry values. */
  backends: Record<string, EnvScope>;
  /** `roles.<profile>.env` and `roles.<profile>.passthrough`, kept here: role profiles are written to the run manifest. */
  profiles: Record<string, EnvScope>;
}

function parseMcp(settings: Record<string, unknown>, backend: string): Pick<BackendSettings, "mcp" | "mcpAllow"> {
  const result: Pick<BackendSettings, "mcp" | "mcpAllow"> = {};
  if (settings.mcp !== undefined) {
    const mode = MCP_MODES.find((candidate) => candidate === settings.mcp);
    if (!mode) throw new ConfigError(`backends.${backend}.mcp must be "isolated" or "inherit"`);
    result.mcp = mode;
  }
  if (settings.mcpAllow !== undefined) {
    if (!Array.isArray(settings.mcpAllow) || !settings.mcpAllow.every((name) => typeof name === "string")) {
      throw new ConfigError(`backends.${backend}.mcpAllow must be an array of MCP server names`);
    }
    result.mcpAllow = settings.mcpAllow.map(String);
  }
  return result;
}

export type GateConfig = { type: "has-commits" } | CommandGateConfig;
export interface CommandGateConfig {
  type: "command";
  run: string;
  /** Label shown with its results; the gate's identity (and pass reuse) stays its command. */
  name?: string;
  timeoutMinutes?: number;
  /** Run as this many processes at once, `{shard}` and `{total}` in `run` replaced by 1..N and N. */
  shards?: number;
  /** Repository globs: run only when a changed file matches one. See src/gates/spec.ts. */
  paths?: string[];
  /** Repository globs: changed files matching these do not make the gate run. */
  skipPaths?: string[];
  /**
   * With `merge.batch`: "branch" runs on each task branch on its own before it may join a batch
   * (a cheap check that fails often); "batch", the default, once on a batch's combined tree.
   */
  stage?: "branch" | "batch";
}

export const INTEGRATION_FAIL_ACTIONS = ["fix", "revert"] as const;
export type IntegrationFailAction = (typeof INTEGRATION_FAIL_ACTIONS)[number];
/** Heavy gates run on the integration head periodically and at completion, not on every merge. */
export interface IntegrationGatesConfig {
  gates: CommandGateConfig[];
  /** Check after this many new merges since the last check. */
  everyMerges?: number;
  /** Check once this many minutes passed since the last check, if new merges landed. */
  everyMinutes?: number;
  /** On failure: "fix" (default) hands the culprit merge back as a fix task; "revert" also reverts it. */
  onFail: IntegrationFailAction;
}

/**
 * Test commands by tier. `fast` is for workers to iterate with (Octoswarm never runs it); `merge`
 * runs on each task branch after `gates`; `final` runs on the integration branch after
 * `completionGates`.
 */
/** Tests that cover part of the repository: run while iterating on it, and at merge when it changed. */
export interface AffectedTests {
  /** Repository-relative globs (`*`, `?`, `**`). */
  paths: string[];
  /** Commands; `{changedFiles}` becomes the changed files these paths matched, shell-quoted. */
  run: string[];
  timeoutMinutes?: number;
}

export interface TestTiers {
  fast: string[];
  /** Ordered: each changed file is covered by the first entry whose paths match it. */
  affected: AffectedTests[];
  /** Run before every merge, whatever changed. */
  smoke: CommandGateConfig[];
  merge: CommandGateConfig[];
  final: CommandGateConfig[];
  /** Also run the final checks on the integration branch after every this many merges. Unset: only at completion. */
  finalEvery?: number;
}

export const CHANGED_FILES_PLACEHOLDER = "{changedFiles}";

export const HANDOFF_SYNC_MODES = ["merge", "rebase", "off"] as const;
export type HandoffSyncMode = (typeof HANDOFF_SYNC_MODES)[number];

/**
 * What a worker's branch must satisfy before its task leaves the worker's turn for gating. When
 * the worker says it is done, Octoswarm brings the branch up to date with the branch it merges
 * into and runs `checks` in its worktree; a conflict or a failed check resumes the same session
 * to fix it. See src/orchestrator/handoff.ts.
 */
export interface HandoffConfig {
  /** How the merge target's head comes into the task branch: a merge commit, a rebase, or not at all. */
  sync: HandoffSyncMode;
  /** Cheap per-branch commands run after the sync; the merge gates still run afterwards. */
  checks: CommandGateConfig[];
  /** Sessions resumed to resolve sync conflicts before the sync is given up (the branch then gates as it was). */
  maxSyncResumes: number;
  /** Sessions resumed to fix failed checks before the attempt fails like a failed gate. */
  maxCheckResumes: number;
}

export const SHARD_PLACEHOLDER = "{shard}";
export const TOTAL_PLACEHOLDER = "{total}";

export type { Pricing };

export interface BudgetConfig {
  maxCostUsd?: number;
  maxTokens?: number;
  maxWallMinutes?: number;
  /** Default per-task timeout when the planner does not set one. */
  /** Unset by default: a task runs as long as it makes progress. */
  taskTimeoutMinutes?: number;
  /** How long running agents may continue after a graceful stop before being killed. */
  stopGraceMinutes: number;
}

/** How workers are told to treat their harness's native subagents. `off` is enforced where the backend allows. */
export type SubagentPolicy = "off" | "allowed" | "encouraged";
export const SUBAGENT_POLICIES: readonly SubagentPolicy[] = ["off", "allowed", "encouraged"];

export interface AgentLimits {
  /** Agents a run may spawn, not counting the orchestrator. No new planner or worker starts once reached. */
  maxAgents?: number;
  /** Deepest subagent nesting below a worker (1 = a worker's subagents may not nest). Flagged, and 0 disables subagents. */
  maxDepth?: number;
}

export interface CatalogConfig {
  /** Backends to look for on this machine, beyond those the roles name. */
  discover: string[];
  /** Extra models to probe per backend. */
  models: Record<string, string[]>;
  /** Reuse a successful probe for this long (0 disables the cache). */
  probeCacheHours: number;
  /** Planner bootstrap order when no planner is set explicitly. */
  plannerPreference?: { backend: string; model: string }[];
}

/**
 * Who settles the choices agents cannot make alone. `ask` (default): agents may leave decisions
 * for the user, which take their recommended option when nobody answers. `full`: nothing is ever
 * left for the user; the planner (or a spawned agent's parent) decides, records why, and replies.
 */
export const AUTONOMY_LEVELS = ["ask", "full"] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

/** Settings the user fixed with a flag or the config file; the planner may not change them. */
export type ExplicitSetting = "planner" | "worker" | "workers" | "concurrency" | "subagents";

/** Sharing installed dependencies and package caches between worktrees. */
export interface CachesConfig {
  /** Seed a new worktree's node_modules from the integration worktree (or the repository) when the lockfile matches. */
  nodeModules: SeedMode;
  /** Let sandboxed agents (Codex) write the per-user package caches and Playwright browsers. */
  sandboxWritable: boolean;
}

export const PRUNE_MODES = ["auto", "manual"] as const;
export type PruneMode = (typeof PRUNE_MODES)[number];
export const MERGED_WORKTREE_POLICIES = ["remove", "clean", "keep"] as const;
export type MergedWorktreePolicy = (typeof MERGED_WORKTREE_POLICIES)[number];

/**
 * Removing the worktrees of abandoned attempts (settled, not continued, nothing merged, no claims)
 * while the run goes on. The event log is never touched; branches are kept for a while first.
 */
export interface PruneConfig {
  enabled: boolean;
  /** "auto": the orchestrator prunes every `intervalMinutes`. "manual": only `octoswarm prune` does. */
  worktrees: PruneMode;
  /** Days a pruned attempt's branch is kept (so it can be recreated) before it is deleted. */
  branchRetentionDays: number;
  intervalMinutes: number;
  /**
   * Worktrees of tasks whose branch merged: "remove" them (once git confirms the merge and nothing is
   * uncommitted), "clean" (keep them, without their gitignored files) or "keep" them until the run ends.
   */
  merged: MergedWorktreePolicy;
}

/** Generated files (import sidecars, manifests, audit reports): on a merge conflict they take the integration branch's side and are regenerated, never hand-merged. */
export interface DerivedRule {
  /** Repository-relative globs (`*`, `**`, `?`), matched against conflicting paths. */
  paths: string[];
  /** Shell command run in the merge worktree to rebuild these files after taking the integration branch's side. Unset: the integration branch's version stands. */
  regenerate?: string;
}

/**
 * How finished branches reach the integration branch and the branch the run started from.
 * "mergeInQueue" (default): a finished branch merges into the integration branch at once with no
 * command gates (the queue); the test gates run on the queue's head when promoting it to the base
 * branch, and a failure is reported to the planner. "gated": every branch passes its gates before
 * it merges (with `merge.batch`), and the base branch is landed at completion.
 */
export const MERGE_MODES = ["mergeInQueue", "gated"] as const;
export type MergeMode = (typeof MERGE_MODES)[number];
export const PROMOTE_FAIL_ACTIONS = ["report"] as const;
export type PromoteFailAction = (typeof PROMOTE_FAIL_ACTIONS)[number];

/** When and how the queue's head is tested and promoted in "mergeInQueue" mode. */
export interface PromoteConfig {
  /** Promote after this many merges since the last check. Unset: not by merges. */
  everyMerges?: number;
  /** Promote once this many minutes passed since the last check, if merges landed. Unset: not by time. */
  everyMinutes?: number;
  /** Promote whenever no task is running or merging and merges wait. */
  onIdle: boolean;
  /**
   * On failure: "report" sends the planner the gate output and the merges since the last green
   * commit, once per failing head. Nothing is reverted; the base branch stays at the last green commit.
   */
  onFail: PromoteFailAction;
  /** What a red promotion sets off: classifying its failing tests, owned fixes and fix-first holds. */
  redQueue?: RedQueueConfig;
}

export const TESTS_PLACEHOLDER = "{tests}";
export const FILES_PLACEHOLDER = "{files}";

/**
 * After a red promotion ("mergeInQueue"): its failing tests are rerun on the last green commit to
 * tell regressions from failures that were already there, every regression must get a task that
 * names it, and merges of other work wait while promotions stay red. See docs/merging.md.
 */
export interface RedQueueConfig {
  enabled: boolean;
  /**
   * Shell command that runs only some tests: `{tests}` becomes the failing test ids, `{files}` their
   * files, shell-quoted. Unset: failing tests are listed but not classified.
   */
  rerun?: string;
  rerunTimeoutMinutes: number;
  /** Regex with one capture group for a failing test id in the gate output. Unset: common runner formats. */
  failingTests?: string;
  /** Most failing tests rerun per promotion. */
  maxTests: number;
  /** Add a fix task for each regression no task names after the planning pass that read the report. */
  autoFix: boolean;
  /** Add those fix tasks anyway when no planning pass read the report within this many minutes. */
  autoFixAfterMinutes: number;
  /** Hold merges of work that fixes nothing after this many red promotions in a row. 0: never. */
  holdAfterFailures: number;
  /** Hold them once the base branch has not moved for this many minutes while merges wait. 0: never. */
  holdAfterMinutes: number;
}

export const HEALTH_SEVERITIES = ["warn", "critical"] as const;

/** Agents' messages to the human (`message_human`): a rate limit, and optionally a command and/or a webhook per message. */
export interface HumanNotifyConfig {
  /** Most messages the whole run posts in any hour; 0: no limit. */
  maxPerHour: number;
  /** Shell command; the message is on stdin as JSON and in OCTOSWARM_MESSAGE_* variables. */
  command?: string;
  /** URL the message is POSTed to as JSON. */
  webhook?: string;
}

/**
 * Resource requests (`request_resource`): where secrets and other dropped files may go, how often
 * `satisfiedWhen` checks run, and how the commands shown to the human run Octoswarm.
 */
export interface RequestsConfig {
  /** Drop paths must be inside it; relative to the repository root. Default `.octoswarm/secrets` (kept out of git). */
  secretsDir: string;
  /** Each open request's checks run at most this often. */
  checkMinutes: number;
  /** Let agents' `command` checks run (as the orchestrator's user, in the integration worktree). */
  commandChecks: boolean;
  /** How the human runs Octoswarm as the run's user, e.g. `sudo -u octo octoswarm`. */
  cli: string;
  /** An ssh command that reaches this machine from the human's own, e.g. `ssh -i ~/.ssh/key me@host`; adds a remote form of each command. */
  ssh?: string;
}

/** Where run-health findings go beyond the event log, status and the planner: a command and/or a webhook. */
export interface HealthNotifyConfig {
  /** Shell command; the finding is on stdin as JSON and in OCTOSWARM_HEALTH_* variables. */
  command?: string;
  /** URL the finding is POSTed to as JSON. */
  webhook?: string;
  /** Least severity that notifies. */
  minSeverity: (typeof HEALTH_SEVERITIES)[number];
}

/**
 * The run watching itself: conditions that leave a run stuck or thrashing without anyone noticing.
 * Each finding is a `run_health` event, a line in `status`, a badge on the dashboard and planner
 * feedback. A finding turns critical at twice its threshold. 0 turns a detector off.
 */
export interface HealthConfig {
  enabled: boolean;
  /** The base branch has not moved for this many minutes while the integration branch is ahead. */
  mainStuckMinutes: number;
  /** This many red promotions (or integration checks) in a row. */
  redStreak: number;
  /** Admission was paused for at least 90% of the last this many minutes. */
  admissionPausedMinutes: number;
  /** Runaway processes stopped in the last hour. */
  reapsPerHour: number;
  /** The same command of one task stopped this many times. */
  repeatReaps: number;
  /** Planning passes failed (or timed out) in a row. */
  plannerFailures: number;
  /** A promotion, integration or completion check waited this many minutes for memory, or this many heavy commands waited that long. */
  starvedMinutes: number;
  heavyBacklog: number;
  /**
   * Fewer workers than `underutilizedShare` of the capacity (the worker limit, or the day's peak when
   * lower; at least `underutilizedAgents`, at most half of it) ran this many minutes while memory was
   * free, budget was left and work remained.
   */
  underutilizedMinutes: number;
  underutilizedShare: number;
  underutilizedAgents: number;
  /** Planner feedback about one finding at most this often. */
  feedbackMinutes: number;
  /** A resource request of urgency `blocking` open this many hours is a warning; 0: never. */
  requestOpenHours: number;
  escalation: HealthEscalationConfig;
  notify?: HealthNotifyConfig;
}

/**
 * A critical finding open `afterMinutes` (from its `since`) gets a dedicated planning pass that must
 * answer it in the plan's `health` field; the orchestrator checks the answer against the plan. Without
 * a valid answer it is escalated again after `repeatMinutes`, and after `maxPasses` such passes it needs
 * a human. An `acknowledged` answer snoozes it for `repeatMinutes`.
 */
export interface HealthEscalationConfig {
  enabled: boolean;
  afterMinutes: number;
  repeatMinutes: number;
  maxPasses: number;
}

/**
 * Admitting agents by what they really use. `fit`: a new agent starts only while the memory running
 * agents are still expected to grow into plus one agent's measured peak fits under the soft mark.
 * `adaptive`: the worker limit drops while runaways keep being stopped and comes back as memory frees.
 */
export interface AdmissionConfig {
  fit: boolean;
  adaptive: boolean;
  /** Runaway stops per hour (counted over the last 30 minutes) that lower the limit. */
  reapsPerHour: number;
  /** The adaptive limit never goes below this. */
  minAgents: number;
  /** Minutes between two steps of the adaptive limit. */
  stepMinutes: number;
}

/** What happens when a task's branch conflicts with the integration branch. */
export interface MergeConfig {
  mode: MergeMode;
  promote: PromoteConfig;
  /**
   * Times a conflicting task goes back to its own session (same worktree, same attempt) to bring its
   * branch up to date and resolve the conflict before the planner hears of it. 0: straight to the planner.
   */
  conflictRetries: number;
  derived: DerivedRule[];
  /**
   * Append-only, list-like files (registries, manifests, changelogs) merged with git's union driver:
   * concurrent additions keep both sides' lines instead of conflicting.
   */
  union: string[];
  /** Two unfinished tasks that conflict on the same files this many times stop racing: the later one waits for the other to land. */
  loopAfter: number;
  /** Most planner-made merge tasks for one original task's conflicts; past it the task needs your attention instead. */
  maxMergeTasks: number;
  /**
   * Batched merging. Branches that passed their per-branch gates and wait for a merge-check slot
   * are grouped when their changed files are pairwise disjoint, merged in order in a scratch
   * checkout, and their batch-stage gates run once on the combined tree; the integration branch
   * fast-forwards to it. A failing batch is bisected: the good branches land, the culprits fail.
   */
  batch: {
    enabled: boolean;
    /** Most branches in one batch; the size used shrinks as batches fail more often. 1 is the same as disabled. */
    maxSize: number;
    /**
     * Most batches (or lone branches) in their batch-stage gates at once; branches past it wait and
     * are batched. Unset: `resources.heavy.maxGates` when merge checks take heavy slots, else no limit.
     */
    maxInFlight?: number;
  };
}

/** Keeping a long-lived agent's context small. Off unless `compactAtTokens` is set. */
export interface ContextConfig {
  /** Compact, or start a fresh session, once an agent's context reaches this many tokens. Unset: never. */
  compactAtTokens?: number;
  /**
   * "native": the CLI's own compaction at that size (Claude Code, Codex); other backends start a
   * fresh session at the next boundary. "fresh": always a fresh session at the next boundary
   * (a continuation or a retry), with a handoff of the branch's state instead of the transcript.
   */
  strategy: "native" | "fresh";
  /**
   * Largest command output, in tokens, that goes back into an agent's context, set through each
   * backend's own limit where it has one (Claude Code, Codex). 0: leave the CLIs' defaults.
   */
  maxToolOutputTokens: number;
  /**
   * The longest an agent should wait in one tool call, which briefs tell agents to keep to: under
   * the prompt cache's lifetime (5 minutes unless `promptCacheTtl` is "1h").
   */
  pollSeconds: number;
}

/** Screenshots, videos and reports agents produce, shown in their traces. */
export interface ArtifactsConfig {
  enabled: boolean;
  /** New or changed files under these worktree globs are attached automatically. */
  watch: string[];
  /** Never attached automatically (an explicit `attach_artifact` still works). */
  ignore: string[];
  /** "auto": transcode videos browsers cannot play (AVI, MKV, MOV) with ffmpeg when it is installed. */
  transcode: "auto" | "off";
}

/**
 * Adapting to the machine's real memory and process limits (cgroup v2, else the host) instead of
 * fixed caps. Past the soft mark new agents and spawns queue; past the hard mark heavy commands
 * queue too. Admission resumes below `resumePercent`. Running agents are never stopped for resources;
 * runaway heavy commands and agent tools are (`reaper`).
 */
export interface ResourcesConfig {
  enabled: boolean;
  sampleSeconds: number;
  /** Percent of the memory limit (working set) where new agents and spawns start to queue. */
  softPercent: number;
  /** Percent where heavy commands queue too and the heaviest workers are asked to hold off. */
  hardPercent: number;
  /** Admission resumes once memory is below this percent again. */
  resumePercent: number;
  /** Memory pressure (PSI "some", % of the last 10 s stalled) that counts as soft. */
  memoryPressure: number;
  /** Memory pressure (PSI "full") that counts as hard. */
  memoryPressureFull: number;
  processSoftPercent: number;
  processHardPercent: number;
  heavy: HeavyConfig;
  disk: DiskConfig;
  /** Stopping runaway heavy commands and agent tools (see docs/resources.md#runaway-processes). */
  reaper: ReaperConfig;
  admission: AdmissionConfig;
}

/**
 * Runaway processes: a heavy command over its memory limit or past its time limit, or one that
 * makes no progress while memory is under pressure, is stopped (SIGTERM, grace, SIGKILL; its
 * containers with `docker stop`, then `docker kill`) and its agent is told why. Gates are exempt:
 * their own timeout stops them.
 */
export interface ReaperConfig {
  enabled: boolean;
  /** Under severe pressure, a heavy command using this many times its learned estimate is a runaway. */
  estimateFactor: number;
  /** One agent's processes and containers together; past it, its largest tool is stopped. Unset: 1.5 times the heavy command limit. 0: no limit. */
  maxAgentGB?: number;
  /** Minutes without CPU progress (heavy commands; agent tools also in uninterruptible sleep) that make it hung while memory is under pressure. 0: off. */
  hungMinutes: number;
  /** Minutes memory must stay at the high mark (or the hard level) before pressure counts as severe. */
  pressureGraceMinutes: number;
  /**
   * Times the same heavy command (same agent, directory and arguments) may be stopped as a runaway
   * before its shim refuses to start it again until it changes or one run ends on its own. 0: never refuse.
   */
  maxRepeats: number;
}

/**
 * Free space on the filesystems holding the repository, the worktrees and the run directory. The
 * floor is `minFreeGB` or `minFreePercent` of the filesystem, whichever is larger: under it new
 * agents and spawns queue (soft), under half of it heavy commands and merge checks wait too (hard).
 */
export interface DiskConfig {
  enabled: boolean;
  minFreeGB: number;
  minFreePercent: number;
  /** More paths to watch, for caches or exports on another filesystem. */
  paths: string[];
}

export interface HeavyConfig {
  enabled: boolean;
  /** Executables agents get a slot-waiting shim for, by name on PATH. */
  commands: string[];
  /** Merge and final check commands take a slot too. */
  gates: boolean;
  /** Expected peak of a command before one of its runs has been measured. */
  defaultEstimateMB: number;
  /** Past the hard mark, this many of the largest workers are asked to hold off on heavy commands. */
  notifyHeaviest: number;
  /**
   * How long an agent's heavy command waits for a slot before it exits (code 75) with its place in
   * line, so the agent's tool call ends inside its prompt cache's lifetime. 0: wait as long as it takes.
   */
  maxWaitSeconds: number;
  /**
   * Most merge and final checks holding a slot at once (with `gates`). Unset ("auto"): starts at
   * `minGates` and moves one step per `gateStepSeconds`, up while checks wait and the load is under
   * `gateCpuPercent`, down while it is over. A number: that limit; 0: no limit. Agents' heavy
   * commands queued behind a waiting check still start. Read again when the config file changes.
   */
  maxGates?: number;
  /** The auto limit's floor. Unset: a quarter of the CPU cores, at least 2. */
  minGates?: number;
  /** The auto limit grows only while the 1-minute load average is under this percent of the cores. */
  gateCpuPercent: number;
  /** Seconds between two steps of the auto limit. */
  gateStepSeconds: number;
  /**
   * Minutes a promotion, integration or completion check may wait for memory before agents' heavy
   * commands are held back until it starts (`promotion_starved`). 0: never hold them.
   */
  starvedGateMinutes: number;
  /**
   * Most memory one agent's heavy command may use, its containers included, before it is stopped as
   * a runaway. Unset ("auto"): an eighth of the memory limit, or half of it up to 8 GB on small
   * machines, whichever is larger. 0: no limit.
   */
  maxCommandGB?: number;
  /**
   * Longest an agent's heavy command may run. Unset ("auto"): five times its typical run, at least
   * 30 minutes; 120 before one run finished. 0: no limit.
   */
  maxCommandMinutes?: number;
}

export type { ProcessesConfig };

/**
 * Starting agents from a copy of an existing backend session instead of an empty one, so their
 * first requests read the inherited context from the provider's prompt cache. See docs/forking.md.
 */
export interface ForkConfig {
  /** Off: every agent starts fresh (interrupted attempts still resume). */
  enabled: boolean;
  /**
   * Per backend: keep a warm base session holding the shared part of the worker brief, and fork
   * fresh workers from it. Only useful where a fork reads the cache (Claude Code).
   */
  base: Record<string, boolean>;
  /** A failed attempt retried on the same backend and model continues its session. */
  retries: boolean;
  /** A base older than this is primed again (its system prompt snapshot names an old git state). */
  baseMaxAgeMinutes: number;
}

export interface SpawnConfig {
  /** `spawn`'s `fork` when the caller leaves it out. */
  forkDefault: boolean;
}

export interface Config {
  roles: Record<string, RoleProfile> & { planner: RoleProfile; worker: RoleProfile };
  fork: ForkConfig;
  spawn: SpawnConfig;
  /** Most workers at once. Unset: no limit, every ready task starts. */
  concurrency?: number;
  subagents: SubagentPolicy;
  limits: AgentLimits;
  /** Skip the planner and give the whole goal to one worker. */
  solo: boolean;
  /**
   * The worker models the planner may assign, as role profile names. The planner picks one per
   * task; a task it leaves unassigned runs on the first. Empty: the planner picks from the catalog.
   */
  workerPool: string[];
  /** Fast-forward the branch the run started from to the integration branch when the run completes. */
  land: boolean;
  /** When to remove the run's worktrees: after a completed run (default), after any run, or never. */
  cleanup: CleanupPolicy;
  caches: CachesConfig;
  prune: PruneConfig;
  context: ContextConfig;
  artifacts: ArtifactsConfig;
  resources: ResourcesConfig;
  /** What happens to processes an attempt or gate command leaves running; see docs/resources.md. */
  processes: ProcessesConfig;
  catalog: CatalogConfig;
  explicit: ExplicitSetting[];
  budget: BudgetConfig;
  /** Checked on each task branch before it merges. */
  gates: GateConfig[];
  /** Run on the integration branch before the run is marked complete; a failure goes back to the planner. */
  completionGates: CommandGateConfig[];
  /**
   * Heavy integration checks on the branch head on a schedule and at completion. Unset: feature off;
   * per-merge gates and `completionGates` / `tests.final` behave as today.
   */
  integrationGates?: IntegrationGatesConfig;
  tests: TestTiers;
  /** Sync with the merge target and per-branch checks when a worker says it is done. */
  handoff: HandoffConfig;
  maxAttempts: number;
  merge: MergeConfig;
  /**
   * Opt-in model ladder, weakest first. When an attempt fails and the task is retried, the retry
   * runs on the entry after the failed attempt's model. Empty: retries keep the same model.
   */
  escalation: RoleProfile[];
  recovery: RecoveryConfig;
  replan: ReplanConfig;
  planning: PlanningConfig;
  /** Stops the run once the planner has run this many times. Unset: no limit. */
  maxPlanRevisions?: number;
  /** Character budget for memory injected into a worker brief. */
  memoryBudgetChars: number;
  backends: Record<string, BackendSettings>;
  pricing: Record<string, Pricing>;
  env: EnvConfig;
  worktreeRoot: string;
  /** Probe every role's backend and model with a one-word request before planning. */
  preflight: boolean;
  /** Let the planner leave a blocker for the user and wait for the answer instead of working around it. */
  waitForUser: boolean;
  /** `full`: agents never ask the user; see AUTONOMY_LEVELS. */
  autonomy: Autonomy;
  health: HealthConfig;
  notify: { human: HumanNotifyConfig };
  requests: RequestsConfig;
  /**
   * A running register of hypotheses and ideas (`register`: a repository path, e.g. a book chapter).
   * When set, planner and worker briefs ask agents to keep it: add and update ideas as they read,
   * test cheaply on available data, route lab-only ones to handoffs. Unset: not mentioned.
   */
  ideas: { register?: string };
}

function parseSandbox(value: unknown, backend: string): SandboxSetting | undefined {
  if (value === undefined) return undefined;
  if (backend === "cursor") {
    if (value !== "bypass" && value !== "enabled") throw new ConfigError(`backends.cursor.sandbox must be "enabled" or "bypass" when set`);
    return value;
  }
  if (value !== "bypass") throw new ConfigError(`backends.${backend}.sandbox must be "bypass" when set`);
  return value;
}

function parseTokenRate(value: unknown, backend: string): number | undefined {
  if (value === undefined) return undefined;
  if (backend !== "cursor") throw new ConfigError(`backends.${backend}.tokenRatePerMTok applies to cursor only`);
  return expectNumber(value, "backends.cursor.tokenRatePerMTok", 0);
}

function parseSteering(value: unknown, backend: string): BackendSettings["steering"] {
  if (value === undefined) return undefined;
  if (value !== "hooks" && value !== "interrupt") throw new ConfigError(`backends.${backend}.steering must be "hooks" or "interrupt"`);
  return value;
}

const BACKGROUND_TASK_MODES = ["foreground", "wait", "native"] as const;

function parsePromptCacheTtl(value: unknown, backend: string): BackendSettings["promptCacheTtl"] {
  if (value === undefined) return undefined;
  if (value !== "5m" && value !== "1h") throw new ConfigError(`backends.${backend}.promptCacheTtl must be "5m" or "1h"`);
  return value;
}

function parseBackgroundTasks(value: unknown, backend: string): BackendSettings["backgroundTasks"] {
  if (value === undefined) return undefined;
  const mode = BACKGROUND_TASK_MODES.find((candidate) => candidate === value);
  if (!mode) throw new ConfigError(`backends.${backend}.backgroundTasks must be one of ${BACKGROUND_TASK_MODES.map((item) => `"${item}"`).join(", ")}`);
  return mode;
}

export const DEFAULT_CONFIG: Config = {
  roles: {
    planner: { backend: "codex", model: "gpt-6-astra", effort: "high", description: "Plans and re-plans the run." },
    worker: { backend: "claude-code", model: "claude-opus-5-5", description: "Default worker for implementation tasks." },
  },
  fork: { enabled: true, base: { "claude-code": true }, retries: true, baseMaxAgeMinutes: 60 },
  spawn: { forkDefault: false },
  subagents: "allowed",
  limits: {},
  solo: false,
  workerPool: [],
  land: true,
  cleanup: "on-success",
  caches: { nodeModules: "clone", sandboxWritable: true },
  prune: { enabled: true, worktrees: "auto", branchRetentionDays: 3, intervalMinutes: 10, merged: "remove" },
  context: { strategy: "native", maxToolOutputTokens: 4000, pollSeconds: 240 },
  artifacts: { enabled: true, watch: [...DEFAULT_WATCH], ignore: [...DEFAULT_IGNORE], transcode: "auto" },
  resources: {
    enabled: true,
    sampleSeconds: 5,
    softPercent: 80,
    hardPercent: 90,
    resumePercent: 72,
    memoryPressure: 20,
    memoryPressureFull: 10,
    processSoftPercent: 80,
    processHardPercent: 90,
    heavy: { enabled: true, commands: ["blender", "godot", "godot4", "ffmpeg"], gates: true, defaultEstimateMB: 2048, notifyHeaviest: 5, maxWaitSeconds: 200, gateCpuPercent: 85, gateStepSeconds: 60, starvedGateMinutes: 10 },
    disk: { enabled: true, minFreeGB: 5, minFreePercent: 2, paths: [] },
    reaper: { enabled: true, estimateFactor: 2, hungMinutes: 10, pressureGraceMinutes: 2, maxRepeats: 2 },
    admission: { fit: true, adaptive: true, reapsPerHour: 6, minAgents: 2, stepMinutes: 10 },
  },
  processes: { ...DEFAULT_PROCESSES },
  catalog: { discover: ["claude-code", "codex", "cursor", "gemini-cli", "opencode"], models: {}, probeCacheHours: 12 },
  explicit: [],
  budget: { stopGraceMinutes: 10 },
  gates: [{ type: "has-commits" }],
  completionGates: [],
  tests: { fast: [], affected: [], smoke: [], merge: [], final: [] },
  handoff: { sync: "merge", checks: [], maxSyncResumes: 2, maxCheckResumes: 2 },
  maxAttempts: 2,
  merge: {
    mode: "mergeInQueue",
    promote: {
      everyMerges: 6,
      onIdle: true,
      onFail: "report",
      redQueue: { enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 },
    },
    conflictRetries: 2,
    derived: [],
    union: [],
    loopAfter: 2,
    maxMergeTasks: 2,
    batch: { enabled: true, maxSize: 6 },
  },
  escalation: [],
  replan: { onMail: true, onDecisions: true, onUnderutilized: true, quietSeconds: 60 },
  planning: { critic: "auto", timeoutMinutes: 30, feedbackHold: "named" },
  recovery: { retryBaseSeconds: 10, retryMaxSeconds: 300, heartbeatSeconds: 30, hungMinutes: 20, toolHungMinutes: 120, resultGraceSeconds: 60, checkpointMinutes: 5, push: false, keepWip: false, maxContinuations: 2 },
  memoryBudgetChars: 24_000,
  backends: {},
  pricing: { ...DEFAULT_PRICING },
  env: {
    aliases: {
      ANTHROPIC_API_KEY: "ANTHROPIC_KEY",
      OPENAI_API_KEY: "OPENAI_KEY",
      CODEX_API_KEY: "OPENAI_KEY",
      CURSOR_API_KEY: "CURSOR_KEY",
    },
    inherit: true,
    passthrough: [],
    vars: {},
    agents: {},
    gates: { vars: {}, passthrough: [] },
    backends: {},
    profiles: {},
  },
  worktreeRoot: join(STATE_DIR, "worktrees"),
  preflight: true,
  waitForUser: false,
  autonomy: "ask",
  notify: { human: { maxPerHour: 30 } },
  requests: { secretsDir: join(STATE_DIR, "secrets"), checkMinutes: 5, commandChecks: true, cli: PRODUCT_NAME },
  ideas: {},
  health: {
    enabled: true,
    mainStuckMinutes: 120,
    redStreak: 2,
    admissionPausedMinutes: 30,
    reapsPerHour: 10,
    repeatReaps: 2,
    plannerFailures: 2,
    starvedMinutes: 30,
    heavyBacklog: 16,
    underutilizedMinutes: 30,
    underutilizedShare: 0.25,
    underutilizedAgents: 4,
    feedbackMinutes: 60,
    requestOpenHours: 24,
    escalation: { enabled: true, afterMinutes: 45, repeatMinutes: 60, maxPasses: 3 },
  },
};

/** Environment variables that override a backend's executable path. */
export const BINARY_ENV_VARS: Record<string, string> = {
  "claude-code": "OCTOSWARM_CLAUDE_BIN",
  codex: "OCTOSWARM_CODEX_BIN",
  cursor: "OCTOSWARM_CURSOR_BIN",
  "gemini-cli": "OCTOSWARM_GEMINI_BIN",
  opencode: "OCTOSWARM_OPENCODE_BIN",
};

function expandHome(path: string, home: string | undefined): string {
  return home && (path === "~" || path.startsWith("~/")) ? `${home}${path.slice(1)}` : path;
}

/** Default executable names, also looked up in Octoswarm's own tools install. */
export const DEFAULT_COMMANDS: Record<string, string> = {
  "claude-code": "claude",
  codex: "codex",
  cursor: "agent",
  "gemini-cli": "gemini",
  opencode: "opencode",
};

/** `~/.octoswarm/tools` (or `$OCTOSWARM_HOME/tools`): CLIs installed for Octoswarm, e.g. `npm i --prefix ~/.octoswarm/tools @anthropic-ai/claude-code`. */
export function octoswarmToolsDir(env: Record<string, string | undefined>): string | undefined {
  const home = env.OCTOSWARM_HOME ?? (env.HOME ? join(env.HOME, `.${PRODUCT_NAME}`) : undefined);
  return home ? join(home, "tools") : undefined;
}

function toolsCommand(backend: string, env: Record<string, string | undefined>): string | undefined {
  const tools = octoswarmToolsDir(env);
  const name = DEFAULT_COMMANDS[backend];
  if (!tools || !name) return undefined;
  return [join(tools, "node_modules", ".bin", name), join(tools, "bin", name)].find((path) => existsSync(path));
}

/**
 * Resolves backend executables: CLI flag, then `OCTOSWARM_*_BIN`, then `backends.<id>.command`,
 * then the CLI installed in `~/.octoswarm/tools`, then the default name on PATH. Lets a run use an
 * isolated, newer CLI install without touching the global one.
 */
export function applyBinaryOverrides(config: Config, flags: Record<string, string | undefined>, env: Record<string, string | undefined>): Config {
  for (const [backend, variable] of Object.entries(BINARY_ENV_VARS)) {
    const current = config.backends[backend];
    const source: CommandSource | undefined = flags[backend] ? "flag" : env[variable] ? "env" : undefined;
    if (source) {
      config.backends[backend] = { ...current, command: expandHome((flags[backend] ?? env[variable])!, env.HOME), commandSource: source };
    } else if (!current?.command || current.commandSource === "octoswarm-tools") {
      const tools = toolsCommand(backend, env);
      if (tools) config.backends[backend] = { ...current, command: tools, commandSource: "octoswarm-tools" };
    }
  }
  return config;
}

/**
 * `OCTOSWARM_CODEX_SANDBOX=bypass` sets `backends.codex.sandbox` without a config file: the
 * container image sets it, because Codex's bubblewrap sandbox cannot start inside Docker.
 */
export function applySandboxOverride(config: Config, env: Record<string, string | undefined>): Config {
  const value = env.OCTOSWARM_CODEX_SANDBOX?.trim();
  if (!value) return config;
  if (value !== "bypass") throw new ConfigError(`OCTOSWARM_CODEX_SANDBOX must be "bypass" when set`);
  config.backends.codex = { ...config.backends.codex, sandbox: "bypass" };
  return config;
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const CONFIG_FILENAMES = [`${STATE_DIR}/config.json`, "octoswarm.config.json"];

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function isObject(value: unknown): value is Record<string, Json> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRecovery(raw: unknown, base: RecoveryConfig): RecoveryConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError("recovery must be an object");
  const value = raw as Record<string, unknown>;
  const result = { ...base };
  for (const key of ["retryBaseSeconds", "retryMaxSeconds", "heartbeatSeconds", "hungMinutes", "toolHungMinutes", "resultGraceSeconds", "checkpointMinutes", "maxContinuations"] as const) {
    if (value[key] !== undefined) result[key] = expectNumber(value[key], `recovery.${key}`, key === "heartbeatSeconds" ? 1 : 0);
  }
  for (const key of ["push", "keepWip"] as const) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== "boolean") throw new ConfigError(`recovery.${key} must be a boolean`);
    result[key] = value[key];
  }
  return result;
}

function parseFork(raw: unknown, base: ForkConfig): ForkConfig {
  if (!isObject(raw)) throw new ConfigError("fork must be an object");
  const result: ForkConfig = { ...base, base: { ...base.base } };
  for (const key of ["enabled", "retries"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") throw new ConfigError(`fork.${key} must be a boolean`);
    result[key] = raw[key];
  }
  if (raw.base !== undefined) {
    if (typeof raw.base === "boolean") {
      for (const backend of Object.keys(result.base)) result.base[backend] = raw.base;
    } else {
      if (!isObject(raw.base)) throw new ConfigError('fork.base must be a boolean or an object of backend: boolean, e.g. { "claude-code": true }');
      for (const [backend, value] of Object.entries(raw.base)) {
        if (typeof value !== "boolean") throw new ConfigError(`fork.base.${backend} must be a boolean`);
        result.base[backend] = value;
      }
    }
  }
  if (raw.baseMaxAgeMinutes !== undefined) result.baseMaxAgeMinutes = expectNumber(raw.baseMaxAgeMinutes, "fork.baseMaxAgeMinutes", 1);
  return result;
}

function parseSpawn(raw: unknown, base: SpawnConfig): SpawnConfig {
  if (!isObject(raw)) throw new ConfigError("spawn must be an object");
  const result = { ...base };
  if (raw.forkDefault !== undefined) {
    if (typeof raw.forkDefault !== "boolean") throw new ConfigError("spawn.forkDefault must be a boolean");
    result.forkDefault = raw.forkDefault;
  }
  return result;
}

function parseReplan(raw: unknown, base: ReplanConfig): ReplanConfig {
  if (!isObject(raw)) throw new ConfigError("replan must be an object");
  const result = { ...base };
  for (const key of ["onMail", "onDecisions", "onUnderutilized"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") throw new ConfigError(`replan.${key} must be a boolean`);
    result[key] = raw[key];
  }
  if (raw.quietSeconds !== undefined) result.quietSeconds = expectNumber(raw.quietSeconds, "replan.quietSeconds", 0);
  if (raw.afterMerges !== undefined && raw.afterMerges !== null) result.afterMerges = Math.floor(expectNumber(raw.afterMerges, "replan.afterMerges", 1));
  return result;
}

function parsePlanning(raw: unknown, base: PlanningConfig): PlanningConfig {
  if (!isObject(raw)) throw new ConfigError("planning must be an object");
  const result = { ...base };
  if (raw.critic !== undefined) {
    if (raw.critic !== "auto" && raw.critic !== "off") throw new ConfigError('planning.critic must be "auto" or "off"');
    result.critic = raw.critic;
  }
  if (raw.criticModel !== undefined && raw.criticModel !== null) {
    if (typeof raw.criticModel !== "string" || !raw.criticModel.trim()) throw new ConfigError("planning.criticModel must be a profile name or backend:model");
    result.criticModel = raw.criticModel.trim();
  }
  if (raw.timeoutMinutes !== undefined) result.timeoutMinutes = expectNumber(raw.timeoutMinutes, "planning.timeoutMinutes", 1);
  if (raw.feedbackHold !== undefined) {
    if (raw.feedbackHold !== "named" && raw.feedbackHold !== "all") throw new ConfigError('planning.feedbackHold must be "named" or "all"');
    result.feedbackHold = raw.feedbackHold;
  }
  return result;
}

function parseIdeas(raw: unknown): { register?: string } {
  if (!isObject(raw)) throw new ConfigError("ideas must be an object");
  if (raw.register === undefined || raw.register === null) return {};
  if (typeof raw.register !== "string" || !raw.register.trim()) throw new ConfigError("ideas.register must be a repository path, e.g. book/src/ideas.md");
  const register = raw.register.trim().replace(/^\.\//, "");
  if (isAbsolute(register) || register.split(/[\\/]/).includes("..")) throw new ConfigError("ideas.register must be a path inside the repository");
  return { register };
}

function expectNumber(value: unknown, field: string, min: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min) {
    throw new ConfigError(`${field} must be a number >= ${min}`);
  }
  return value;
}

/** `{ "NAME": "value" | null }`: names checked, Octoswarm's own refused, `${...}` references well formed. */
function parseEnvVars(value: unknown, field: string): Record<string, string | null> {
  if (!isObject(value)) throw new ConfigError(`${field} must be an object of variable names to string values (or null to remove one)`);
  const vars: Record<string, string | null> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!ENV_NAME.test(name)) throw new ConfigError(`${field}: ${JSON.stringify(name)} is not a valid variable name (letters, digits and _, not starting with a digit)`);
    if (INTERNAL_ENV.test(name)) throw new ConfigError(`${field}.${name}: OCTOSWARM_* variables are set by Octoswarm itself and cannot be set from config`);
    if (entry === null) {
      vars[name] = null;
      continue;
    }
    if (typeof entry !== "string") throw new ConfigError(`${field}.${name} must be a string (quote numbers and booleans) or null to remove the variable`);
    const problem = templateError(entry);
    if (problem) throw new ConfigError(`${field}.${name} ${problem}`);
    vars[name] = entry;
  }
  return vars;
}

function parsePassthrough(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) throw new ConfigError(`${field} must be an array of variable names (* matches any run of name characters)`);
  return value.map((entry) => {
    const pattern = String(entry);
    if (!ENV_PATTERN.test(pattern) || /^[0-9]/.test(pattern)) throw new ConfigError(`${field}: ${JSON.stringify(pattern)} is not a variable name or pattern (letters, digits, _ and *)`);
    if (INTERNAL_ENV.test(pattern)) throw new ConfigError(`${field}: ${pattern}: OCTOSWARM_* variables are managed by Octoswarm`);
    return pattern;
  });
}

const ENV_SCOPE_KEYS = ["vars", "passthrough"];

function parseEnvScope(value: unknown, field: string): EnvScope {
  if (!isObject(value)) throw new ConfigError(`${field} must be an object with "vars" and/or "passthrough"`);
  for (const key of Object.keys(value)) if (!ENV_SCOPE_KEYS.includes(key)) throw new ConfigError(`${field}.${key} is not a setting: use vars or passthrough`);
  return { vars: value.vars === undefined ? {} : parseEnvVars(value.vars, `${field}.vars`), passthrough: value.passthrough === undefined ? [] : parsePassthrough(value.passthrough, `${field}.passthrough`) };
}

/** `backends.<id>` and `roles.<name>` carry `env` and `passthrough` beside their other settings. */
function parseScopeFields(value: Record<string, Json>, field: string): EnvScope | undefined {
  if (value.env === undefined && value.passthrough === undefined) return undefined;
  return {
    vars: value.env === undefined ? {} : parseEnvVars(value.env, `${field}.env`),
    passthrough: value.passthrough === undefined ? [] : parsePassthrough(value.passthrough, `${field}.passthrough`),
  };
}

const ENV_KEYS = ["file", "aliases", "inherit", "passthrough", "vars", "agents", "gates"];

function parseEnv(raw: unknown, base: EnvConfig): EnvConfig {
  if (!isObject(raw)) throw new ConfigError("env must be an object");
  for (const key of Object.keys(raw)) if (!ENV_KEYS.includes(key)) throw new ConfigError(`env.${key} is not a setting: use ${ENV_KEYS.join(", ")}`);
  const env: EnvConfig = structuredClone(base);
  if (typeof raw.file === "string") env.file = raw.file;
  if (raw.aliases !== undefined) {
    if (!isObject(raw.aliases)) throw new ConfigError("env.aliases must be an object");
    for (const [target, source] of Object.entries(raw.aliases)) {
      if (typeof source !== "string") throw new ConfigError(`env.aliases.${target} must be a string`);
      if (!ENV_NAME.test(target) || !ENV_NAME.test(source)) throw new ConfigError(`env.aliases.${target}: both names must be valid variable names`);
      if (INTERNAL_ENV.test(target)) throw new ConfigError(`env.aliases.${target}: OCTOSWARM_* variables are set by Octoswarm itself and cannot be set from config`);
      env.aliases[target] = source;
    }
  }
  if (raw.inherit !== undefined) {
    if (typeof raw.inherit !== "boolean") throw new ConfigError("env.inherit must be a boolean");
    env.inherit = raw.inherit;
  }
  if (raw.passthrough !== undefined) env.passthrough = parsePassthrough(raw.passthrough, "env.passthrough");
  if (raw.vars !== undefined) env.vars = parseEnvVars(raw.vars, "env.vars");
  if (raw.gates !== undefined) env.gates = parseEnvScope(raw.gates, "env.gates");
  if (raw.agents !== undefined) {
    if (!isObject(raw.agents)) throw new ConfigError(`env.agents must be an object keyed by ${ENV_AGENT_KINDS.join(", ")}`);
    for (const [kind, scope] of Object.entries(raw.agents)) {
      const known = ENV_AGENT_KINDS.find((candidate) => candidate === kind);
      if (!known) throw new ConfigError(`env.agents.${kind} is not an agent kind: use ${ENV_AGENT_KINDS.join(", ")} (gate commands: env.gates; a role profile: roles.<name>.env)`);
      env.agents[known] = parseEnvScope(scope, `env.agents.${kind}`);
    }
  }
  return env;
}

function parseRole(value: unknown, field: string): RoleProfile {
  if (!isObject(value) || typeof value.backend !== "string" || typeof value.model !== "string") {
    throw new ConfigError(`${field} must be an object with string "backend" and "model"`);
  }
  return {
    backend: value.backend,
    model: value.model,
    effort: typeof value.effort === "string" ? value.effort : undefined,
    extraArgs: Array.isArray(value.extraArgs) ? value.extraArgs.map(String) : undefined,
    description: typeof value.description === "string" ? value.description : undefined,
  };
}

/** A gate is an object, or a string: "has-commits" or a shell command. */
function parseGate(value: unknown, field: string): GateConfig {
  if (typeof value === "string") {
    if (!value.trim()) throw new ConfigError(`${field} must not be empty`);
    return value === "has-commits" ? { type: "has-commits" } : { type: "command", run: value };
  }
  if (!isObject(value)) throw new ConfigError(`${field} must be a shell command string or an object`);
  if (value.type === "has-commits") return { type: "has-commits" };
  if (value.run !== undefined && value.cmd !== undefined) throw new ConfigError(`${field}: set "run" or "cmd", not both`);
  const run = value.run ?? value.cmd;
  if ((value.type === "command" || value.type === undefined) && typeof run === "string") {
    const key = value.run !== undefined ? "run" : "cmd";
    if (!run.trim()) throw new ConfigError(`${field}.${key} must not be empty`);
    const gate: CommandGateConfig = { type: "command", run };
    if (value.name !== undefined) {
      if (typeof value.name !== "string" || !value.name.trim()) throw new ConfigError(`${field}.name must be a non-empty string`);
      gate.name = value.name;
    }
    for (const list of ["paths", "skipPaths"] as const) {
      if (value[list] === undefined) continue;
      const globs = value[list];
      if (!Array.isArray(globs) || globs.length === 0 || !globs.every((glob) => typeof glob === "string" && glob.trim() !== "")) {
        throw new ConfigError(`${field}.${list} must be a non-empty array of repository globs, e.g. ["src/**"]`);
      }
      gate[list] = globs.map((glob) => String(glob).trim().replace(/^\.\//, ""));
    }
    if (value.stage !== undefined) {
      if (value.stage !== "branch" && value.stage !== "batch") throw new ConfigError(`${field}.stage must be "branch" or "batch"`);
      gate.stage = value.stage;
    }
    if (value.timeoutMinutes !== undefined) gate.timeoutMinutes = expectNumber(value.timeoutMinutes, `${field}.timeoutMinutes`, 1);
    if (value.shards !== undefined) {
      const shards = expectNumber(value.shards, `${field}.shards`, 1);
      if (!Number.isInteger(shards)) throw new ConfigError(`${field}.shards must be a whole number`);
      if (shards > 1 && !run.includes(SHARD_PLACEHOLDER)) {
        throw new ConfigError(`${field}: "shards" needs ${SHARD_PLACEHOLDER} (and usually ${TOTAL_PLACEHOLDER}) in "${key}", e.g. "npx playwright test --shard=${SHARD_PLACEHOLDER}/${TOTAL_PLACEHOLDER}"`);
      }
      if (shards > 1) gate.shards = shards;
    }
    return gate;
  }
  throw new ConfigError(`${field} has unknown type ${JSON.stringify(value.type)}`);
}

function parseCompletionGate(value: unknown, field: string): CommandGateConfig {
  const gate = parseGate(value, field);
  if (gate.type !== "command") throw new ConfigError(`${field}: completion gates run on the integration branch, so only commands apply (not has-commits)`);
  return gate;
}

const INTEGRATION_GATE_CMD_KEYS = ["name", "cmd", "timeoutMinutes", "shards"] as const;

function parseIntegrationGateEntry(value: unknown, field: string): CommandGateConfig {
  if (typeof value === "string") return parseCompletionGate(value, field);
  if (!isObject(value)) throw new ConfigError(`${field} must be a shell command string or an object`);
  if (value.paths !== undefined || value.skipPaths !== undefined) {
    throw new ConfigError(`${field}: integration gates run on the whole integration head, so paths and skipPaths are not allowed`);
  }
  if (typeof value.cmd === "string") {
    for (const key of Object.keys(value)) {
      if (!(INTEGRATION_GATE_CMD_KEYS as readonly string[]).includes(key)) {
        throw new ConfigError(`${field}.${key} is not a setting: use ${INTEGRATION_GATE_CMD_KEYS.join(", ")}`);
      }
    }
    if (!value.cmd.trim()) throw new ConfigError(`${field}.cmd must not be empty`);
    const mapped: Record<string, Json> = { type: "command", run: value.cmd };
    if (value.name !== undefined) mapped.name = value.name;
    if (value.timeoutMinutes !== undefined) mapped.timeoutMinutes = value.timeoutMinutes;
    if (value.shards !== undefined) mapped.shards = value.shards;
    return parseCompletionGate(mapped, field);
  }
  return parseCompletionGate(value, field);
}

const INTEGRATION_GATES_KEYS = ["gates", "everyMerges", "everyMinutes", "onFail"] as const;

function parseIntegrationGates(raw: unknown): IntegrationGatesConfig {
  if (!isObject(raw)) throw new ConfigError("integrationGates must be an object");
  for (const key of Object.keys(raw)) {
    if (!(INTEGRATION_GATES_KEYS as readonly string[]).includes(key)) {
      throw new ConfigError(`integrationGates.${key} is not a setting: use ${INTEGRATION_GATES_KEYS.join(", ")}`);
    }
  }
  if (!Array.isArray(raw.gates)) throw new ConfigError("integrationGates.gates must be an array");
  if (raw.gates.length === 0) throw new ConfigError("integrationGates.gates must list at least one gate");
  const gates = raw.gates.map((gate, index) => parseIntegrationGateEntry(gate, `integrationGates.gates[${index}]`));
  const result: IntegrationGatesConfig = { gates, onFail: "fix" };
  if (raw.everyMerges !== undefined) {
    const everyMerges = expectNumber(raw.everyMerges, "integrationGates.everyMerges", 1);
    if (!Number.isInteger(everyMerges)) throw new ConfigError("integrationGates.everyMerges must be a whole number of merges");
    result.everyMerges = everyMerges;
  }
  if (raw.everyMinutes !== undefined) {
    result.everyMinutes = expectNumber(raw.everyMinutes, "integrationGates.everyMinutes", 1);
  }
  if (raw.onFail !== undefined) {
    const action = INTEGRATION_FAIL_ACTIONS.find((candidate) => candidate === raw.onFail);
    if (!action) {
      throw new ConfigError(`integrationGates.onFail must be one of ${INTEGRATION_FAIL_ACTIONS.map((item) => `"${item}"`).join(", ")}`);
    }
    result.onFail = action;
  }
  return result;
}

function parseHandoffConfig(raw: unknown, base: HandoffConfig): HandoffConfig {
  if (!isObject(raw)) throw new ConfigError("handoff must be an object");
  const result: HandoffConfig = { ...base, checks: [...base.checks] };
  for (const key of Object.keys(raw)) {
    if (!["sync", "checks", "maxSyncResumes", "maxCheckResumes"].includes(key)) throw new ConfigError(`handoff.${key} is not a setting: use sync, checks, maxSyncResumes or maxCheckResumes`);
  }
  if (raw.sync !== undefined) {
    const mode = HANDOFF_SYNC_MODES.find((candidate) => candidate === raw.sync);
    if (!mode) throw new ConfigError(`handoff.sync must be one of ${HANDOFF_SYNC_MODES.map((item) => `"${item}"`).join(", ")}`);
    result.sync = mode;
  }
  if (raw.checks !== undefined) {
    if (!Array.isArray(raw.checks)) throw new ConfigError("handoff.checks must be an array");
    result.checks = raw.checks.map((gate, index) => {
      const parsed = parseGate(gate, `handoff.checks[${index}]`);
      if (parsed.type !== "command") throw new ConfigError(`handoff.checks[${index}]: only commands apply (has-commits is a merge gate)`);
      return parsed;
    });
  }
  for (const key of ["maxSyncResumes", "maxCheckResumes"] as const) {
    if (raw[key] === undefined) continue;
    const value = expectNumber(raw[key], `handoff.${key}`, 0);
    if (!Number.isInteger(value)) throw new ConfigError(`handoff.${key} must be a whole number`);
    result[key] = value;
  }
  return result;
}

function tierEntries(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function parseCaches(raw: unknown, current: CachesConfig): CachesConfig {
  if (!isObject(raw)) throw new ConfigError("caches must be an object");
  const caches = { ...current };
  for (const key of Object.keys(raw)) if (key !== "nodeModules" && key !== "sandboxWritable") throw new ConfigError(`caches.${key} is not a setting: use nodeModules or sandboxWritable`);
  if (raw.nodeModules !== undefined) {
    if (typeof raw.nodeModules !== "string" || !(SEED_MODES as readonly string[]).includes(raw.nodeModules)) throw new ConfigError(`caches.nodeModules must be one of ${SEED_MODES.join(", ")}`);
    caches.nodeModules = raw.nodeModules as SeedMode;
  }
  if (raw.sandboxWritable !== undefined) {
    if (typeof raw.sandboxWritable !== "boolean") throw new ConfigError("caches.sandboxWritable must be true or false");
    caches.sandboxWritable = raw.sandboxWritable;
  }
  return caches;
}

function parsePrune(raw: unknown, current: PruneConfig): PruneConfig {
  if (typeof raw === "boolean") return { ...current, enabled: raw };
  if (!isObject(raw)) throw new ConfigError("prune must be an object or a boolean");
  const allowed = ["enabled", "worktrees", "branchRetentionDays", "intervalMinutes", "merged"];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw new ConfigError(`prune.${key} is not a setting: use ${allowed.join(", ")}`);
  const prune = { ...current };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("prune.enabled must be true or false");
    prune.enabled = raw.enabled;
  }
  if (raw.worktrees !== undefined) {
    if (typeof raw.worktrees !== "string" || !(PRUNE_MODES as readonly string[]).includes(raw.worktrees)) throw new ConfigError(`prune.worktrees must be one of ${PRUNE_MODES.join(", ")}`);
    prune.worktrees = raw.worktrees as PruneMode;
  }
  if (raw.branchRetentionDays !== undefined) prune.branchRetentionDays = expectNumber(raw.branchRetentionDays, "prune.branchRetentionDays", 0);
  if (raw.intervalMinutes !== undefined) prune.intervalMinutes = expectNumber(raw.intervalMinutes, "prune.intervalMinutes", 1);
  if (raw.merged !== undefined) {
    if (typeof raw.merged !== "string" || !(MERGED_WORKTREE_POLICIES as readonly string[]).includes(raw.merged)) throw new ConfigError(`prune.merged must be one of ${MERGED_WORKTREE_POLICIES.join(", ")}`);
    prune.merged = raw.merged as MergedWorktreePolicy;
  }
  return prune;
}

function parseDerivedRule(raw: unknown, field: string): DerivedRule {
  if (!isObject(raw)) throw new ConfigError(`${field} must be an object`);
  for (const key of Object.keys(raw)) if (key !== "paths" && key !== "regenerate") throw new ConfigError(`${field}.${key} is not a setting: use paths or regenerate`);
  if (!Array.isArray(raw.paths) || raw.paths.length === 0 || raw.paths.some((item) => typeof item !== "string" || !item.trim())) {
    throw new ConfigError(`${field}.paths must be a non-empty list of globs`);
  }
  const rule: DerivedRule = { paths: [...(raw.paths as string[])] };
  if (raw.regenerate !== undefined) {
    if (typeof raw.regenerate !== "string" || !raw.regenerate.trim()) throw new ConfigError(`${field}.regenerate must be a non-empty string`);
    rule.regenerate = raw.regenerate;
  }
  return rule;
}

function parseMergeBatch(raw: unknown, base: MergeConfig["batch"]): MergeConfig["batch"] {
  const batch = { ...base };
  if (typeof raw === "boolean") {
    batch.enabled = raw;
    return batch;
  }
  if (!isObject(raw)) throw new ConfigError("merge.batch must be an object or a boolean");
  for (const key of Object.keys(raw)) {
    if (key !== "enabled" && key !== "maxSize" && key !== "maxInFlight") throw new ConfigError(`merge.batch.${key} is not a setting: use enabled, maxSize or maxInFlight`);
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("merge.batch.enabled must be true or false");
    batch.enabled = raw.enabled;
  }
  for (const key of ["maxSize", "maxInFlight"] as const) {
    if (raw[key] === undefined) continue;
    const value = expectNumber(raw[key], `merge.batch.${key}`, 1);
    if (!Number.isInteger(value)) throw new ConfigError(`merge.batch.${key} must be a whole number`);
    batch[key] = value;
  }
  return batch;
}

const PROMOTE_KEYS = ["everyMerges", "everyMinutes", "onIdle", "onFail", "redQueue"] as const;
const PROMOTE_REMOVED = "failed promotions are reported to the planner; nothing is reverted or escalated";

function parsePromote(raw: unknown, base: PromoteConfig): PromoteConfig {
  if (!isObject(raw)) throw new ConfigError("merge.promote must be an object");
  for (const key of Object.keys(raw)) {
    if (key === "escalateAfter") throw new ConfigError(`merge.promote.escalateAfter was removed: ${PROMOTE_REMOVED}. Delete the key.`);
    if (!(PROMOTE_KEYS as readonly string[]).includes(key)) throw new ConfigError(`merge.promote.${key} is not a setting: use ${PROMOTE_KEYS.join(", ")}`);
  }
  const promote: PromoteConfig = { ...base };
  // null turns a schedule off; a missing key keeps the default.
  if (raw.everyMerges === null) delete promote.everyMerges;
  else if (raw.everyMerges !== undefined) {
    const value = expectNumber(raw.everyMerges, "merge.promote.everyMerges", 1);
    if (!Number.isInteger(value)) throw new ConfigError("merge.promote.everyMerges must be a whole number of merges");
    promote.everyMerges = value;
  }
  if (raw.everyMinutes === null) delete promote.everyMinutes;
  else if (raw.everyMinutes !== undefined) promote.everyMinutes = expectNumber(raw.everyMinutes, "merge.promote.everyMinutes", 1);
  if (raw.onIdle !== undefined) {
    if (typeof raw.onIdle !== "boolean") throw new ConfigError("merge.promote.onIdle must be true or false");
    promote.onIdle = raw.onIdle;
  }
  if (raw.onFail !== undefined) {
    if (raw.onFail === "revert" || raw.onFail === "fix") throw new ConfigError(`merge.promote.onFail "${raw.onFail}" was removed: ${PROMOTE_REMOVED}. Use "report" or delete the key.`);
    const action = PROMOTE_FAIL_ACTIONS.find((candidate) => candidate === raw.onFail);
    if (!action) throw new ConfigError(`merge.promote.onFail must be one of ${PROMOTE_FAIL_ACTIONS.map((item) => `"${item}"`).join(", ")}`);
    promote.onFail = action;
  }
  if (raw.redQueue !== undefined) promote.redQueue = parseRedQueue(raw.redQueue, base.redQueue ?? DEFAULT_CONFIG.merge.promote.redQueue!);
  return promote;
}

type Fields = Record<string, "boolean" | "number" | "whole" | "string">;

/** A strict settings object: known keys only, each of its kind; null clears an optional string. */
function parseFields<T extends object>(raw: unknown, label: string, base: T, fields: Fields): T {
  if (typeof raw === "boolean" && "enabled" in fields) return { ...base, enabled: raw };
  if (!isObject(raw)) throw new ConfigError(`${label} must be an object${"enabled" in fields ? " or a boolean" : ""}`);
  const keys = Object.keys(fields);
  for (const key of Object.keys(raw)) if (!keys.includes(key)) throw new ConfigError(`${label}.${key} is not a setting: use ${keys.join(", ")}`);
  const result = { ...base } as Record<string, unknown>;
  for (const [key, kind] of Object.entries(fields)) {
    const value = raw[key];
    if (value === undefined) continue;
    if (value === null && kind === "string") delete result[key];
    else if (kind === "boolean") {
      if (typeof value !== "boolean") throw new ConfigError(`${label}.${key} must be true or false`);
      result[key] = value;
    } else if (kind === "string") {
      if (typeof value !== "string" || !value.trim()) throw new ConfigError(`${label}.${key} must be a non-empty string`);
      result[key] = value;
    } else {
      const number = expectNumber(value, `${label}.${key}`, 0);
      if (kind === "whole" && !Number.isInteger(number)) throw new ConfigError(`${label}.${key} must be a whole number`);
      result[key] = number;
    }
  }
  return result as T;
}

function parseRedQueue(raw: unknown, base: RedQueueConfig): RedQueueConfig {
  const label = "merge.promote.redQueue";
  const red = parseFields(raw, label, base, {
    enabled: "boolean",
    rerun: "string",
    rerunTimeoutMinutes: "number",
    failingTests: "string",
    maxTests: "whole",
    autoFix: "boolean",
    autoFixAfterMinutes: "number",
    holdAfterFailures: "whole",
    holdAfterMinutes: "number",
  });
  if (red.rerun !== undefined && !red.rerun.includes(TESTS_PLACEHOLDER) && !red.rerun.includes(FILES_PLACEHOLDER)) {
    throw new ConfigError(`${label}.rerun must contain ${TESTS_PLACEHOLDER} or ${FILES_PLACEHOLDER}: it reruns only the failing tests`);
  }
  if (red.failingTests !== undefined) {
    let pattern: RegExp;
    try {
      pattern = new RegExp(red.failingTests);
    } catch (error) {
      throw new ConfigError(`${label}.failingTests is not a valid regex: ${(error as Error).message}`);
    }
    if (new RegExp(`${pattern.source}|`).exec("")!.length < 2) throw new ConfigError(`${label}.failingTests needs a capture group around the test id`);
  }
  if (red.maxTests < 1) throw new ConfigError(`${label}.maxTests must be at least 1`);
  return red;
}

function parseHealth(raw: unknown, base: HealthConfig): HealthConfig {
  const { notify, escalation, ...rest } = isObject(raw) ? raw : { notify: undefined, escalation: undefined };
  const health = parseFields(isObject(raw) ? rest : raw, "health", base, {
    enabled: "boolean",
    mainStuckMinutes: "number",
    redStreak: "whole",
    admissionPausedMinutes: "number",
    reapsPerHour: "number",
    repeatReaps: "whole",
    plannerFailures: "whole",
    starvedMinutes: "number",
    heavyBacklog: "whole",
    underutilizedMinutes: "number",
    underutilizedShare: "number",
    underutilizedAgents: "whole",
    feedbackMinutes: "number",
    requestOpenHours: "number",
  });
  if (!(health.underutilizedShare > 0 && health.underutilizedShare <= 1)) throw new ConfigError("health.underutilizedShare must be above 0 and at most 1");
  if (escalation !== undefined) {
    health.escalation = parseFields(escalation, "health.escalation", base.escalation, { enabled: "boolean", afterMinutes: "number", repeatMinutes: "number", maxPasses: "whole" });
    if (!(health.escalation.repeatMinutes > 0)) throw new ConfigError("health.escalation.repeatMinutes must be above 0");
    if (health.escalation.maxPasses < 1) throw new ConfigError("health.escalation.maxPasses must be at least 1");
  }
  if (notify === null || notify === false) delete health.notify;
  else if (notify !== undefined) {
    const parsed = parseFields(notify, "health.notify", { minSeverity: "critical" } as HealthNotifyConfig, { command: "string", webhook: "string", minSeverity: "string" });
    if (!(HEALTH_SEVERITIES as readonly string[]).includes(parsed.minSeverity)) throw new ConfigError(`health.notify.minSeverity must be one of ${HEALTH_SEVERITIES.map((item) => `"${item}"`).join(", ")}`);
    if (!parsed.command && !parsed.webhook) throw new ConfigError("health.notify needs a command or a webhook");
    if (parsed.webhook && !/^https?:\/\//.test(parsed.webhook)) throw new ConfigError("health.notify.webhook must be an http(s) URL");
    health.notify = parsed;
  }
  return health;
}

function parseNotify(raw: unknown, base: Config["notify"]): Config["notify"] {
  if (!isObject(raw)) throw new ConfigError("notify must be an object");
  for (const key of Object.keys(raw)) if (key !== "human") throw new ConfigError(`notify.${key} is not a setting: use human`);
  if (raw.human === undefined) return base;
  const human = parseFields(raw.human, "notify.human", base.human, { maxPerHour: "whole", command: "string", webhook: "string" });
  if (human.webhook && !/^https?:\/\//.test(human.webhook)) throw new ConfigError("notify.human.webhook must be an http(s) URL");
  return { human };
}

function parseRequests(raw: unknown, base: RequestsConfig): RequestsConfig {
  const requests = parseFields(raw, "requests", base, { secretsDir: "string", checkMinutes: "number", commandChecks: "boolean", cli: "string", ssh: "string" });
  if (!(requests.checkMinutes > 0)) throw new ConfigError("requests.checkMinutes must be above 0");
  if (/['\n]/.test(requests.cli) || (requests.ssh !== undefined && /['\n]/.test(requests.ssh))) throw new ConfigError("requests.cli and requests.ssh must not contain single quotes or newlines");
  return requests;
}

function parseAdmission(raw: unknown, base: AdmissionConfig): AdmissionConfig {
  if (typeof raw === "boolean") return { ...base, fit: raw, adaptive: raw };
  const admission = parseFields(raw, "resources.admission", base, { fit: "boolean", adaptive: "boolean", reapsPerHour: "number", minAgents: "whole", stepMinutes: "number" });
  if (admission.minAgents < 1) throw new ConfigError("resources.admission.minAgents must be at least 1");
  return admission;
}

function parseMerge(raw: unknown, current: MergeConfig): MergeConfig {
  if (!isObject(raw)) throw new ConfigError("merge must be an object");
  const allowed = ["mode", "promote", "conflictRetries", "derived", "union", "loopAfter", "maxMergeTasks", "batch"];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw new ConfigError(`merge.${key} is not a setting: use ${allowed.join(", ")}`);
  const merge: MergeConfig = {
    ...current,
    promote: { ...current.promote },
    derived: current.derived.map((rule) => ({ ...rule, paths: [...rule.paths] })),
    union: [...current.union],
    batch: { ...current.batch },
  };
  if (raw.mode !== undefined) {
    const mode = MERGE_MODES.find((candidate) => candidate === raw.mode);
    if (!mode) throw new ConfigError(`merge.mode must be one of ${MERGE_MODES.map((item) => `"${item}"`).join(", ")}`);
    merge.mode = mode;
  }
  if (raw.promote !== undefined) merge.promote = parsePromote(raw.promote, current.promote);
  if (raw.batch !== undefined) merge.batch = parseMergeBatch(raw.batch, current.batch);
  for (const [key, min] of [["conflictRetries", 0], ["loopAfter", 1], ["maxMergeTasks", 0]] as const) {
    if (raw[key] === undefined) continue;
    const value = expectNumber(raw[key], `merge.${key}`, min);
    if (!Number.isInteger(value)) throw new ConfigError(`merge.${key} must be a whole number`);
    merge[key] = value;
  }
  if (raw.union !== undefined) {
    if (!Array.isArray(raw.union) || raw.union.some((item) => typeof item !== "string" || !item.trim())) throw new ConfigError("merge.union must be a list of globs");
    merge.union = [...(raw.union as string[])];
  }
  if (raw.derived !== undefined) {
    if (!Array.isArray(raw.derived)) throw new ConfigError("merge.derived must be an array");
    merge.derived = raw.derived.map((entry, index) => parseDerivedRule(entry, `merge.derived[${index}]`));
  }
  return merge;
}

function parseArtifacts(raw: unknown, current: ArtifactsConfig): ArtifactsConfig {
  if (typeof raw === "boolean") return { ...current, enabled: raw };
  if (!isObject(raw)) throw new ConfigError("artifacts must be an object or a boolean");
  const artifacts = { ...current };
  for (const key of Object.keys(raw)) if (!["enabled", "watch", "ignore", "transcode"].includes(key)) throw new ConfigError(`artifacts.${key} is not a setting: use enabled, watch, ignore or transcode`);
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("artifacts.enabled must be true or false");
    artifacts.enabled = raw.enabled;
  }
  for (const key of ["watch", "ignore"] as const) {
    const value = raw[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((item) => typeof item !== "string" || !item.trim())) throw new ConfigError(`artifacts.${key} must be a list of globs`);
    artifacts[key] = value as string[];
  }
  if (raw.transcode !== undefined) {
    if (raw.transcode !== "auto" && raw.transcode !== "off") throw new ConfigError(`artifacts.transcode must be "auto" or "off"`);
    artifacts.transcode = raw.transcode;
  }
  return artifacts;
}

const HEAVY_KEYS = ["enabled", "commands", "gates", "defaultEstimateMB", "notifyHeaviest", "maxWaitSeconds", "maxGates", "minGates", "gateCpuPercent", "gateStepSeconds", "starvedGateMinutes", "maxCommandGB", "maxCommandMinutes"];
const REAPER_KEYS = ["enabled", "estimateFactor", "maxAgentGB", "hungMinutes", "pressureGraceMinutes", "maxRepeats"];

function parseReaper(raw: unknown, current: ReaperConfig): ReaperConfig {
  if (typeof raw === "boolean") return { ...current, enabled: raw };
  if (!isObject(raw)) throw new ConfigError("resources.reaper must be an object or a boolean");
  for (const key of Object.keys(raw)) {
    if (!REAPER_KEYS.includes(key)) throw new ConfigError(`resources.reaper.${key} is not a setting: use ${REAPER_KEYS.slice(0, -1).join(", ")} or ${REAPER_KEYS.at(-1)}`);
  }
  const reaper = { ...current };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("resources.reaper.enabled must be true or false");
    reaper.enabled = raw.enabled;
  }
  if (raw.estimateFactor !== undefined) {
    reaper.estimateFactor = expectNumber(raw.estimateFactor, "resources.reaper.estimateFactor", 1);
  }
  if (raw.maxAgentGB === "auto" || raw.maxAgentGB === null) delete reaper.maxAgentGB;
  else if (raw.maxAgentGB !== undefined) reaper.maxAgentGB = expectNumber(raw.maxAgentGB, "resources.reaper.maxAgentGB (a number or \"auto\")", 0);
  if (raw.hungMinutes !== undefined) reaper.hungMinutes = expectNumber(raw.hungMinutes, "resources.reaper.hungMinutes", 0);
  if (raw.pressureGraceMinutes !== undefined) reaper.pressureGraceMinutes = expectNumber(raw.pressureGraceMinutes, "resources.reaper.pressureGraceMinutes", 0);
  if (raw.maxRepeats !== undefined) {
    reaper.maxRepeats = expectNumber(raw.maxRepeats, "resources.reaper.maxRepeats", 0);
    if (!Number.isInteger(reaper.maxRepeats)) throw new ConfigError("resources.reaper.maxRepeats must be a whole number");
  }
  return reaper;
}
const RESOURCE_NUMBERS = ["sampleSeconds", "softPercent", "hardPercent", "resumePercent", "memoryPressure", "memoryPressureFull", "processSoftPercent", "processHardPercent"] as const;

function parseResources(raw: unknown, current: ResourcesConfig): ResourcesConfig {
  if (typeof raw === "boolean") return { ...current, enabled: raw };
  if (!isObject(raw)) throw new ConfigError("resources must be an object or a boolean");
  const resources: ResourcesConfig = { ...current, heavy: { ...current.heavy }, disk: { ...current.disk }, reaper: { ...current.reaper }, admission: { ...current.admission } };
  const sections = ["enabled", "heavy", "disk", "reaper", "admission"];
  for (const key of Object.keys(raw)) {
    if (!sections.includes(key) && !(RESOURCE_NUMBERS as readonly string[]).includes(key)) throw new ConfigError(`resources.${key} is not a setting: use ${sections.join(", ")} or ${RESOURCE_NUMBERS.join(", ")}`);
  }
  if (raw.disk !== undefined) resources.disk = parseDisk(raw.disk, resources.disk);
  if (raw.reaper !== undefined) resources.reaper = parseReaper(raw.reaper, resources.reaper);
  if (raw.admission !== undefined) resources.admission = parseAdmission(raw.admission, resources.admission);
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("resources.enabled must be true or false");
    resources.enabled = raw.enabled;
  }
  for (const key of RESOURCE_NUMBERS) {
    if (raw[key] === undefined) continue;
    const value = expectNumber(raw[key], `resources.${key}`, key === "sampleSeconds" ? 1 : 0);
    if (key !== "sampleSeconds" && value > 100) throw new ConfigError(`resources.${key} is a percentage (0-100)`);
    resources[key] = value;
  }
  if (!(resources.resumePercent < resources.softPercent && resources.softPercent <= resources.hardPercent)) {
    throw new ConfigError("resources: resumePercent must be below softPercent, and softPercent at most hardPercent");
  }
  if (resources.processSoftPercent > resources.processHardPercent) throw new ConfigError("resources.processSoftPercent must be at most processHardPercent");
  if (raw.heavy !== undefined) {
    const heavy = raw.heavy;
    if (typeof heavy === "boolean") resources.heavy.enabled = heavy;
    else {
      if (!isObject(heavy)) throw new ConfigError("resources.heavy must be an object or a boolean");
      for (const key of Object.keys(heavy)) {
        if (!HEAVY_KEYS.includes(key)) throw new ConfigError(`resources.heavy.${key} is not a setting: use ${HEAVY_KEYS.slice(0, -1).join(", ")} or ${HEAVY_KEYS.at(-1)}`);
      }
      for (const key of ["enabled", "gates"] as const) {
        if (heavy[key] === undefined) continue;
        if (typeof heavy[key] !== "boolean") throw new ConfigError(`resources.heavy.${key} must be true or false`);
        resources.heavy[key] = heavy[key];
      }
      if (heavy.commands !== undefined) {
        if (!Array.isArray(heavy.commands) || heavy.commands.some((name) => typeof name !== "string" || !/^[A-Za-z0-9._+-]{1,64}$/.test(name))) {
          throw new ConfigError("resources.heavy.commands must be a list of executable names (letters, digits, . _ + -)");
        }
        resources.heavy.commands = heavy.commands as string[];
      }
      if (heavy.defaultEstimateMB !== undefined) resources.heavy.defaultEstimateMB = expectNumber(heavy.defaultEstimateMB, "resources.heavy.defaultEstimateMB", 1);
      if (heavy.notifyHeaviest !== undefined) resources.heavy.notifyHeaviest = Math.floor(expectNumber(heavy.notifyHeaviest, "resources.heavy.notifyHeaviest", 0));
      if (heavy.maxWaitSeconds !== undefined) resources.heavy.maxWaitSeconds = Math.floor(expectNumber(heavy.maxWaitSeconds, "resources.heavy.maxWaitSeconds", 0));
      if (heavy.maxGates === "auto" || heavy.maxGates === null) delete resources.heavy.maxGates;
      else if (heavy.maxGates !== undefined) resources.heavy.maxGates = Math.floor(expectNumber(heavy.maxGates, "resources.heavy.maxGates (a number or \"auto\")", 0));
      if (heavy.minGates === "auto" || heavy.minGates === null) delete resources.heavy.minGates;
      else if (heavy.minGates !== undefined) resources.heavy.minGates = Math.floor(expectNumber(heavy.minGates, "resources.heavy.minGates", 1));
      if (heavy.gateCpuPercent !== undefined) resources.heavy.gateCpuPercent = expectNumber(heavy.gateCpuPercent, "resources.heavy.gateCpuPercent", 1);
      if (heavy.gateStepSeconds !== undefined) resources.heavy.gateStepSeconds = expectNumber(heavy.gateStepSeconds, "resources.heavy.gateStepSeconds", 0);
      if (heavy.starvedGateMinutes !== undefined) resources.heavy.starvedGateMinutes = expectNumber(heavy.starvedGateMinutes, "resources.heavy.starvedGateMinutes", 0);
      for (const key of ["maxCommandGB", "maxCommandMinutes"] as const) {
        if (heavy[key] === "auto" || heavy[key] === null) delete resources.heavy[key];
        else if (heavy[key] !== undefined) resources.heavy[key] = expectNumber(heavy[key], `resources.heavy.${key} (a number or "auto")`, 0);
      }
    }
  }
  return resources;
}

function parseDisk(raw: unknown, current: DiskConfig): DiskConfig {
  if (typeof raw === "boolean") return { ...current, enabled: raw };
  if (!isObject(raw)) throw new ConfigError("resources.disk must be an object or a boolean");
  const allowed = ["enabled", "minFreeGB", "minFreePercent", "paths"];
  for (const key of Object.keys(raw)) if (!allowed.includes(key)) throw new ConfigError(`resources.disk.${key} is not a setting: use ${allowed.join(", ")}`);
  const disk = { ...current };
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") throw new ConfigError("resources.disk.enabled must be true or false");
    disk.enabled = raw.enabled;
  }
  if (raw.minFreeGB !== undefined) disk.minFreeGB = expectNumber(raw.minFreeGB, "resources.disk.minFreeGB", 0);
  if (raw.minFreePercent !== undefined) {
    disk.minFreePercent = expectNumber(raw.minFreePercent, "resources.disk.minFreePercent", 0);
    if (disk.minFreePercent > 100) throw new ConfigError("resources.disk.minFreePercent is a percentage (0-100)");
  }
  if (raw.paths !== undefined) {
    if (!Array.isArray(raw.paths) || raw.paths.some((path) => typeof path !== "string" || !path.trim())) throw new ConfigError("resources.disk.paths must be a list of paths");
    disk.paths = raw.paths as string[];
  }
  return disk;
}

function parseProcesses(raw: unknown, current: ProcessesConfig): ProcessesConfig {
  if (typeof raw === "boolean") return { ...current, reapOnExit: raw };
  if (!isObject(raw)) throw new ConfigError("processes must be an object or a boolean");
  const processes: ProcessesConfig = { ...current };
  for (const key of Object.keys(raw)) {
    if (!["reapOnExit", "graceSeconds", "docker", "guardKills"].includes(key)) throw new ConfigError(`processes.${key} is not a setting: use reapOnExit, graceSeconds, docker or guardKills`);
  }
  for (const key of ["reapOnExit", "docker", "guardKills"] as const) {
    if (raw[key] === undefined) continue;
    if (typeof raw[key] !== "boolean") throw new ConfigError(`processes.${key} must be true or false`);
    processes[key] = raw[key];
  }
  if (raw.graceSeconds !== undefined) {
    processes.graceSeconds = expectNumber(raw.graceSeconds, "processes.graceSeconds", 0);
    if (processes.graceSeconds > 600) throw new ConfigError("processes.graceSeconds must be at most 600");
  }
  return processes;
}

const TEST_KEYS = ["fast", "affected", "smoke", "merge", "final", "finalEvery"];

function commandList(value: unknown, field: string): string[] {
  return tierEntries(value).map((entry, index) => {
    if (typeof entry !== "string" || !entry.trim()) throw new ConfigError(`${field}[${index}] must be a non-empty shell command`);
    return entry;
  });
}

function parseAffected(value: unknown): AffectedTests[] {
  return tierEntries(value).map((entry, index) => {
    const field = `tests.affected[${index}]`;
    if (!isObject(entry)) throw new ConfigError(`${field} must be an object like { "paths": ["src/m3/**"], "run": "npm test -- m3" }`);
    for (const key of Object.keys(entry)) {
      if (key !== "paths" && key !== "run" && key !== "timeoutMinutes") throw new ConfigError(`${field}.${key} is not a setting: use paths, run and timeoutMinutes`);
    }
    const paths = tierEntries(entry.paths).map((glob, at) => {
      if (typeof glob !== "string") throw new ConfigError(`${field}.paths[${at}] must be a path glob`);
      try {
        return normalizePathGlob(glob);
      } catch (error) {
        if (error instanceof TargetError) throw new ConfigError(`${field}.paths[${at}]: ${error.message}`);
        throw error;
      }
    });
    if (paths.length === 0) throw new ConfigError(`${field}.paths must list at least one path glob`);
    const run = commandList(entry.run, `${field}.run`);
    if (run.length === 0) throw new ConfigError(`${field}.run must list at least one command`);
    const affected: AffectedTests = { paths, run };
    if (entry.timeoutMinutes !== undefined) affected.timeoutMinutes = expectNumber(entry.timeoutMinutes, `${field}.timeoutMinutes`, 1);
    return affected;
  });
}

const CONTEXT_KEYS = ["compactAtTokens", "strategy", "maxToolOutputTokens", "pollSeconds"];

function parseContext(raw: unknown, current: ContextConfig): ContextConfig {
  if (!isObject(raw)) throw new ConfigError("context must be an object");
  const context = { ...current };
  for (const key of Object.keys(raw)) if (!CONTEXT_KEYS.includes(key)) throw new ConfigError(`context.${key} is not a setting: use ${CONTEXT_KEYS.join(", ")}`);
  if (raw.compactAtTokens !== undefined) {
    const tokens = expectNumber(raw.compactAtTokens, "context.compactAtTokens", 10_000);
    if (!Number.isInteger(tokens)) throw new ConfigError("context.compactAtTokens must be a whole number of tokens");
    context.compactAtTokens = tokens;
  }
  if (raw.strategy !== undefined) {
    if (raw.strategy !== "native" && raw.strategy !== "fresh") throw new ConfigError('context.strategy must be "native" or "fresh"');
    context.strategy = raw.strategy;
  }
  if (raw.maxToolOutputTokens !== undefined) {
    const tokens = expectNumber(raw.maxToolOutputTokens, "context.maxToolOutputTokens", 0);
    if (!Number.isInteger(tokens) || (tokens > 0 && tokens < 500)) throw new ConfigError("context.maxToolOutputTokens must be 0 (the CLIs' defaults) or a whole number of tokens, at least 500");
    context.maxToolOutputTokens = tokens;
  }
  if (raw.pollSeconds !== undefined) context.pollSeconds = Math.floor(expectNumber(raw.pollSeconds, "context.pollSeconds", 30));
  return context;
}

function parseTests(raw: unknown): TestTiers {
  if (!isObject(raw)) throw new ConfigError("tests must be an object with fast, affected, smoke, merge, final or finalEvery");
  for (const key of Object.keys(raw)) {
    if (!TEST_KEYS.includes(key)) throw new ConfigError(`tests.${key} is not a tier: use ${TEST_KEYS.join(", ")}`);
  }
  const commands = (tier: "smoke" | "merge" | "final") =>
    tierEntries(raw[tier]).map((entry, index) => {
      const gate = parseGate(entry, `tests.${tier}[${index}]`);
      if (gate.type !== "command") throw new ConfigError(`tests.${tier}[${index}]: tiers hold test commands, so only commands apply (has-commits belongs in "gates")`);
      return gate;
    });
  const tests: TestTiers = { fast: commandList(raw.fast, "tests.fast"), affected: parseAffected(raw.affected), smoke: commands("smoke"), merge: commands("merge"), final: commands("final") };
  if (raw.finalEvery !== undefined) {
    const every = expectNumber(raw.finalEvery, "tests.finalEvery", 1);
    if (!Number.isInteger(every)) throw new ConfigError("tests.finalEvery must be a whole number of merges");
    tests.finalEvery = every;
  }
  return tests;
}

/**
 * What a task branch must pass before it merges, besides its affected tests: `gates`, the smoke
 * set, then the merge tier.
 */
export function mergeGates(config: Pick<Config, "gates" | "tests">): GateConfig[] {
  return [...config.gates, ...config.tests.smoke, ...config.tests.merge];
}

export function mergeInQueue(config: Pick<Config, "merge">): boolean {
  return config.merge.mode === "mergeInQueue";
}

/**
 * In "mergeInQueue" mode, the commands a promotion runs on the queue's head: the per-merge command
 * gates (`gates`, the smoke set, the merge tier), then `integrationGates.gates`. The tests
 * `tests.affected` maps to the files changed since the last green commit are added per promotion.
 */
export function promotionGates(config: Pick<Config, "gates" | "tests" | "integrationGates">): CommandGateConfig[] {
  const commands = mergeGates(config).filter((gate): gate is CommandGateConfig => gate.type === "command");
  return [...commands, ...(config.integrationGates?.gates ?? [])];
}

/** Whether a "mergeInQueue" run has anything to test when promoting; without it the queue's head lands at completion as before. */
export function promotes(config: Pick<Config, "merge" | "gates" | "tests" | "integrationGates">): boolean {
  return mergeInQueue(config) && (promotionGates(config).length > 0 || config.tests.affected.length > 0);
}

/** When this config's integration checks or promotions start, for the run log; undefined when none run. */
export function checkSchedule(config: Pick<Config, "merge" | "gates" | "tests" | "integrationGates">): CheckSchedule | undefined {
  if (promotes(config)) {
    const { everyMerges, everyMinutes, onIdle } = config.merge.promote;
    return { ...(everyMerges !== undefined ? { everyMerges } : {}), ...(everyMinutes !== undefined ? { everyMinutes } : {}), onIdle };
  }
  const gates = mergeInQueue(config) ? undefined : config.integrationGates;
  if (!gates) return undefined;
  return { ...(gates.everyMerges !== undefined ? { everyMerges: gates.everyMerges } : {}), ...(gates.everyMinutes !== undefined ? { everyMinutes: gates.everyMinutes } : {}) };
}

/** Everything the integration branch must pass before the run completes: `completionGates`, then the final tier. */
export function finalGates(config: Pick<Config, "completionGates" | "tests">): CommandGateConfig[] {
  return [...config.completionGates, ...config.tests.final];
}

/** Plain-language warnings about missing quality gates, for doctor and the start of a run. */
export function gateWarnings(config: Pick<Config, "gates" | "completionGates" | "tests"> & Partial<Pick<Config, "merge" | "integrationGates">>): string[] {
  const warnings: string[] = [];
  const queue = config.merge !== undefined && mergeInQueue({ merge: config.merge });
  if (queue && promotionGates({ ...config, integrationGates: config.integrationGates }).length === 0 && config.tests.affected.length === 0) {
    warnings.push(
      `Nothing tests the merge queue: no command gate is configured, so the integration branch lands at completion untested. Add one, e.g. "tests": { "merge": "npm test" }, or run \`${PRODUCT_NAME} init\` for suggestions.`,
    );
  } else if (!queue && !mergeGates(config).some((gate) => gate.type === "command") && config.tests.affected.length === 0) {
    warnings.push(
      `Merges are only checked for commits: no command gate is configured, so nothing tests a task before it merges. Add one, e.g. "tests": { "merge": "npm test" }, or run \`${PRODUCT_NAME} init\` for suggestions.`,
    );
  }
  if (queue && config.integrationGates && (config.integrationGates.everyMerges !== undefined || config.integrationGates.everyMinutes !== undefined)) {
    warnings.push(`merge.mode is "mergeInQueue": integrationGates.gates run with every promotion, on the merge.promote schedule; integrationGates.everyMerges, everyMinutes and onFail are not used. Set merge.mode to "gated" to keep them.`);
  }
  if (finalGates(config).length === 0) {
    warnings.push(
      `No completion gate: the run is marked complete on the planner's word. Add "tests": { "final": "npm test" } to require your acceptance checks to pass on the integration branch first.`,
    );
  }
  return warnings;
}

/** "has-commits, `pnpm test`, `npx playwright test --shard={shard}/{total}` (4 shards)" */
export function describeGates(gates: readonly GateConfig[]): string {
  return gates.map((gate) => (gate.type === "command" ? `\`${gate.run}\`${gate.shards ? ` (${gate.shards} shards)` : ""}` : gate.type)).join(", ") || "none";
}

export function describeIntegrationGates(config: Pick<Config, "integrationGates">): string | undefined {
  const integration = config.integrationGates;
  if (!integration) return undefined;
  const gates = describeGates(integration.gates);
  let when = " at completion";
  if (integration.everyMerges !== undefined || integration.everyMinutes !== undefined) {
    const parts: string[] = [];
    if (integration.everyMerges !== undefined) parts.push(`${integration.everyMerges} merges`);
    if (integration.everyMinutes !== undefined) parts.push(`${integration.everyMinutes} minutes`);
    when = ` every ${parts.join(" or ")}`;
  }
  return `${gates}${when} (on failure: ${integration.onFail})`;
}

/** "`npm test`, the affected tests; every 6 merges, when idle, at completion (on failure: report)" */
export function describePromotion(config: Pick<Config, "merge" | "gates" | "tests" | "integrationGates">): string {
  const { promote } = config.merge;
  const gates = [...promotionGates(config).map((gate) => describeGates([gate])), ...(config.tests.affected.length > 0 ? ["the tests mapped to the files changed since the last green commit"] : [])];
  if (gates.length === 0) return "none (the queue lands at completion untested)";
  const when = [...(promote.everyMerges !== undefined ? [`${promote.everyMerges} ${promote.everyMerges === 1 ? "merge" : "merges"}`] : []), ...(promote.everyMinutes !== undefined ? [`${promote.everyMinutes} minutes`] : [])];
  const schedule = [...(when.length > 0 ? [`every ${when.join(" or ")}`] : []), ...(promote.onIdle ? ["when idle"] : []), "at completion"].join(", ");
  return `${gates.join(", ")}; ${schedule} (on failure: ${promote.onFail})`;
}

/** Merges a parsed JSON config over defaults, validating every field it touches. */
export function mergeConfig(base: Config, raw: unknown): Config {
  if (!isObject(raw)) throw new ConfigError("Config root must be an object");
  const config: Config = structuredClone(base);
  if (raw.roles !== undefined) {
    if (!isObject(raw.roles)) throw new ConfigError("roles must be an object");
    for (const [name, role] of Object.entries(raw.roles)) {
      config.roles[name] = parseRole(role, `roles.${name}`);
      const scope = parseScopeFields(role as Record<string, Json>, `roles.${name}`);
      if (scope) config.env.profiles[name] = scope;
      if (name === "planner" || name === "worker") markExplicit(config, name);
    }
  }
  if (raw.concurrency !== undefined) {
    config.concurrency = expectNumber(raw.concurrency, "concurrency", 1);
    markExplicit(config, "concurrency");
  }
  if (raw.budget !== undefined) {
    if (!isObject(raw.budget)) throw new ConfigError("budget must be an object");
    const budget = raw.budget;
    if (budget.maxCostUsd !== undefined) config.budget.maxCostUsd = expectNumber(budget.maxCostUsd, "budget.maxCostUsd", 0);
    if (budget.maxTokens !== undefined) config.budget.maxTokens = expectNumber(budget.maxTokens, "budget.maxTokens", 0);
    if (budget.maxWallMinutes !== undefined) config.budget.maxWallMinutes = expectNumber(budget.maxWallMinutes, "budget.maxWallMinutes", 1);
    if (budget.taskTimeoutMinutes !== undefined) {
      config.budget.taskTimeoutMinutes = expectNumber(budget.taskTimeoutMinutes, "budget.taskTimeoutMinutes", 1);
    }
    if (budget.stopGraceMinutes !== undefined) {
      config.budget.stopGraceMinutes = expectNumber(budget.stopGraceMinutes, "budget.stopGraceMinutes", 0);
    }
  }
  if (raw.gates !== undefined) {
    if (!Array.isArray(raw.gates)) throw new ConfigError("gates must be an array");
    config.gates = raw.gates.map((gate, index) => parseGate(gate, `gates[${index}]`));
  }
  if (raw.completionGates !== undefined) {
    if (!Array.isArray(raw.completionGates)) throw new ConfigError("completionGates must be an array");
    config.completionGates = raw.completionGates.map((gate, index) => parseCompletionGate(gate, `completionGates[${index}]`));
  }
  if (raw.integrationGates !== undefined) config.integrationGates = parseIntegrationGates(raw.integrationGates);
  if (raw.tests !== undefined) config.tests = parseTests(raw.tests);
  if (raw.handoff !== undefined) config.handoff = parseHandoffConfig(raw.handoff, config.handoff);
  if (raw.maxAttempts !== undefined) config.maxAttempts = expectNumber(raw.maxAttempts, "maxAttempts", 1);
  if (raw.recovery !== undefined) config.recovery = parseRecovery(raw.recovery, config.recovery);
  if (raw.fork !== undefined) config.fork = parseFork(raw.fork, config.fork);
  if (raw.spawn !== undefined) config.spawn = parseSpawn(raw.spawn, config.spawn);
  if (raw.replan !== undefined) config.replan = parseReplan(raw.replan, config.replan);
  if (raw.planning !== undefined) config.planning = parsePlanning(raw.planning, config.planning);
  if (raw.maxPlanRevisions !== undefined) config.maxPlanRevisions = expectNumber(raw.maxPlanRevisions, "maxPlanRevisions", 0);
  if (raw.memoryBudgetChars !== undefined) config.memoryBudgetChars = expectNumber(raw.memoryBudgetChars, "memoryBudgetChars", 1000);
  if (raw.backends !== undefined) {
    if (!isObject(raw.backends)) throw new ConfigError("backends must be an object");
    for (const [name, settings] of Object.entries(raw.backends)) {
      if (!isObject(settings)) throw new ConfigError(`backends.${name} must be an object`);
      config.backends[name] = {
        command: typeof settings.command === "string" ? settings.command : undefined,
        commandSource: typeof settings.command === "string" ? "config" : undefined,
        ...parseMcp(settings, name),
        extraArgs: Array.isArray(settings.extraArgs) ? settings.extraArgs.map(String) : undefined,
        settingSources: typeof settings.settingSources === "string" ? settings.settingSources : undefined,
        sandbox: parseSandbox(settings.sandbox, name),
        backgroundTasks: parseBackgroundTasks(settings.backgroundTasks, name),
        promptCacheTtl: parsePromptCacheTtl(settings.promptCacheTtl, name),
        steering: parseSteering(settings.steering, name),
        tokenRatePerMTok: parseTokenRate(settings.tokenRatePerMTok, name),
      };
      const scope = parseScopeFields(settings, `backends.${name}`);
      if (scope) config.env.backends[name] = scope;
    }
  }
  if (raw.pricing !== undefined) {
    if (!isObject(raw.pricing)) throw new ConfigError("pricing must be an object");
    for (const [model, price] of Object.entries(raw.pricing)) {
      if (!isObject(price)) throw new ConfigError(`pricing.${model} must be an object`);
      const optional = (key: "cachedInputPerMTok" | "cacheWritePerMTok" | "cacheWrite1hPerMTok"): number | undefined =>
        price[key] === undefined ? undefined : expectNumber(price[key], `pricing.${model}.${key}`, 0);
      config.pricing[model] = {
        inputPerMTok: expectNumber(price.inputPerMTok, `pricing.${model}.inputPerMTok`, 0),
        outputPerMTok: expectNumber(price.outputPerMTok, `pricing.${model}.outputPerMTok`, 0),
        cachedInputPerMTok: optional("cachedInputPerMTok"),
        cacheWritePerMTok: optional("cacheWritePerMTok"),
        cacheWrite1hPerMTok: optional("cacheWrite1hPerMTok"),
      };
    }
  }
  if (raw.env !== undefined) config.env = parseEnv(raw.env, config.env);
  if (typeof raw.worktreeRoot === "string") config.worktreeRoot = raw.worktreeRoot;
  if (raw.preflight !== undefined) {
    if (typeof raw.preflight !== "boolean") throw new ConfigError("preflight must be a boolean");
    config.preflight = raw.preflight;
  }
  if (raw.solo !== undefined) {
    if (typeof raw.solo !== "boolean") throw new ConfigError("solo must be a boolean");
    config.solo = raw.solo;
  }
  if (raw.waitForUser !== undefined) {
    if (typeof raw.waitForUser !== "boolean") throw new ConfigError("waitForUser must be a boolean");
    config.waitForUser = raw.waitForUser;
  }
  if (raw.autonomy !== undefined) config.autonomy = parseAutonomy(raw.autonomy, "autonomy");
  checkAutonomy(config);
  if (raw.health !== undefined) config.health = parseHealth(raw.health, config.health);
  if (raw.notify !== undefined) config.notify = parseNotify(raw.notify, config.notify);
  if (raw.requests !== undefined) config.requests = parseRequests(raw.requests, config.requests);
  if (raw.ideas !== undefined) config.ideas = parseIdeas(raw.ideas);
  if (raw.land !== undefined) {
    if (typeof raw.land !== "boolean") throw new ConfigError("land must be a boolean");
    config.land = raw.land;
  }
  if (raw.caches !== undefined) config.caches = parseCaches(raw.caches, config.caches);
  if (raw.prune !== undefined) config.prune = parsePrune(raw.prune, config.prune);
  if (raw.merge !== undefined) config.merge = parseMerge(raw.merge, config.merge);
  if (raw.context !== undefined) config.context = parseContext(raw.context, config.context);
  if (raw.artifacts !== undefined) config.artifacts = parseArtifacts(raw.artifacts, config.artifacts);
  if (raw.resources !== undefined) config.resources = parseResources(raw.resources, config.resources);
  if (raw.processes !== undefined) config.processes = parseProcesses(raw.processes, config.processes);
  if (raw.cleanup !== undefined) {
    if (typeof raw.cleanup !== "string" || !(CLEANUP_POLICIES as readonly string[]).includes(raw.cleanup)) {
      throw new ConfigError(`cleanup must be one of ${CLEANUP_POLICIES.join(", ")}`);
    }
    config.cleanup = raw.cleanup as CleanupPolicy;
  }
  if (raw.workerPool !== undefined) {
    if (!Array.isArray(raw.workerPool) || raw.workerPool.length === 0) throw new ConfigError("workerPool must be a non-empty array");
    const names: string[] = [];
    raw.workerPool.forEach((entry, index) => names.push(poolEntry(config, entry, `workerPool[${index}]`, names)));
    config.workerPool = [...new Set(names)];
    const first = config.roles[names[0] as string];
    if (first && !config.explicit.includes("worker")) config.roles.worker = { ...first };
    markExplicit(config, "workers");
  }
  for (const name of config.workerPool) {
    if (!config.roles[name] || name === "planner") throw new ConfigError(`workerPool references unknown worker profile ${JSON.stringify(name)}`);
  }
  if (raw.escalation !== undefined) config.escalation = parseEscalation(config, raw.escalation);
  if (raw.subagents !== undefined) {
    config.subagents = parseSubagentPolicy(raw.subagents);
    markExplicit(config, "subagents");
  }
  if (raw.catalog !== undefined) config.catalog = parseCatalog(raw.catalog, config.catalog);
  if (raw.limits !== undefined) {
    if (!isObject(raw.limits)) throw new ConfigError("limits must be an object");
    if (raw.limits.maxAgents !== undefined) config.limits.maxAgents = expectNumber(raw.limits.maxAgents, "limits.maxAgents", 1);
    if (raw.limits.maxDepth !== undefined) config.limits.maxDepth = expectNumber(raw.limits.maxDepth, "limits.maxDepth", 0);
  }
  return config;
}

export function parseAutonomy(value: unknown, label: string): Autonomy {
  const level = AUTONOMY_LEVELS.find((candidate) => candidate === value);
  if (!level) throw new ConfigError(`${label} must be one of ${AUTONOMY_LEVELS.map((item) => `"${item}"`).join(", ")}`);
  return level;
}

/** Full autonomy never waits for the user, so it cannot be combined with waitForUser. */
export function checkAutonomy(config: Pick<Config, "autonomy" | "waitForUser">): void {
  if (config.autonomy === "full" && config.waitForUser) throw new ConfigError('autonomy "full" never waits for the user; remove waitForUser (or --wait-for-user)');
}

export function markExplicit(config: Config, setting: ExplicitSetting): void {
  if (!config.explicit.includes(setting)) config.explicit.push(setting);
}

function parseCatalog(value: unknown, base: CatalogConfig): CatalogConfig {
  if (!isObject(value)) throw new ConfigError("catalog must be an object");
  const result: CatalogConfig = structuredClone(base);
  if (value.discover !== undefined) {
    if (!Array.isArray(value.discover)) throw new ConfigError("catalog.discover must be an array of backend names");
    result.discover = value.discover.map(String);
  }
  if (value.models !== undefined) {
    if (!isObject(value.models)) throw new ConfigError("catalog.models must map backend names to model lists");
    for (const [backend, models] of Object.entries(value.models)) {
      if (!Array.isArray(models)) throw new ConfigError(`catalog.models.${backend} must be an array`);
      result.models[backend] = models.map(String);
    }
  }
  if (value.probeCacheHours !== undefined) result.probeCacheHours = expectNumber(value.probeCacheHours, "catalog.probeCacheHours", 0);
  if (value.plannerPreference !== undefined) {
    if (!Array.isArray(value.plannerPreference)) throw new ConfigError("catalog.plannerPreference must be an array of backend:model strings");
    result.plannerPreference = value.plannerPreference.map((item) => parseRoleFlag(String(item)));
  }
  return result;
}

export function parseSubagentPolicy(value: unknown): SubagentPolicy {
  const policy = SUBAGENT_POLICIES.find((candidate) => candidate === value);
  if (!policy) throw new ConfigError(`subagents must be one of ${SUBAGENT_POLICIES.join(", ")}, got ${JSON.stringify(value)}`);
  return policy;
}

/** Whether workers may use subagents at all under these settings. */
export function subagentsEnabled(config: Pick<Config, "subagents" | "limits">): boolean {
  return config.subagents !== "off" && config.limits.maxDepth !== 0;
}

/** Loads config from an explicit path or the first default location found in the repo. */
export function loadConfig(repo: string, explicitPath?: string): { config: Config; path?: string } {
  const candidates = explicitPath ? [explicitPath] : CONFIG_FILENAMES.map((name) => join(repo, name));
  for (const path of candidates) {
    if (!existsSync(path)) {
      if (explicitPath) throw new ConfigError(`Config file not found: ${path}`);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      if (error instanceof SyntaxError) throw new ConfigError(`Invalid JSON in ${path}: ${error.message}`);
      throw error;
    }
    return { config: mergeConfig(DEFAULT_CONFIG, raw), path };
  }
  return { config: structuredClone(DEFAULT_CONFIG) };
}

/** Parses `backend:model` shorthand used by CLI flags. */
export function parseRoleFlag(value: string): RoleProfile {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) {
    throw new ConfigError(`Expected backend:model, got ${JSON.stringify(value)}`);
  }
  return { backend: value.slice(0, separator), model: value.slice(separator + 1) };
}

/** Adds a pool runner as a role profile named after its backend (suffixed when the name is taken). */
function addPoolRunner(config: Config, entry: RoleProfile, taken: readonly string[]): string {
  const existing = taken.find((name) => config.roles[name]?.backend === entry.backend && config.roles[name]?.model === entry.model);
  if (existing) return existing;
  const free = (name: string): boolean => !taken.includes(name) && name !== "planner" && name !== "worker" && config.roles[name] === undefined;
  let name = entry.backend;
  for (let index = 2; !free(name); index++) name = `${entry.backend}-${index}`;
  config.roles[name] = entry;
  return name;
}

/**
 * One `workerPool` entry: a role profile name, a `backend:model` string, or an object with
 * `model` ("backend:model") and optional `description`, `effort` and `extraArgs`. Returns the
 * profile name the entry resolves to.
 */
function poolEntry(config: Config, entry: unknown, field: string, taken: readonly string[]): string {
  if (typeof entry === "string") {
    if (!entry.includes(":")) {
      if (!config.roles[entry] || entry === "planner") throw new ConfigError(`workerPool references unknown worker profile ${JSON.stringify(entry)}`);
      return entry;
    }
    return addPoolRunner(config, parseRoleFlag(entry), taken);
  }
  if (!isObject(entry) || typeof entry.model !== "string") throw new ConfigError(`${field} must be a profile name, "backend:model", or an object with "model": "backend:model"`);
  const runner = parseRoleFlag(entry.model);
  if (entry.description !== undefined && typeof entry.description !== "string") throw new ConfigError(`${field}.description must be a string`);
  return addPoolRunner(
    config,
    {
      ...runner,
      effort: typeof entry.effort === "string" ? entry.effort : undefined,
      extraArgs: Array.isArray(entry.extraArgs) ? entry.extraArgs.map(String) : undefined,
      description: typeof entry.description === "string" && entry.description.trim() ? entry.description.trim() : undefined,
    },
    taken,
  );
}

/**
 * The `escalation` ladder: the same entry forms as `workerPool` (a profile name, `backend:model`,
 * or an object with `model` and optional `effort` and `extraArgs`), as profiles. An empty list
 * turns escalation off.
 */
export function parseEscalation(config: Pick<Config, "roles">, value: unknown): RoleProfile[] {
  if (!Array.isArray(value)) throw new ConfigError('escalation must be an array of "backend:model" entries, weakest first');
  const ladder = value.map((entry, index): RoleProfile => {
    const field = `escalation[${index}]`;
    if (typeof entry === "string") {
      if (entry.includes(":")) return parseRoleFlag(entry.trim());
      const role = config.roles[entry];
      if (!role || entry === "planner") throw new ConfigError(`${field} references unknown worker profile ${JSON.stringify(entry)}`);
      return { ...role };
    }
    if (!isObject(entry) || typeof entry.model !== "string") throw new ConfigError(`${field} must be a profile name, "backend:model", or an object with "model": "backend:model"`);
    return {
      ...parseRoleFlag(entry.model),
      ...(typeof entry.effort === "string" ? { effort: entry.effort } : {}),
      ...(Array.isArray(entry.extraArgs) ? { extraArgs: entry.extraArgs.map(String) } : {}),
    };
  });
  const seen = new Set<string>();
  for (const step of ladder) {
    const key = `${step.backend}:${step.model}`;
    if (seen.has(key)) throw new ConfigError(`escalation lists ${key} twice`);
    seen.add(key);
  }
  return ladder;
}

/** `--escalation backend:model,backend:model`, weakest first. */
export function applyEscalation(config: Config, spec: string): Config {
  config.escalation = parseEscalation(config, spec.split(",").map((item) => item.trim()).filter(Boolean));
  return config;
}

/**
 * Builds a worker pool from `backend:model,backend:model`. Each entry becomes a role profile named
 * after its backend (suffixed when a backend repeats); the first is also the default \`worker\`.
 */
export function applyWorkerPool(config: Config, spec: string): Config {
  const entries = spec.split(",").map((item) => item.trim()).filter(Boolean).map(parseRoleFlag);
  if (entries.length === 0) throw new ConfigError("--workers needs at least one backend:model");
  const names: string[] = [];
  for (const entry of entries) {
    let name = entry.backend;
    for (let index = 2; names.includes(name) || name === "planner"; index++) name = `${entry.backend}-${index}`;
    names.push(name);
    config.roles[name] = { ...entry };
  }
  const first = config.roles[names[0] as string];
  if (first) config.roles.worker = { ...first };
  config.workerPool = names;
  markExplicit(config, "workers");
  return config;
}

/** Profiles a planner may assign tasks to. */
export function workerProfiles(config: Pick<Config, "roles" | "workerPool">): string[] {
  return config.workerPool.length > 0 ? config.workerPool : Object.keys(config.roles).filter((name) => name !== "planner");
}
