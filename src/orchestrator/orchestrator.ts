/**
 * The orchestrator owns the run: it plans through a planner agent, schedules frozen tasks onto
 * fresh worker agents (one git worktree each), integrates finished branches one at a time and
 * re-plans on blockers, conflicts, failures or when the plan runs out. All state lives in the
 * append-only event log, so a crashed or stopped run resumes from exactly where it was.
 */
import { join, relative } from "node:path";
import { cpSync, existsSync, rmSync } from "node:fs";
import { BackendUnavailableError, classifyBackendFailure, describeBackendFailure, type BackendFailure } from "../agents/failure.js";
import { sharedCacheDirs } from "../agents/caches.js";
import { probeBackend } from "../agents/probe.js";
import { BACKENDS, type AdapterRegistry } from "../agents/registry.js";
import { checkSchedule, finalGates, gateWarnings, mergeInQueue, promotes, promotionGates, subagentsEnabled, type Config, type RoleProfile } from "../config/config.js";
import { runCompletionGates } from "./completion.js";
import { watchGateSettings } from "../resources/gate-reload.js";
import { IntegrationGates, type IntegrationChecksConfig } from "./integration-gates.js";
import { RedQueue } from "./red-queue.js";
import { RunHealth, type HealthLimits } from "./health.js";
import { ResourceRequests } from "./requests.js";
import { escalationTrigger, HealthEscalator, type EscalationRequest } from "./health-escalation.js";
import { adaptConcurrency } from "../resources/admission.js";
import { formatBytes } from "../processes/describe.js";
import { landOnBase } from "./landing.js";
import type { ResolvedEnv } from "../config/env.js";
import { EventLog, readEvents } from "../events/log.js";
import { ORCHESTRATOR_ID, PLANNER_TARGET, type LaunchActor, type PoolModel, type RunStatus, type TaskSpec } from "../events/types.js";
import { clearControl, readPrunes, readStops, removePrune, removeStop, writePruneResult } from "../steering/control.js";
import { prunePass, type PruneReport } from "../git/prune.js";
import { formatSize } from "../state/abandoned.js";
import { parseRunner } from "../plan/plan-output.js";
import { deleteRunBranches, removeRunWorktrees } from "../git/cleanup.js";
import { restoreSnapshot, wipRef } from "../git/wip.js";
import { conflictRetryInstruction, heldByConflictLoop } from "./conflicts.js";
import { installMergeRules, resolveDerivedConflicts, syncSide } from "../git/merge-rules.js";
import { Watchdog, continuationNote, previousWorker, resumableSession, retrySession, stopOrphans, type WatchedTask } from "./recovery.js";
import { ForkBases } from "./fork-base.js";
import type { AgentLaunch } from "./agent-runner.js";
import { GitError, OCTOSWARM_IDENTITY, branchExists, commonDir, reconcileWorktree, currentBranch, ensureGitIdentity, ensureOrphanWorktree, ensureWorktree, excludePatterns, git, gitVersion, headSha, isAncestor, repoRoot } from "../git/git.js";
import { removeStaleLocks } from "../git/locks.js";
import { seedDependencies } from "../git/seed.js";
import { logger } from "../log.js";
import { PRODUCT_NAME, PRODUCT_VERSION, STATE_DIR } from "../name.js";
import { readyTasks, stuckTasks } from "../plan/dag.js";
import { softlyBlocked, type SoftlyBlocked } from "../plan/analysis.js";
import { activeLeases, answersSincePlan, applyEvent, createRunState, foldEvents, needsYouCount, openDecisions, queuedSteers, wallTimeMs, type RunState, type SteerRecord } from "../state/run-state.js";
import {
  acquireLock,
  createRunDir,
  newRunId,
  readManifest,
  releaseLock,
  runPaths,
  runsDir,
  writeManifest,
  type RunManifest,
  type RunPaths,
} from "../state/run-store.js";
import { isSettled } from "../state/task-machine.js";
import { answerSection, answersForPlanner, forkHeader, hashText, joinBrief, retryBrief, testTiersForBrief, workerBriefParts } from "./briefs.js";
import { applyInbox } from "./answers.js";
import { readInbox } from "../answers/inbox.js";
import { PLANNER_PREFERENCE, availableRunners, buildCatalog, choosePlanner, modelEntry, renderCatalog, runnersInText, type Catalog } from "../catalog/catalog.js";
import type { ProbeResult } from "../agents/probe.js";
import { priceUsage } from "../config/pricing.js";
import { adapterPricing } from "../agents/adapter.js";
import { RunContext } from "./context.js";
import { handoffEnabled, WorkerHandoff } from "./handoff.js";
import { BLOCKED_FILE, HANDOFF_FILE, acceptAsIs, integrate, mergeTarget, type IntegrationResult, type TaskCompletion } from "./integration.js";
import { ManagedAgents } from "./managed.js";
import { gb, type PressureLevel } from "../resources/governor.js";
import type { ResourceCounts } from "../resources/service.js";
import { SteeringService } from "./steering.js";
import { PlannerError, pendingFeedback, planSolo, runEscalation, runPlanning, tasksNamedIn } from "./planning.js";
import { agentsSpawned, planOutcome } from "./right-sizing.js";
import { runTitle } from "../state/goal.js";

/** A failed attempt with a larger context than this is retried fresh, not continued (without `context.compactAtTokens`). */
const RETRY_CONTEXT_LIMIT = 120_000;

export interface OrchestratorOptions {
  repo: string;
  config: Config;
  configPath?: string;
  env: ResolvedEnv;
  registry: AdapterRegistry;
  /** `octoswarm run --title`. */
  title?: string;
  /** Who started this session, recorded in run_started or run_resumed. */
  launch?: LaunchActor;
}

export interface RunOutcome {
  runId: string;
  status: Exclude<RunStatus, "running">;
  reason: string;
  state: RunState;
  integrationBranch: string;
}

const ANSWER_TRIGGER = "The user answered a blocked task or a decision.";
const FEEDBACK_TRIGGER = "The user sent you feedback.";
const MAIL_TRIGGER = "Agents sent the orchestrator mail (below). Act on what needs acting on.";
const DECISIONS_TRIGGER = "Workers raised decisions for the user (under Needs a decision in memory). Settle the ones you can yourself and record them in `decisions`; leave the rest for the user.";
const AUTONOMOUS_DECISIONS_TRIGGER = "Workers asked questions (listed below). Nobody asks the user in this run: decide each one yourself in `answers`.";
/** Triggers that carry something the user or an agent said, so the planner sees it before more work starts. */
const HEARD_TRIGGERS = [ANSWER_TRIGGER, FEEDBACK_TRIGGER];
/** Backoff between planning passes that produced no valid plan: 30 s doubling, at most 5 min. */
export const planRetry = { baseMs: 30_000, maxMs: 5 * 60_000 };
const ANSWER_POLL_MS = 500;
const CONTROL_POLL_MS = 300;
/** How often an event log that refuses writes (disk full) is tried again. */
const LOG_RETRY_MS = 15_000;
/** How often running processes are checked for runaways (a full process scan with markers). */
const RUNAWAY_LOOK_MS = 10_000;
/** How often the run watch looks (red queue timers, adaptive limit, run health). */
const WATCH_MS = 60_000;
const DIRECT_TASK_REASON = "Added by the user and run as written, without planning.";
/** Completion gate failures in a row after which the run fails instead of asking the planner again. */
const MAX_COMPLETION_FAILURES = 3;
/** An agent's CLI dying by SIGKILL this soon after an OOM kill was counted is taken as killed for memory. */
const OOM_ATTRIBUTION_MS = 90_000;
/** OOM-killed attempts of one task that are requeued (and resumed) instead of counting as failures. */
const MAX_OOM_REQUEUES = 2;

export function underutilizedTrigger(waiting: readonly SoftlyBlocked[]): string {
  const lines = waiting.map((item) => `- \`${item.task}\` waits on ${item.waitsOn.map((dep) => `\`${dep}\``).join(", ")}`);
  return [
    "Workers are idle while these tasks wait only on dependencies with no stated technical need (ordering only, or disjoint owned paths with no shared interface):",
    ...lines,
    "Start them where they can run: drop the edges they do not need with `unblock`, or split the tasks they wait on so part of the work can start now. If an edge is needed after all, leave it; the waiting task needs that task's merged work.",
  ].join("\n");
}

function poolModels(pool: readonly RoleProfile[]): PoolModel[] | undefined {
  return pool.length > 0 ? pool.map((role) => ({ backend: role.backend, model: role.model, description: role.description })) : undefined;
}

const SECRET_KEY_NAMES = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "CODEX_API_KEY", "CURSOR_API_KEY", "GEMINI_API_KEY"];

export class Orchestrator {
  private readonly running = new Map<string, Promise<TaskCompletion>>();
  /** Finished attempts in their gates or waiting to merge, by task. */
  private readonly integrating = new Map<string, Promise<void>>();
  private integrationError?: unknown;
  private readonly retryReasons = new Map<string, string>();
  /** Running attempts, for the watchdog: each can be stopped on its own. */
  private readonly attempts = new Map<string, WatchedTask>();
  private watchdog?: Watchdog;
  private unwatchGates?: () => void;
  /** Tasks whose worker finished before a crash but whose merge did not. */
  private readonly reintegrate: string[] = [];
  /** Tasks started whose worker has not been spawned yet (worktree setup in progress). */
  private readonly starting = new Set<string>();
  private replanTriggers: string[] = [];
  /** Unread mail and new decisions at the last check, and when that last changed (for the quiet period). */
  private heard = { mail: 0, decisions: 0, changedAt: 0, firstAt: 0 };
  /** Tasks waiting only on soft edges while workers sit idle, since when, and the sets already raised. */
  private underused = { key: "", since: 0 };
  private readonly raisedUnderused = new Set<string>();
  /** The newest decision and the merge count the planner had seen at its last pass. */
  private seen = { decisionSeq: 0, merges: 0 };
  /** Merged tasks when the final checks last ran between merges (`tests.finalEvery`). */
  private finalCheckedAt = 0;
  /** `integrationGates`: periodic heavy checks on the integration head. */
  private integrationGates?: IntegrationGates;
  /** "mergeInQueue": classifying red promotions, owned fixes and the fix-first hold (`merge.promote.redQueue`). */
  private redQueue?: RedQueue;
  private health?: RunHealth;
  private readonly requests: ResourceRequests;
  /** Dedicated planning passes for findings that stay critical (`health.escalation`). */
  private escalator?: HealthEscalator;
  private escalationDue = false;
  private watchTimer?: NodeJS.Timeout;
  /** Heavy-command signatures stopped `maxRepeats` times that the planner was told about. */
  private readonly toldRepeats = new Set<string>();
  private stopReason?: string;
  private haltReason?: string;
  private planFailures = 0;
  private planRetryAt = 0;
  /** The planning pass running in the background, if any; one runs at a time. */
  private planning?: Promise<void>;
  /**
   * While a pass reads the user's feedback or answers: the ready tasks they name wait for it
   * (`planning.feedbackHold` "named"), or every task does ("all"). Everything else keeps starting.
   */
  private held: ReadonlySet<string> | "all" | undefined;
  /** A pass started because nothing else could run, and the task count before it. */
  private idlePass?: { planned?: boolean; before: number };
  private planError?: unknown;
  private completionFailures = 0;
  private graceTimer?: NodeJS.Timeout;
  private controlTimer?: NodeJS.Timeout;
  private pruneTimer?: NodeJS.Timeout;
  /** Prune passes run one at a time, in order. */
  private pruneChain: Promise<void> = Promise.resolve();
  private prunesQueued = 0;
  /** Tasks whose worktree or branch a prune pass is removing now; nothing starts or merges them meanwhile. */
  private readonly pruning = new Set<string>();
  private readonly context: RunContext;
  private readonly steering: SteeringService;
  private readonly managed: ManagedAgents;
  private readonly forkBases: ForkBases;
  /** Running managed agents being stopped because their caller's task ended, with the reason. */
  private readonly cancelling = new Map<string, string>();
  /** Resolves the scheduler's current wait when a managed agent is spawned. */
  private wakeLoop: () => void = () => undefined;
  /** Agents asked to hold off on heavy processes while memory was at its limit. */
  private readonly askedToEase = new Set<string>();
  /** Pending retries of an event log that refuses writes. */
  private logRetry?: Promise<undefined>;

  private constructor(
    private readonly options: OrchestratorOptions,
    root: string,
    runId: string,
    paths: RunPaths,
    log: EventLog,
    state: RunState,
    private readonly resuming: boolean,
  ) {
    this.context = new RunContext(root, runId, paths, log, state, options.config, options.env, options.registry);
    log.subscribe((event) => applyEvent(state, event));
    log.onFault((fault) => {
      if (!fault) this.wakeLoop();
    });
    this.steering = new SteeringService(this.context);
    this.context.onForwards = (steerIds) => this.steering.dispatchQueued(steerIds);
    this.context.onAccept = (taskId, reason) => {
      if (this.integrating.has(taskId) || this.running.has(taskId)) return;
      // A prune pass removing this worktree finishes first; acceptAsIs then recreates it from the branch.
      const ready = this.pruning.has(taskId) ? this.pruneChain : Promise.resolve();
      this.track(taskId, ready.then(() => acceptAsIs(this.context, taskId, previousWorker(this.context.state, taskId)?.id, reason)));
    };
    this.context.recreateWorktree = (taskId, reason) => this.recreateWorktree(taskId, reason);
    this.context.onCancelRunning = (taskId, reason) => {
      if (!this.running.has(taskId) || this.cancelling.has(taskId)) return;
      logger.info("Stopping a task the plan cancelled; it started while the planner ran", { task: taskId });
      this.cancelling.set(taskId, reason);
      this.attempts.get(taskId)?.abort();
    };
    this.managed = new ManagedAgents(this.context, {
      start: (taskId) => this.startManaged(taskId),
      refusal: () => (this.stopReason ? `the run is stopping (${this.stopReason})` : !this.agentSlotLeft() ? `agent cap reached (${this.context.limits().maxAgents})` : undefined),
      headroom: () => this.context.resources?.headroom(),
      settling: () => this.wakeLoop(),
    });
    const context = this.context;
    this.requests = new ResourceRequests({
      state,
      log,
      runDir: paths.dir,
      repo: root,
      config: options.config.requests,
      notify: options.config.notify.human,
      env: () => context.gateEnv,
      cwd: () => context.integrationWorktree,
      setTaskStatus: (taskId, status, extra) => context.setTaskStatus(taskId, status, extra),
      trigger: (text) => this.trigger(text),
    });
    this.forkBases = new ForkBases(
      { root, log, state, runner: context.runner, worktreeRoot: () => context.worktreeRoot(), integrationBranch: context.integrationBranch, stop: context.stopController.signal },
      options.config.fork,
    );
  }

  /** Creates a new run for `goal` in the repository containing `options.repo`. */
  static async create(goal: string, options: OrchestratorOptions): Promise<Orchestrator> {
    const root = await repoRoot(options.repo);
    const title = options.title?.trim() || undefined;
    const runId = newRunId(runTitle({ goal, title }));
    const paths = createRunDir(root, runId);
    const baseSha = await headSha(root);
    const log = new EventLog(paths.events);
    const state = createRunState();
    const orchestrator = new Orchestrator(options, root, runId, paths, log, state, false);
    const { config } = options;
    writeManifest(paths, {
      runId,
      product: `${PRODUCT_NAME} ${PRODUCT_VERSION}`,
      goal,
      title,
      createdAt: new Date().toISOString(),
      repo: root,
      baseSha,
      integrationBranch: orchestrator.context.integrationBranch,
      configPath: options.configPath,
      node: process.version,
      git: await gitVersion(),
      roles: config.roles,
      promptHashes: {
        ...Object.fromEntries(Object.values(orchestrator.context.templates).map((template) => [template.path, hashText(template.text)])),
      },
      envKeysPresent: SECRET_KEY_NAMES.filter((name) => Boolean(options.env.env[name])),
      sessions: [],
    });
    log.append({
      type: "run_started",
      runId,
      goal,
      title,
      repo: root,
      baseSha,
      integrationBranch: orchestrator.context.integrationBranch,
      baseBranch: await currentBranch(root),
      concurrency: config.concurrency,
      budget: { maxCostUsd: config.budget.maxCostUsd, maxTokens: config.budget.maxTokens, maxWallMinutes: config.budget.maxWallMinutes },
      subagents: config.subagents,
      limits: config.limits,
      solo: config.solo,
      ...(gateWarnings(config).length > 0 ? { warnings: gateWarnings(config) } : {}),
      workerPool: poolModels(orchestrator.context.poolProfiles()),
      ...(options.launch ? { launch: options.launch } : {}),
      ...(config.autonomy === "full" ? { autonomy: "full" as const } : {}),
      ...(mergeInQueue(config) ? { mergeMode: "mergeInQueue" as const } : {}),
      ...(checkSchedule(config) ? { checkSchedule: checkSchedule(config) } : {}),
    });
    log.append({
      type: "agent_spawned",
      agentId: ORCHESTRATOR_ID,
      role: "orchestrator",
      backend: PRODUCT_NAME,
      model: "plan-in-code",
      title: "Orchestrator",
    });
    return orchestrator;
  }

  /** Opens an existing run for resumption. */
  static async open(runId: string, options: OrchestratorOptions): Promise<Orchestrator> {
    const root = await repoRoot(options.repo);
    const paths = runPaths(join(runsDir(root), runId));
    const events = readEvents(paths.events);
    if (events.length === 0) throw new Error(`No events found for run ${runId} in ${paths.dir}`);
    const state = foldEvents(events);
    return new Orchestrator(options, root, runId, paths, new EventLog(paths.events, events), state, true);
  }

  get runId(): string {
    return this.context.runId;
  }

  get runDir(): string {
    return this.context.paths.dir;
  }

  get log(): EventLog {
    return this.context.log;
  }

  /**
   * First call stops scheduling and lets running agents finish (up to the grace period); a second
   * call kills them. `signal` names the signal that asked for the stop (SIGINT for Ctrl-C).
   */
  requestStop(reason: string, signal?: NodeJS.Signals, by?: LaunchActor): void {
    const from = signal ? `${signal}${signal === "SIGINT" ? " (Ctrl-C)" : ""} received: ` : by ? "Stop requested from the dashboard: " : "";
    if (this.stopReason) {
      logger.warn(`${from}stopping running agents now`, { run: this.runId, reason: this.stopReason });
      this.context.log.append({ type: "stop_requested", reason: this.stopReason, signal, immediate: true, ...(by ? { by } : {}) });
      this.context.stopController.abort();
      return;
    }
    this.stopReason = reason;
    const graceMs = this.options.config.budget.stopGraceMinutes * 60_000;
    const fields = { run: this.runId, reason, runningTasks: this.running.size, graceMinutes: this.options.config.budget.stopGraceMinutes };
    logger.warn(`${from}stopping the run gracefully${signal === "SIGINT" ? "; press Ctrl-C again to stop running agents now" : ""}`, fields);
    this.context.log.append({ type: "stop_requested", reason, signal, ...(by ? { by } : {}) });
    this.context.activity(`stopping: ${reason}`);
    this.graceTimer = setTimeout(() => this.context.stopController.abort(), graceMs);
    this.graceTimer.unref();
  }

  /** Takes the run lock now (execute takes it too), so a second orchestrator fails before it binds anything. */
  lock(): void {
    acquireLock(this.context.paths);
  }

  async execute(): Promise<RunOutcome> {
    const { paths } = this.context;
    acquireLock(paths);
    clearControl(paths.dir);
    try {
      await this.removeStaleLocks("startup");
      await this.ensureIdentity();
      await this.context.startCoordination();
      if (this.context.coordination) {
        this.context.coordination.service.managed = this.managed;
        this.context.coordination.service.artifacts = this.context.artifactsApi();
        this.context.coordination.service.roster = this.context.rosterApi((taskId) => this.managed.isSettling(taskId));
        this.context.coordination.service.human = this.context.humanApi();
        this.context.coordination.service.requests = this.requests.api();
      }
      await this.startResources();
      await this.recordSession();
      await this.setup();
      if (this.resuming) await this.recoverInterrupted();
      for (const warning of gateWarnings(this.options.config)) logger.warn(warning, { run: this.runId });
      this.steering.start();
      this.controlTimer = setInterval(() => this.takeControl(), CONTROL_POLL_MS);
      this.controlTimer.unref();
      const { prune } = this.options.config;
      if (prune.enabled && prune.worktrees === "auto") {
        this.pruneTimer = setInterval(() => {
          if (!this.stopReason && this.prunesQueued === 0) void this.prune("orchestrator").catch(() => undefined);
        }, prune.intervalMinutes * 60_000);
        this.pruneTimer.unref();
      }
      await this.takeAnswers({ resumed: this.resuming });
      await this.discover();
      this.watchdog = new Watchdog(this.context, () => [...this.attempts.values()]);
      this.watchdog.start();
      this.finishInterruptedMerges();
      this.startIntegrationGates();
      this.startWatch();
      const { status, reason } = await this.loop();
      this.watchdog.stop();
      if (status !== "completed") await this.checkpointUnfinished();
      return await this.finish(status, reason);
    } catch (error) {
      if (error instanceof BackendUnavailableError) {
        logger.error("Backend unavailable; stopping the run", { run: this.runId, backend: error.backend, model: error.model, kind: error.failure.kind });
        this.context.stopController.abort();
        await this.settleAll();
        return await this.finish("failed", this.resumeHint(error.message));
      }
      const message = error instanceof Error ? error.message : String(error);
      logger.error("Run failed", { run: this.runId, error: message });
      this.context.stopController.abort();
      await this.settleAll();
      await this.finish("failed", message);
      throw error;
    } finally {
      this.watchdog?.stop();
      this.steering.stop();
      if (this.controlTimer) clearInterval(this.controlTimer);
      if (this.pruneTimer) clearInterval(this.pruneTimer);
      if (this.watchTimer) clearInterval(this.watchTimer);
      this.integrationGates?.stop();
      if (this.graceTimer) clearTimeout(this.graceTimer);
      this.context.stopController.abort();
      try {
        await this.settleAll();
        this.unwatchGates?.();
        this.context.runaway?.stop();
        await this.context.resources?.stop();
        await this.context.closeCoordination();
      } finally {
        releaseLock(paths);
      }
    }
  }

  private async settleAll(): Promise<void> {
    if (this.planning) await this.planning;
    await Promise.allSettled(this.running.values());
    await Promise.allSettled(this.integrating.values());
    await this.integrationGates?.settled();
  }

  /**
   * Arms the periodic integration checks; they run beside merges and report failures as planner
   * triggers. In "mergeInQueue" mode they are the queue's promotions: the per-merge test gates (and
   * `integrationGates.gates`) on the `merge.promote` schedule, landing each green head.
   */
  private startIntegrationGates(): void {
    const { config } = this.options;
    const queue = promotes(config);
    const settings: IntegrationChecksConfig | undefined = queue
      ? {
          gates: promotionGates(config),
          ...(config.merge.promote.everyMerges !== undefined ? { everyMerges: config.merge.promote.everyMerges } : {}),
          ...(config.merge.promote.everyMinutes !== undefined ? { everyMinutes: config.merge.promote.everyMinutes } : {}),
        }
      : mergeInQueue(config)
        ? undefined
        : config.integrationGates;
    if (!settings) return;
    const { context } = this;
    const prepare = (worktree: string): Promise<void> => this.seed(existsSync(join(context.integrationWorktree, "node_modules")) ? context.integrationWorktree : context.root, worktree);
    const red = config.merge.promote.redQueue;
    if (queue && red?.enabled) {
      this.redQueue = new RedQueue(context, red, {
        trigger: (text) => this.trigger(text),
        changed: () => {
          this.integrationGates?.poke();
          this.wakeLoop();
        },
        fixProfile: () => ({ profile: (this.context.poolProfiles().length > 0 ? config.workerPool[0] : undefined) ?? "worker" }),
        prepare,
      });
      context.mergeHold = this.redQueue;
    }
    this.integrationGates = new IntegrationGates(
      context,
      settings,
      {
        trigger: (text) => this.trigger(text),
        prepare,
        ...(queue
          ? {
              idle: () => this.running.size === 0 && this.integrating.size === 0 && !this.stopReason,
              ...(config.land ? { land: (sha: string) => landOnBase(context, sha) } : {}),
              ...(this.redQueue ? { redQueue: this.redQueue } : {}),
            }
          : {}),
      },
      queue ? { onIdle: config.merge.promote.onIdle } : undefined,
    );
    this.integrationGates.poke();
  }

  /** Hands `text` to the next planning pass and wakes the loop. */
  private trigger(text: string): void {
    this.replanTriggers.push(text);
    this.wakeLoop();
  }

  /**
   * Once a minute: the red queue's timers (fix tasks no pass answered, the hold), the adaptive worker
   * limit, heavy commands stopped too often, and run health (`health`).
   */
  private startWatch(): void {
    const { config } = this.options;
    const { context } = this;
    if (config.health.enabled) {
      const limits = (): HealthLimits => {
        const workers = context.chosenConcurrency();
        const { maxCostUsd, maxWallMinutes } = context.limits();
        return { ...(Number.isFinite(workers) ? { workerLimit: workers } : {}), ...(maxCostUsd !== undefined ? { maxCostUsd } : {}), ...(maxWallMinutes !== undefined ? { maxWallMinutes } : {}) };
      };
      this.health = new RunHealth(context.state, context.log, config.health, { trigger: (text) => this.trigger(text), limits });
      if (config.health.escalation.enabled && !config.solo) {
        this.escalator = new HealthEscalator(context.state, context.log, config.health, {
          request: () => {
            this.escalationDue = true;
            this.wakeLoop();
          },
          limits,
        });
      }
    }
    for (const [signature, entry] of Object.entries(context.state.resources?.signatures ?? {})) if (entry.count >= config.resources.reaper.maxRepeats) this.toldRepeats.add(signature);
    const tick = (): void => {
      if (this.stopReason || this.log.fault) return;
      try {
        this.redQueue?.tick();
        this.adaptConcurrency();
        this.tellRepeatedReaps();
        this.health?.check();
        this.escalator?.tick();
        void this.requests.tick().then(() => this.wakeLoop());
      } catch (error) {
        logger.warn("Run watch failed; it runs again in a minute", { run: this.runId, error: error instanceof Error ? error.message : String(error) });
      }
    };
    this.watchTimer = setInterval(tick, WATCH_MS);
    this.watchTimer.unref();
    tick();
  }

  /** Steps the worker limit with the reap rate and memory (`resources.admission.adaptive`). */
  private adaptConcurrency(): void {
    const { config } = this.options;
    const { context } = this;
    if (!context.resources || !config.resources.admission.adaptive) return;
    const memory = context.state.resources?.latest?.memory;
    const calm = memory !== undefined && (memory.usedBytes / memory.limitBytes) * 100 < config.resources.resumePercent;
    const event = adaptConcurrency(context.state, config.resources.admission, { now: Date.now(), running: this.plannedRunning(), chosen: context.chosenConcurrency(), calm });
    if (!event || event.type !== "concurrency_adjusted") return;
    context.log.append(event);
    logger.warn("Adjusted the worker limit to memory", { run: this.runId, from: event.from, to: event.to ?? "none", reason: event.reason });
    context.activity(event.to !== undefined ? `worker limit ${event.to}: ${event.reason}` : `worker limit lifted: ${event.reason}`);
    this.wakeLoop();
  }

  /** Tells the planner, once per signature, about a heavy command stopped `maxRepeats` times: it is refused unchanged from now on. */
  private tellRepeatedReaps(): void {
    const limit = this.options.config.resources.reaper.maxRepeats;
    if (limit <= 0) return;
    const { state } = this.context;
    for (const [signature, entry] of Object.entries(state.resources?.signatures ?? {})) {
      if (entry.count < limit || this.toldRepeats.has(signature)) continue;
      this.toldRepeats.add(signature);
      const task = entry.taskId ? state.tasks[entry.taskId] : undefined;
      const total = entry.taskId ? (state.resources?.taskReaps?.[entry.taskId] ?? entry.count) : entry.count;
      this.trigger(
        `${task ? `Task ${task.spec.id} ("${task.spec.title}")` : "An agent"} ran ${entry.name} and it was stopped as a runaway ${entry.count} times with the same arguments (most memory: ${formatBytes(entry.peakBytes)}; ${total} runaway stops in that task in all). Running it again unchanged is refused, and the agent was told to change it. If the work cannot be done lighter (smaller inputs, fewer parallel jobs, split steps), re-scope or cancel the task instead of retrying it.`,
      );
    }
  }

  /**
   * Removes git locks a killed process left in the repository and this run's worktrees (memory,
   * integration, tasks), before git is used. Locks a live git process may hold are kept. Never throws.
   */
  private async removeStaleLocks(phase: "startup" | "orphans"): Promise<void> {
    const { context } = this;
    try {
      const { removed, held } = await removeStaleLocks(await commonDir(context.root), context.worktreeRoot());
      if (removed.length === 0) {
        if (held.length > 0) logger.info("Kept git locks a running git process may hold", { run: this.runId, held: held.join(", ") });
        return;
      }
      logger.warn("Removed stale git locks a killed git process left", { run: this.runId, locks: removed.join(", "), held: held.join(", ") || undefined });
      context.log.append({ type: "git_locks_removed", locks: removed, ...(held.length > 0 ? { held } : {}), phase });
    } catch (error) {
      logger.warn("Could not check for stale git locks", { run: this.runId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Run setup commits (the memory branch) and so do agents; without an identity git refuses on many hosts. */
  private async ensureIdentity(): Promise<void> {
    const set = await ensureGitIdentity(this.context.root);
    if (set.length === 0) return;
    const values = set.map((key) => `${key}=${key === "user.name" ? OCTOSWARM_IDENTITY.name : OCTOSWARM_IDENTITY.email}`).join(", ");
    logger.info("The repository had no git identity; set a repo-local one so Octoswarm and its agents can commit", { repo: this.context.root, set: values });
    this.context.activity(`set repo-local git identity (${values})`);
  }

  private async recordSession(): Promise<void> {
    const manifest: RunManifest = readManifest(this.context.paths);
    const backends: Record<string, string | undefined> = {};
    for (const profile of Object.values(this.options.config.roles)) {
      if (backends[profile.backend] !== undefined) continue;
      backends[profile.backend] = await this.context.adapter(profile).version(this.context.envFor({ backend: profile.backend }));
    }
    manifest.sessions.push({ startedAt: new Date().toISOString(), version: PRODUCT_VERSION, backends });
    writeManifest(this.context.paths, manifest);
  }

  private async setup(): Promise<void> {
    const { context } = this;
    const hadIntegration = existsSync(join(context.integrationWorktree, ".git"));
    await ensureWorktree(context.root, context.integrationWorktree, context.integrationBranch, context.state.baseSha);
    if (!hadIntegration) await this.seed(context.root, context.integrationWorktree);
    const secrets = relative(context.root, this.requests.secretsDir);
    const keepSecretsOut = secrets && !secrets.startsWith("..") && !secrets.startsWith("/") ? [`/${secrets.split("\\").join("/")}/`] : [];
    await excludePatterns(context.root, [`/${HANDOFF_FILE}`, `/${BLOCKED_FILE}`, `/${STATE_DIR}/runs/`, `/${STATE_DIR}/worktrees/`, ...keepSecretsOut]);
    await installMergeRules(context.root, this.options.config.merge);
    const freshMemory = !existsSync(context.memoryWorktree);
    await ensureOrphanWorktree(context.root, context.memoryWorktree, context.memoryBranch, `octoswarm: memory for run ${context.runId}`);
    const legacyMemory = join(context.integrationWorktree, STATE_DIR, "memory");
    if (this.resuming && freshMemory && existsSync(legacyMemory)) {
      cpSync(legacyMemory, join(context.memoryWorktree, "memory"), { recursive: true });
      await context.commitMemory("move run memory to its own branch");
    }
    // Idempotent, so a run killed before its memory existed gets it on resume.
    context.recordMemory([context.memory.init(context.state.goal)], ORCHESTRATOR_ID);
    await context.commitMemory("initialize run memory");
  }

  /**
   * Gates and merges tasks a crash caught between their worker finishing and the merge landing.
   * They run in the background like any finished attempt, so dispatch doesn't wait for their gates.
   */
  private finishInterruptedMerges(): void {
    for (const taskId of this.reintegrate.splice(0)) {
      const task = this.context.state.tasks[taskId];
      if (!task) continue;
      const agentId = previousWorker(this.context.state, taskId)?.id;
      const result = { ok: true, finalText: "", exitCode: 0, timedOut: false, aborted: false };
      const completion = { taskId, attempt: task.attempt, agentId, outcome: { agentId: agentId ?? taskId, result, costUsd: 0, overBudget: false, cutOff: [], continuations: 0 } };
      logger.info("Finishing a merge the previous session did not complete", { task: taskId });
      this.track(taskId, integrate(this.context, completion));
    }
  }

  /** Snapshots unfinished tasks' worktrees when the run stops, so a later resume can restore them. */
  private async checkpointUnfinished(): Promise<void> {
    const { state } = this.context;
    const tasks = state.taskOrder
      .filter((id) => state.tasks[id]?.status === "queued" || state.tasks[id]?.status === "running")
      .map((id) => ({ taskId: id, agentId: previousWorker(state, id)?.id ?? id, worktree: this.context.taskWorktree(id), abort: () => undefined }));
    await this.watchdog?.checkpoint("stop", tasks);
  }

  /**
   * After a crash or stop: stop orphaned agent processes, mark dead agents, requeue unfinished
   * attempts. Finished attempts re-integrate idempotently (merged branches are skipped).
   */
  private async recoverInterrupted(): Promise<void> {
    const { state, log } = this.context;
    const interrupted = Object.values(state.agents).filter((agent) => agent.status === "running" && agent.id !== ORCHESTRATOR_ID);
    const interruptedAgents = interrupted.map((agent) => agent.id);
    const orphans = await stopOrphans(interrupted);
    const leftovers = await this.context.sweepOrphanProcesses();
    // Git commands of the processes just stopped may have left locks the startup sweep had to keep.
    if (orphans.length > 0 || leftovers > 0) await this.removeStaleLocks("orphans");
    const repaired = await reconcileWorktree(this.context.integrationWorktree, { discardChanges: true });
    for (const id of state.taskOrder) repaired.push(...(await reconcileWorktree(this.context.taskWorktree(id), { discardChanges: false })).map((what) => `${id}: ${what}`));
    if (repaired.length > 0) logger.info("Repaired worktrees after the interruption", { repaired: repaired.join("; ") });
    const requeued: string[] = [];
    for (const id of state.taskOrder) {
      const task = state.tasks[id];
      if (task?.status === "running") requeued.push(id);
      // The worker finished; only gating or the merge was cut short, so redo just that.
      if (task?.status === "gating" || task?.status === "merging") this.reintegrate.push(id);
    }
    log.append({
      type: "run_resumed",
      interruptedAgents,
      requeuedTasks: requeued,
      orphans: orphans.length > 0 ? orphans : undefined,
      ...(this.options.launch ? { launch: this.options.launch } : {}),
      // Logged when it differs from the session before, so older logs stay as they were.
      ...(this.options.config.autonomy !== state.autonomy ? { autonomy: this.options.config.autonomy } : {}),
      ...(this.options.config.merge.mode !== state.integrationGates.mode ? { mergeMode: this.options.config.merge.mode } : {}),
      ...(checkSchedule(this.options.config) ? { checkSchedule: checkSchedule(this.options.config) } : {}),
    });
    this.releaseOrphanedLeases(requeued);
    const orchestrator = state.agents[ORCHESTRATOR_ID];
    if (orchestrator && orchestrator.status !== "running") log.append({ type: "agent_status", agentId: ORCHESTRATOR_ID, status: "running" });
    const stopped = new Map(state.plans.flatMap((plan) => (plan.stopping ?? []).map((id) => [id, plan.agentId] as const)));
    for (const id of requeued) {
      const task = state.tasks[id];
      if (!task) continue;
      const by = stopped.get(id);
      if (by) {
        this.context.setTaskStatus(id, "cancelled", { reason: `cancelled by ${by}` });
        continue;
      }
      this.retryReasons.set(id, "the run was interrupted while this task was in progress");
      this.context.setTaskStatus(id, "queued", { attempt: Math.max(0, task.attempt - 1), reason: "requeued after interruption" });
    }
    logger.info("Resumed run", { run: this.runId, interruptedAgents: interruptedAgents.length, requeued: requeued.length, orphansStopped: orphans.length, leftoverProcesses: leftovers || undefined });
  }

  /** Parked leases pass to a task's next attempt; leases of agents whose task will not run again are released. */
  private releaseOrphanedLeases(requeued: readonly string[]): void {
    const { state } = this.context;
    const coordinator = this.context.coordination?.service.coordinator;
    if (!coordinator) return;
    const continues = (agentId: string): boolean => {
      const taskId = state.agents[agentId]?.taskId;
      const status = taskId ? state.tasks[taskId]?.status : undefined;
      return taskId !== undefined && (requeued.includes(taskId) || status === "queued" || status === "pending");
    };
    const holders = [...new Set(activeLeases(coordinator.state).map((lease) => lease.agentId))];
    const released = coordinator.releaseParked(holders.filter((id) => !continues(id)));
    if (released.length > 0) logger.info("Released leases nothing will continue", { leases: released.length });
  }

  /**
   * Discovers what this machine can run, then picks the planner. Choices the user made explicitly
   * (flags, config) must work or the run fails fast. Otherwise the planner is the first available
   * entry of the preference list, and it picks every worker's backend and model from the catalog.
   */
  private async discover(): Promise<void> {
    const { context } = this;
    const { config } = this.options;
    context.activity("discovering backends and models");
    const catalog = await buildCatalog({
      registry: this.options.registry,
      config,
      env: this.options.env.env,
      envFor: (backend) => context.envFor({ backend }),
      cwd: context.integrationWorktree,
      rawDir: context.paths.raw,
      signal: context.stopController.signal,
      probe: config.preflight,
      onProbe: (result) => this.billProbe(result),
      // A runner the goal names ("one cursor:composer-2.5 worker") is probed so the planner can pick it.
      // Escalation targets are probed too, so a retry never escalates to a model that cannot run.
      extraRunners: [...runnersInText(context.state.goal, BACKENDS), ...config.escalation.map(({ backend, model }) => ({ backend, model }))],
    });
    context.catalog = catalog;
    for (const entry of catalog.backends) {
      if (!entry.sandbox?.failure) continue;
      logger.error("Sandbox check failed; the backend's models are unavailable for this run", { error: describeBackendFailure(entry.sandbox.failure, entry.backend, entry.sandbox.model) });
    }
    for (const profile of this.explicitProfiles()) this.requireAvailable(catalog, profile);
    if (config.escalation.length > 0 && config.maxAttempts < 2) {
      logger.warn("escalation is set but maxAttempts is below 2, so no task is ever retried on a stronger model", { maxAttempts: config.maxAttempts });
    }

    let reason = "set on the command line or in the config";
    if (!config.explicit.includes("planner")) {
      const fallback = config.roles.planner;
      const preference = config.catalog.plannerPreference ?? [{ backend: fallback.backend, model: fallback.model }, ...PLANNER_PREFERENCE];
      const chosen = choosePlanner(catalog, preference);
      if (!chosen) throw new Error(`No backend on this machine can plan: ${renderCatalog(catalog).split("\n").slice(2).join("; ")}`);
      const sameBackend = chosen.runner.backend === fallback.backend ? fallback : {};
      config.roles.planner = { ...sameBackend, ...chosen.runner };
      reason = chosen.reason;
    }
    const { planner } = config.roles;
    context.log.append({
      type: "catalog",
      backends: catalog.backends.map((entry) => ({
        backend: entry.backend,
        installed: entry.installed,
        version: entry.version,
        models: entry.models.map((model) => ({ model: model.model, status: model.status, detail: model.detail })),
        sandbox: entry.sandbox && { status: entry.sandbox.status, model: entry.sandbox.model, label: entry.sandbox.label, detail: entry.sandbox.detail },
      })),
      machine: catalog.machine,
      planner: { backend: planner.backend, model: planner.model, reason },
      explicit: [...config.explicit],
    });
    logger.info("Capabilities discovered", { available: availableRunners(catalog).map((runner) => `${runner.backend}/${runner.model}`).join(","), planner: `${planner.backend}/${planner.model}` });
  }

  private explicitProfiles(): RoleProfile[] {
    const { config } = this.options;
    const profiles: RoleProfile[] = [];
    if (config.explicit.includes("planner")) profiles.push(config.roles.planner);
    if (config.explicit.includes("worker")) profiles.push(config.roles.worker);
    if (config.explicit.includes("workers")) for (const name of config.workerPool) if (config.roles[name]) profiles.push(config.roles[name]);
    profiles.push(...config.escalation);
    return profiles;
  }

  private requireAvailable(catalog: Catalog, profile: RoleProfile): void {
    const entry = catalog.backends.find((item) => item.backend === profile.backend);
    if (entry && !entry.installed) {
      const failure = classifyBackendFailure(`Could not start ${entry.command ?? profile.backend}: ENOENT (not installed or not on PATH)`);
      if (failure) throw new BackendUnavailableError(failure, profile.backend, profile.model);
    }
    const model = modelEntry(catalog, profile);
    if (model?.status === "failed" && model.failure) throw new BackendUnavailableError(model.failure, profile.backend, profile.model);
    if (model?.status === "failed") logger.warn("Probe failed for an unrecognized reason; continuing", { backend: profile.backend, model: profile.model, detail: model.detail });
  }

  private billProbe(result: ProbeResult): void {
    const tokens = result.usage.inputTokens + result.usage.outputTokens;
    if (tokens === 0 && !result.costUsd) return;
    const model = result.reportedModel ?? result.model;
    const costUsd = result.costUsd ?? priceUsage(result.usage, adapterPricing(this.options.registry.get(result.backend), this.options.config.pricing, result.model));
    this.context.log.append({ type: "usage", agentId: ORCHESTRATOR_ID, model, usage: result.usage, costUsd, estimated: result.costUsd === undefined && costUsd !== undefined ? true : undefined });
  }

  private resumeHint(reason: string): string {
    return `${reason} Then run \`${PRODUCT_NAME} resume ${this.runId}\`.`;
  }

  /** A worker hit an error no retry can fix: requeue its task untouched and stop everything now. */
  private halt(completion: TaskCompletion, failure: BackendFailure): void {
    const { context } = this;
    const task = context.state.tasks[completion.taskId];
    if (!task) throw new Error(`Unknown task ${completion.taskId}`);
    const profile = context.taskProfile(task.spec);
    const error = new BackendUnavailableError(failure, profile.backend, profile.model);
    context.setTaskStatus(completion.taskId, "queued", { attempt: completion.attempt - 1, reason: `backend unavailable (${failure.kind})` });
    if (this.haltReason) return;
    this.haltReason = this.resumeHint(error.message);
    logger.error("Backend unavailable; stopping the run", { run: this.runId, task: completion.taskId, backend: profile.backend, model: profile.model, kind: failure.kind });
    this.stopReason ??= `backend unavailable: ${profile.backend} (${failure.kind})`;
    context.activity(`halting: ${profile.backend} / ${profile.model} cannot run (${failure.kind})`);
    if (this.graceTimer) clearTimeout(this.graceTimer);
    context.stopController.abort();
  }

  private backendFailure(completion: TaskCompletion): BackendFailure | undefined {
    if (completion.error) return classifyBackendFailure(completion.error);
    const result = completion.outcome?.result;
    if (!result || result.ok || result.aborted) return undefined;
    return classifyBackendFailure(result.error);
  }

  private revisionsLeft(): boolean {
    const max = this.options.config.maxPlanRevisions;
    return max === undefined || this.context.state.planRevision < max;
  }

  private async loop(): Promise<{ status: Exclude<RunStatus, "running">; reason: string }> {
    const { state } = this.context;
    const { solo } = this.options.config;
    if (state.taskOrder.length === 0 && !state.goalComplete) {
      if (solo) await planSolo(this.context);
      else await runPlanning(this.context, "Initial planning.");
    }
    this.markSeen();
    this.finalCheckedAt = this.mergedTasks();
    while (true) {
      if (this.integrationError) throw this.integrationError;
      if (this.planError) throw this.planError;
      await this.takeAnswers();
      this.takeReviewTriggers();
      this.cancelOrphanedChildren();
      this.checkBudgets();
      if (!this.stopReason) {
        // An escalated health finding gets its own pass, ahead of the other triggers (they wait for the next one).
        if (!this.planning && this.escalationDue && this.revisionsLeft() && !solo && this.agentSlotLeft() && this.planRetryDue()) this.startEscalation();
        if (!this.planning) this.dropHandledFeedback();
        if (!this.planning && this.replanTriggers.length > 0 && this.revisionsLeft() && !solo && this.agentSlotLeft() && this.planRetryDue()) {
          this.startPlan(this.replanTriggers.splice(0).join("\n\n"));
        }
        // Ready work does not wait for the planner, except tasks the user's words name (see held).
        if (this.held !== "all") this.startReadyTasks();
      }
      if (this.running.size === 0 && this.integrating.size > 0) {
        await this.withAnswerWait(this.nextIntegration());
        continue;
      }
      if (this.running.size === 0 && !this.stopReason && this.nextRetryAt() !== undefined) {
        await this.withAnswerWait(this.retryWait());
        continue;
      }
      if (this.running.size === 0 && !this.stopReason && this.log.fault) {
        this.context.activity(`waiting for the event log to accept writes again: ${this.log.fault.message}`);
        await this.withAnswerWait(this.logRecovery());
        continue;
      }
      if (this.running.size === 0 && !this.stopReason && this.heldForResources()) {
        this.context.activity(`waiting for memory before starting more agents: ${this.context.resources?.warning() ?? "at the machine's limits"}`);
        await this.untilResourcesChange((change) => this.withAnswerWait(change));
        continue;
      }
      if (this.running.size === 0) {
        // The pass may add work, finish the goal or wait for the user; and nothing ends mid-pass.
        if (this.planning) {
          await this.withAnswerWait(this.planning);
          continue;
        }
        if (this.haltReason) return { status: "failed", reason: this.haltReason };
        if (this.stopReason) return { status: "stopped", reason: this.stopReason };
        const finished = state.goalComplete ? { status: "completed" as const, reason: "planner reported the goal complete" } : planOutcome(state, solo);
        if (finished?.status === "completed") {
          const verdict = await this.finalCheck(finished.reason);
          if (verdict) return verdict;
          continue;
        }
        if (finished) return finished;
        if (this.waitingForUser()) {
          this.context.activity(`waiting for your answer (${PRODUCT_NAME} answer)`);
          logger.info("Waiting for an answer", { run: this.runId, needed: needsYouCount(state), command: `${PRODUCT_NAME} blockers --run ${this.runId}` });
          await this.withAnswerWait(new Promise<undefined>(() => undefined), true);
          continue;
        }
        if (!this.revisionsLeft()) return { status: "stopped", reason: `plan revision limit (${this.options.config.maxPlanRevisions}) reached` };
        if (!this.planRetryDue()) {
          await this.withAnswerWait(this.planRetryWait());
          continue;
        }
        const idle = this.idlePass;
        this.idlePass = undefined;
        if (idle?.planned) {
          if (!state.goalComplete && state.taskOrder.length === idle.before && this.readyIds().length === 0) {
            return { status: "stopped", reason: "planner added no runnable work" };
          }
          continue;
        }
        this.startPlan(this.idleTrigger(), true);
        continue;
      }
      this.context.activity(`running ${this.running.size} ${this.running.size === 1 ? "task" : "tasks"}`);
      const spawned = new Promise<undefined>((resolve) => {
        this.wakeLoop = () => resolve(undefined);
      });
      const completion = await this.untilResourcesChange((change) => this.withAnswerWait(Promise.race([...this.running.values(), this.retryWait(), this.nextIntegration(), spawned, change])));
      if (!completion) continue;
      this.running.delete(completion.taskId);
      const cancelled = this.cancelling.get(completion.taskId);
      if (cancelled !== undefined) {
        this.cancelling.delete(completion.taskId);
        this.context.setTaskStatus(completion.taskId, "cancelled", { reason: cancelled });
        this.managed.report(completion.taskId);
        continue;
      }
      const hung = this.watchdog?.hung.get(completion.taskId);
      if (hung !== undefined) {
        this.watchdog?.hung.delete(completion.taskId);
        completion.error = hung;
      }
      if (await this.requeueOomKilled(completion)) continue;
      const failure = this.backendFailure(completion);
      if (failure) {
        this.halt(completion, failure);
        continue;
      }
      this.startIntegration(completion);
    }
  }

  /** Starts watching memory and processes: admission, heavy-command slots and the `headroom` tool. */
  private async startResources(): Promise<void> {
    const resources = this.context.resources;
    if (!resources) return;
    resources.counts = () => this.resourceCounts();
    resources.onLevel = (previous, level, reason) => this.pressureChanged(previous, level, reason);
    await resources.start(this.options.env.env.PATH);
    this.context.runaway?.start(Math.max(RUNAWAY_LOOK_MS, resources.config.sampleSeconds * 1000));
    if (this.options.configPath) this.unwatchGates = watchGateSettings(this.options.configPath, () => resources.config.heavy, (settings) => resources.configureGates(settings));
    if (this.context.coordination) this.context.coordination.service.resources = resources;
  }

  /** Whether a new agent may start now. Callers only waiting for their managed agents hold no process. */
  private admitted(): boolean {
    if (this.log.fault) return false;
    const resources = this.context.resources;
    return !resources || resources.admits(this.running.size - this.managed.waitingCallers());
  }

  /** Ready work waiting to start (not backed off), split into planned tasks and managed spawns. */
  private resourceCounts(): ResourceCounts {
    const { state } = this.context;
    let queuedTasks = 0;
    let queuedSpawns = 0;
    for (const id of this.readyIds()) {
      const task = state.tasks[id];
      if (!task || this.running.has(id) || (task.notBefore && Date.parse(task.notBefore) > Date.now())) continue;
      if (ManagedAgents.isManaged(task)) queuedSpawns++;
      else queuedTasks++;
    }
    return { runningAgents: this.running.size, queuedTasks, queuedSpawns };
  }

  /** Ready work exists that only the machine's limits hold back. */
  private heldForResources(): boolean {
    if (!this.context.resources || this.admitted()) return false;
    const counts = this.resourceCounts();
    return counts.queuedTasks + counts.queuedSpawns > 0;
  }

  /** Runs `wait` with a promise that resolves when the pressure level changes; its listener is removed afterwards. */
  private async untilResourcesChange<T>(wait: (change: Promise<undefined>) => Promise<T>): Promise<T> {
    const done = new AbortController();
    try {
      return await wait(this.context.resources ? this.context.resources.nextChange(done.signal) : new Promise<undefined>(() => undefined));
    } finally {
      done.abort();
    }
  }

  private pressureChanged(previous: PressureLevel, level: PressureLevel, reason: string): void {
    if (level === "ok") this.context.activity(`resources recovered (${reason}); starting queued agents`);
    else this.context.activity(`${level === "hard" ? "at" : "near"} the machine's limits (${reason}); new agents and spawns wait`);
    this.wakeLoop();
    if (level === "hard" && previous !== "hard" && this.context.resources?.memoryLevel === "hard") void this.askHeaviestToEase();
    if (level === "ok") this.tellEased();
    if (level !== "ok" && this.context.resources?.diskLow() && this.pruneTimer && !this.stopReason && this.prunesQueued === 0) void this.prune("orchestrator").catch(() => undefined);
  }

  /** At the hard mark: the agents with the largest process trees are asked not to start more heavy processes. */
  private async askHeaviestToEase(): Promise<void> {
    const { resources, coordination, state } = this.context;
    const n = this.options.config.resources.heavy.notifyHeaviest;
    if (!resources || !coordination || n <= 0) return;
    const agents = [...this.attempts.values()].flatMap((attempt) => {
      const pid = state.agents[attempt.agentId]?.pid;
      return pid === undefined ? [] : [{ agentId: attempt.agentId, pid }];
    });
    try {
      for (const { agentId, bytes } of await resources.heaviest(agents, n)) {
        if (this.askedToEase.has(agentId)) continue;
        coordination.service.coordinator.send(
          ORCHESTRATOR_ID,
          agentId,
          "Memory is at its limit: hold off on new heavy processes",
          `${resources.warning() ?? "The machine is at its memory limit."}\n\nYour processes use about ${gb(bytes)} GB, among the largest in this run. Keep your current work going, but close what you no longer need (Blender, Godot, renders, servers) and don't start another heavy process until memory recovers; heavy commands wait for a slot by themselves. You'll get a note when it does.`,
        );
        this.askedToEase.add(agentId);
      }
    } catch (error) {
      logger.warn("Could not ask the heaviest agents to ease off", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private tellEased(): void {
    const coordinator = this.context.coordination?.service.coordinator;
    const running = new Set([...this.attempts.values()].map((attempt) => attempt.agentId));
    for (const agentId of this.askedToEase) {
      if (!coordinator || !running.has(agentId)) continue;
      try {
        coordinator.send(ORCHESTRATOR_ID, agentId, "Memory recovered", "Memory is back below the limit; carry on as usual.");
      } catch (error) {
        logger.debug("Could not tell an agent memory recovered", { agent: agentId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.askedToEase.clear();
  }

  /**
   * The kernel's OOM killer stopped an agent's CLI: the task goes back to the queue and its next
   * attempt resumes the same session once memory allows. At most twice per task; after that the
   * kill counts as a failed attempt.
   */
  private async requeueOomKilled(completion: TaskCompletion): Promise<boolean> {
    const resources = this.context.resources;
    const { agentId } = completion;
    if (!resources || !agentId || completion.outcome?.result.signal !== "SIGKILL" || this.stopReason) return false;
    await resources.tick();
    if (!resources.recentOomKill(OOM_ATTRIBUTION_MS)) return false;
    const { state, log } = this.context;
    const task = state.tasks[completion.taskId];
    if (!task) return false;
    const earlier = task.agentIds.filter((id) => id !== agentId && state.agents[id]?.oomKilled).length;
    log.append({ type: "resource_oom_kill", count: 1, agentId, processes: [{ name: `${state.agents[agentId]?.backend ?? "agent"} CLI`, agentId }] });
    if (earlier >= MAX_OOM_REQUEUES) {
      logger.warn("Agent killed by the OOM killer again; counting it as a failed attempt", { task: completion.taskId, agent: agentId });
      return false;
    }
    logger.warn("Agent killed by the kernel's OOM killer; its task resumes when memory allows", { task: completion.taskId, agent: agentId });
    this.retryReasons.set(completion.taskId, "The kernel's out-of-memory killer stopped your process while the machine was full. Check the headroom tool before starting heavy processes again, and run them one at a time.");
    this.context.setTaskStatus(completion.taskId, "queued", { attempt: completion.attempt - 1, reason: "the kernel's OOM killer stopped its agent; it resumes when memory allows" });
    return true;
  }

  /**
   * The planner (or a finished plan) says the goal is met: the completion gates must agree on the
   * integration branch. A failure goes back to the planner as a trigger; returns undefined then.
   */
  private async finalCheck(reason: string): Promise<{ status: "completed" | "failed"; reason: string } | undefined> {
    const failure = (await runCompletionGates(this.context)) ?? (await this.integrationGates?.check());
    if (!failure) {
      this.completionFailures = 0;
      const checked = finalGates(this.options.config).length > 0 || this.integrationGates !== undefined;
      return { status: "completed", reason: checked ? `${reason}; completion gates passed` : reason };
    }
    this.completionFailures++;
    const problem = `completion gate ${failure.gate} failed on the integration branch: ${failure.detail}`;
    logger.warn("Completion gate failed; the run is not complete", { run: this.runId, gate: failure.gate, failures: this.completionFailures });
    const canReplan = !this.options.config.solo && !this.stopReason && this.revisionsLeft() && this.agentSlotLeft();
    if (!canReplan || this.completionFailures >= MAX_COMPLETION_FAILURES) {
      return { status: "failed", reason: `${problem}${this.completionFailures > 1 ? ` (${this.completionFailures} times in a row)` : ""}` };
    }
    this.replanTriggers.push(
      `The goal is not complete: ${problem}\n\nThe run completes only when every completion gate passes on the integration branch. Add tasks that make it pass; mark the goal complete again only once they have merged.`,
    );
    return undefined;
  }

  /** Seeds a new worktree's node_modules (`caches.nodeModules`); logged only when there was something to seed. */
  private async seed(source: string, worktree: string, taskId?: string): Promise<void> {
    const mode = this.options.config.caches.nodeModules;
    if (mode === "off") return;
    try {
      const result = await seedDependencies(source, worktree, mode);
      if (result.dirs.length > 0 || result.skipped) this.context.log.append({ type: "dependencies_seeded", ...(taskId ? { taskId } : {}), ...result });
    } catch (error) {
      logger.warn("Could not seed node_modules", { worktree, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** A running agent spawned a managed agent: it starts now, outside the concurrency limit. */
  private startManaged(taskId: string): void {
    if (this.running.has(taskId) || this.pruning.has(taskId)) return;
    if (this.context.state.tasks[taskId]?.status === "pending") this.context.setTaskStatus(taskId, "queued");
    if (!this.admitted()) {
      logger.info("Managed agent queued until memory allows", { task: taskId, level: this.context.resources?.level });
      this.context.resources?.logStatus(false);
      return;
    }
    this.running.set(taskId, this.runTask(taskId));
    this.wakeLoop();
  }

  /** Stop requests from the dashboard, and task requests to run as written. */
  private takeControl(): void {
    const dir = this.context.paths.dir;
    for (const stop of readStops(dir)) {
      removeStop(dir, stop.id);
      const reason = "stopped from the dashboard";
      this.requestStop(reason, undefined, stop.by);
      if (stop.immediate && !this.context.stopController.signal.aborted) this.requestStop(reason, undefined, stop.by);
    }
    for (const request of readPrunes(dir)) {
      removePrune(dir, request.id);
      if (!this.options.config.prune.enabled) {
        writePruneResult(dir, request.id, { error: "pruning is off in this run's config (prune.enabled is false)" });
        continue;
      }
      this.prune("cli").then(
        (report) => writePruneResult(dir, request.id, { report }),
        (error: unknown) => writePruneResult(dir, request.id, { error: error instanceof Error ? error.message : String(error) }),
      );
    }
    this.addDirectTasks();
  }

  /** One prune pass after any already running; see `git/prune.ts`. */
  private prune(by: "orchestrator" | "cli"): Promise<PruneReport> {
    const { context } = this;
    const { prune } = this.options.config;
    this.prunesQueued++;
    const pass = this.pruneChain.then(() =>
      prunePass({
        repo: context.root,
        runId: this.runId,
        worktreeRoot: context.worktreeRoot(),
        state: () => context.state,
        claim: (taskId) => {
          if (this.running.has(taskId) || this.integrating.has(taskId) || this.starting.has(taskId) || this.pruning.has(taskId)) return false;
          this.pruning.add(taskId);
          return true;
        },
        release: (taskId) => this.pruning.delete(taskId),
        append: (event) => context.log.append(event),
        by,
        retentionDays: prune.branchRetentionDays,
        merged: prune.merged,
        // The planner gets a pass to retry or accept a newly failed task before its worktree goes.
        minSettledMs: by === "orchestrator" ? prune.intervalMinutes * 60_000 : 0,
      }),
    );
    this.pruneChain = pass.then(
      (report) => {
        const pruned = report.items.filter((item) => item.status === "pruned");
        const cleaned = report.items.filter((item) => item.status === "cleaned");
        const branches = report.branches.filter((item) => item.status === "deleted");
        if (pruned.length > 0 || cleaned.length > 0 || branches.length > 0) {
          const merged = pruned.filter((item) => item.kind === "merged").length;
          logger.info("Pruned worktrees", { run: this.runId, abandoned: pruned.length - merged, merged, cleaned: cleaned.length || undefined, freed: formatSize(report.bytes), branches: branches.length });
        }
      },
      (error: unknown) => logger.warn("Prune pass failed", { run: this.runId, error: error instanceof Error ? error.message : String(error) }),
    ).finally(() => this.prunesQueued--);
    return pass;
  }

  /** A pruned task's worktree, back from its branch with its work in progress and seeded dependencies. */
  private async recreateWorktree(taskId: string, reason: string): Promise<void> {
    const { context } = this;
    const worktree = context.taskWorktree(taskId);
    const branch = context.taskBranch(taskId);
    if (!context.state.tasks[taskId]?.pruned || existsSync(join(worktree, ".git")) || !(await branchExists(context.root, branch))) return;
    await ensureWorktree(context.root, worktree, branch, mergeTarget(context, taskId).branch);
    await this.restoreWip(taskId, worktree);
    await this.seed(existsSync(join(context.integrationWorktree, "node_modules")) ? context.integrationWorktree : context.root, worktree, taskId);
    context.log.append({ type: "worktree_restored", taskId, worktree, branch, reason });
  }

  /**
   * Task requests the user asked to run as written become tasks now, first in line, without
   * waiting for a planning pass. The request stays queued as feedback, so the next pass plans
   * around the new task. Nothing is added while the run stops; a resume adds it then.
   */
  private addDirectTasks(): void {
    if (this.stopReason || this.options.config.solo) return;
    const { state, log } = this.context;
    for (const steer of queuedSteers(state, PLANNER_TARGET)) {
      if (steer.task?.mode !== "direct" || (steer.tasks?.length ?? 0) > 0) continue;
      const task = this.directTask(steer);
      log.append({ type: "task_added", task, steerId: steer.steerId });
      logger.info("Added the user's task as written", { run: this.runId, task: task.id });
      if (this.agentSlotLeft() && this.plannedRunning() < this.context.concurrency() && this.admitted()) {
        this.context.setTaskStatus(task.id, "queued");
        this.running.set(task.id, this.runTask(task.id));
        this.wakeLoop();
      }
    }
  }

  private directTask(steer: SteerRecord): TaskSpec {
    const request = steer.task;
    if (!request) throw new Error(`Steer ${steer.steerId} is not a task request`);
    const { config } = this.options;
    const runner = request.model ? parseRunner(request.model) : undefined;
    const pooled = runner ? config.workerPool.find((name) => config.roles[name]?.backend === runner.backend && config.roles[name]?.model === runner.model) : undefined;
    const forced = config.explicit.includes("worker") && !config.explicit.includes("workers");
    const pool = this.context.poolProfiles().length > 0 ? config.workerPool : [];
    const goalRunner = !runner && pool.length === 0 ? parseRunner(this.context.state.runChoices.workerModels?.[0] ?? "") : undefined;
    const choice = forced
      ? { profile: "worker" }
      : runner
        ? { profile: pooled ?? "worker", backend: runner.backend, model: runner.model, profileReason: "the model the user picked" }
        : goalRunner
          ? { profile: "worker", ...goalRunner }
          : { profile: pool[0] ?? "worker" };
    return {
      id: this.directTaskId(request.title),
      title: request.title,
      objective: request.description,
      ownedPaths: [],
      dependsOn: [],
      definitionOfDone: ["What the user asked for is done and checked (tests or a manual check, whichever fits).", "The work is committed."],
      budget: {},
      ...choice,
      reason: DIRECT_TASK_REASON,
      revision: this.context.state.planRevision,
      request: steer.steerId,
    };
  }

  private directTaskId(title: string): string {
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "") || "task";
    const base = `user-${slug}`;
    let id = base;
    for (let n = 2; this.context.state.tasks[id]; n++) id = `${base}-${n}`;
    return id;
  }

  /**
   * A caller's task that failed or was cancelled has no branch to merge into any more: its open
   * managed agents are cancelled (and theirs, on a later pass).
   */
  private cancelOrphanedChildren(): void {
    const { state } = this.context;
    for (const id of state.taskOrder) {
      const task = state.tasks[id];
      const caller = task?.spec.parent ? state.tasks[task.spec.parent.taskId] : undefined;
      if (!task || !caller || (caller.status !== "failed" && caller.status !== "cancelled")) continue;
      const reason = `its caller ${caller.spec.id} ${caller.status}`;
      if (task.status === "pending" || task.status === "queued") {
        this.context.setTaskStatus(id, "cancelled", { reason });
        this.managed.report(id);
      } else if (task.status === "running" && this.running.has(id) && !this.cancelling.has(id)) {
        this.cancelling.set(id, reason);
        this.attempts.get(id)?.abort();
      }
    }
  }

  /** Planned tasks running now; managed agents do not count against the concurrency limit. */
  private plannedRunning(): number {
    let count = 0;
    for (const id of this.running.keys()) if (!ManagedAgents.isManaged(this.context.state.tasks[id])) count++;
    return count;
  }

  /**
   * Starts a planning pass in the background: the loop keeps starting tasks, and finished attempts
   * keep gating and merging, while the planner works from its snapshot. Triggers that arrive
   * meanwhile wait in replanTriggers and start the next pass as soon as this one is done.
   */
  private startPlan(why: string, idle = false): void {
    const pass = idle ? { before: this.context.state.taskOrder.length } : undefined;
    this.idlePass = undefined;
    this.held = this.holdFor(why);
    if (this.held instanceof Set && this.held.size > 0) logger.info("Ready tasks the user's feedback names wait for the planning pass", { tasks: [...this.held].join(", ") });
    this.planning = this.plan(why)
      .then(
        (planned) => {
          if (pass) this.idlePass = { ...pass, planned };
        },
        (error: unknown) => {
          this.planError ??= error;
        },
      )
      .finally(() => {
        this.planning = undefined;
        this.held = undefined;
        this.wakeLoop();
      });
  }

  /** What waits for a pass started for `why` (see `held`). Call before the pass takes its feedback. */
  private holdFor(why: string): ReadonlySet<string> | "all" | undefined {
    const parts = why.split("\n\n");
    if (!HEARD_TRIGGERS.some((trigger) => parts.includes(trigger))) return undefined;
    if (this.options.config.planning.feedbackHold === "all") return "all";
    const texts = [...pendingFeedback(this.context).map((steer) => steer.text), answersForPlanner(this.context.state) ?? ""];
    return tasksNamedIn(this.context.state, texts);
  }

  /** A feedback trigger whose feedback a pass has read meanwhile (acknowledged late) starts no pass of its own. */
  private dropHandledFeedback(): void {
    if (!this.replanTriggers.includes(FEEDBACK_TRIGGER) || pendingFeedback(this.context).length > 0) return;
    this.replanTriggers = this.replanTriggers.filter((trigger) => trigger !== FEEDBACK_TRIGGER);
    logger.info("Feedback that arrived during the last pass was handled by it; no extra pass", { run: this.runId });
  }

  /**
   * A planner pass reads its own checkout of the integration branch, so merges and gates keep going
   * while it runs. A pass that produces no valid plan leaves the run going: its trigger is kept and
   * retried after a backoff, and pending user feedback stays pending, so it triggers the retry too.
   */
  private async plan(why: string): Promise<boolean> {
    try {
      this.markSeen();
      const planned = await runPlanning(this.context, why);
      this.redQueue?.afterPlanning(why);
      this.planFailures = 0;
      this.planRetryAt = 0;
      return planned;
    } catch (error) {
      if (!(error instanceof PlannerError) || this.stopReason) throw error;
      this.planFailures++;
      const delayMs = Math.min(planRetry.maxMs, planRetry.baseMs * 2 ** (this.planFailures - 1));
      this.planRetryAt = Date.now() + delayMs;
      if (!this.replanTriggers.includes(why)) this.replanTriggers.unshift(why);
      logger.error("Planning pass failed; the run continues and planning is retried", { run: this.runId, error: error.message, failures: this.planFailures, retryInSeconds: Math.round(delayMs / 1000) });
      this.context.activity(`planning failed (${this.planFailures}x); retrying in ${Math.round(delayMs / 1000)} s`);
      return false;
    }
  }

  /** Starts a run-health escalation pass in the background for every finding due one (`health.escalation`). */
  private startEscalation(): void {
    this.escalationDue = false;
    const escalator = this.escalator;
    if (!escalator) return;
    const requests = escalator.begin();
    if (requests.length === 0) return;
    this.planning = this.escalate(escalator, requests)
      .catch((error: unknown) => {
        this.planError ??= error;
      })
      .finally(() => {
        this.planning = undefined;
        this.wakeLoop();
      });
  }

  private async escalate(escalator: HealthEscalator, requests: EscalationRequest[]): Promise<void> {
    try {
      const outcome = await runEscalation(this.context, escalationTrigger(requests, this.options.config.health, Date.now()), requests.map((request) => request.id));
      if (!outcome) {
        escalator.abandon(requests);
        return;
      }
      escalator.finish(requests, outcome);
      this.planFailures = 0;
      this.planRetryAt = 0;
    } catch (error) {
      if (!(error instanceof PlannerError) || this.stopReason) {
        escalator.abandon(requests);
        throw error;
      }
      escalator.finish(requests, { error: error.message });
      this.planFailures++;
      const delayMs = Math.min(planRetry.maxMs, planRetry.baseMs * 2 ** (this.planFailures - 1));
      this.planRetryAt = Date.now() + delayMs;
      logger.error("Health escalation pass failed; the run continues", { run: this.runId, error: error.message, failures: this.planFailures, retryInSeconds: Math.round(delayMs / 1000) });
    }
  }

  private planRetryDue(): boolean {
    return Date.now() >= this.planRetryAt;
  }

  /** Resolves (with nothing) when a failed planning pass may be retried. */
  private planRetryWait(): Promise<undefined> {
    return new Promise((resolve) => setTimeout(() => resolve(undefined), Math.max(0, this.planRetryAt - Date.now()) + 10).unref());
  }

  private markSeen(): void {
    const { state } = this.context;
    if (this.underused.key) this.raisedUnderused.add(this.underused.key);
    this.seen = { decisionSeq: Math.max(0, ...state.questions.map((question) => question.seq)), merges: this.mergedTasks() };
    this.heard = { mail: 0, decisions: 0, changedAt: Date.now(), firstAt: Date.now() };
  }

  /** Planned tasks merged so far (managed agents merge into their caller, not the plan). */
  private mergedTasks(): number {
    const { state } = this.context;
    return state.taskOrder.filter((id) => state.tasks[id]?.status === "done" && !ManagedAgents.isManaged(state.tasks[id])).length;
  }

  /**
   * Triggers for a planning pass besides tasks settling: the user's feedback (at once), agents' mail
   * and workers' new decisions (once they have been quiet for `replan.quietSeconds`, or at most five of those after the first) and, if set,
   * every `replan.afterMerges` merges.
   */
  private reviewTriggers(): string[] {
    const { config } = this.options;
    if (config.solo || !this.revisionsLeft()) return [];
    const { state } = this.context;
    const { replan } = config;
    const triggers: string[] = [];
    if (pendingFeedback(this.context).length > 0) triggers.push(FEEDBACK_TRIGGER);
    // Under full autonomy questions reach the planner by mail and in handoffs, so both always trigger it.
    const autonomous = this.context.autonomous();
    const unread = replan.onMail || autonomous ? (this.context.coordination?.service.coordinator.unreadMessages(ORCHESTRATOR_ID) ?? []) : [];
    const mail = unread.filter((message) => !this.context.mailInFlight.has(message.id)).length;
    const decisions = replan.onDecisions || autonomous ? openDecisions(state).filter((question) => question.taskId !== undefined && question.seq > this.seen.decisionSeq).length : 0;
    const now = Date.now();
    if (mail !== this.heard.mail || decisions !== this.heard.decisions) {
      const first = this.heard.mail === 0 && this.heard.decisions === 0;
      this.heard = { mail, decisions, changedAt: now, firstAt: first ? now : this.heard.firstAt };
    }
    const quiet = replan.quietSeconds * 1000;
    if (now - this.heard.changedAt >= quiet || now - this.heard.firstAt >= quiet * 5) {
      if (mail > 0) triggers.push(MAIL_TRIGGER);
      if (decisions > 0) triggers.push(autonomous ? AUTONOMOUS_DECISIONS_TRIGGER : DECISIONS_TRIGGER);
    }
    const underused = replan.onUnderutilized ? this.underusedTrigger(now, quiet) : undefined;
    if (underused) triggers.push(underused);
    const merged = this.mergedTasks() - this.seen.merges;
    if (replan.afterMerges !== undefined && merged >= replan.afterMerges) triggers.push(afterMergesTrigger(replan.afterMerges));
    return triggers;
  }

  /**
   * Workers could take more tasks, but the pending ones wait only on edges with no technical need.
   * Raised once per set of waiting tasks after it has held for the quiet period.
   */
  private underusedTrigger(now: number, quiet: number): string | undefined {
    const { state } = this.context;
    const tasks = state.taskOrder.flatMap((id) => {
      const task = state.tasks[id];
      return task && !ManagedAgents.isManaged(task) ? [task] : [];
    });
    const waiting = softlyBlocked(tasks);
    const idle = this.plannedRunning() + this.readyIds().filter((id) => !this.running.has(id)).length < this.context.concurrency();
    const key = idle ? waiting.map((item) => item.task).sort().join(",") : "";
    if (key !== this.underused.key) this.underused = { key, since: now };
    if (!key || this.raisedUnderused.has(key) || now - this.underused.since < quiet) return undefined;
    return underutilizedTrigger(waiting);
  }

  private takeReviewTriggers(): void {
    if (!this.options.config.solo && !this.revisionsLeft()) {
      this.steering.dropPlannerFeedback(`the plan revision limit (${this.options.config.maxPlanRevisions}) was reached before the planner read it`);
    }
    for (const trigger of this.reviewTriggers()) if (!this.replanTriggers.includes(trigger)) this.replanTriggers.push(trigger);
  }

  /** A planning pass is due and could run now. */
  private plannerDue(): boolean {
    if (this.planning || !this.agentSlotLeft() || this.stopReason || !this.planRetryDue()) return false;
    if (this.replanTriggers.length > 0 && this.planFailures > 0 && this.revisionsLeft() && !this.options.config.solo) return true;
    return this.reviewTriggers().some((trigger) => !this.replanTriggers.includes(trigger));
  }

  /**
   * Gates and merges a finished attempt in the background, so other tasks keep starting meanwhile.
   * Several attempts can be in their gates at once; merges happen one at a time (see integrate).
   */
  private startIntegration(completion: TaskCompletion): void {
    this.track(
      completion.taskId,
      integrate(this.context, completion).then((result) => {
        this.integrationGates?.poke();
        return this.periodicFinalCheck(completion.taskId, result);
      }),
    );
  }

  /**
   * With `tests.finalEvery`, the final checks also run on the integration branch after every that
   * many merges, so a regression surfaces while there is still work to fix it. Merges wait while
   * they run. A failure goes to the planner; it does not count against completion.
   */
  private async periodicFinalCheck(taskId: string, result: IntegrationResult): Promise<IntegrationResult> {
    const { config } = this.options;
    const every = config.tests.finalEvery;
    if (every === undefined || finalGates(config).length === 0 || ManagedAgents.isManaged(this.context.state.tasks[taskId])) return result;
    const merged = this.mergedTasks();
    if (merged - this.finalCheckedAt < every) return result;
    this.finalCheckedAt = merged;
    const failure = await this.context.serial.run(() => runCompletionGates(this.context, { afterMerges: merged }));
    if (!failure) return result;
    const trigger = `The final checks failed on the integration branch after ${merged} ${merged === 1 ? "merge" : "merges"}: ${failure.gate}: ${failure.detail}\n\nAdd a task that fixes this before more work builds on it.`;
    return { ...result, replanTrigger: result.replanTrigger ? `${result.replanTrigger}\n\n${trigger}` : trigger };
  }

  /** Follows a background integration: its retry or replan trigger, or the error that stops the run. */
  private track(taskId: string, integration: Promise<IntegrationResult>): void {
    const job = integration
      .then(
        (result) => {
          if (result.retryReason) this.retryReasons.set(taskId, result.retryReason);
          if (ManagedAgents.isManaged(this.context.state.tasks[taskId])) this.managed.report(taskId, result.replanTrigger);
          else if (result.replanTrigger) this.replanTriggers.push(result.replanTrigger);
        },
        (error: unknown) => {
          this.integrationError ??= error;
        },
      )
      .finally(() => {
        this.integrating.delete(taskId);
        // The last merge in flight may leave the queue idle (`merge.promote.onIdle`).
        if (this.integrating.size === 0) this.integrationGates?.poke();
      });
    this.integrating.set(taskId, job);
  }

  /** Resolves (with nothing) when any running integration finishes; never, if none is running. */
  private nextIntegration(): Promise<undefined> {
    if (this.integrating.size === 0) return new Promise(() => undefined);
    return Promise.race(this.integrating.values()).then(() => undefined);
  }

  /**
   * Applies the user's answers waiting in the inbox. Answers other than a plain requeue go to the
   * planner on its next pass; after a resume, so do answers it has not seen yet.
   */
  private async takeAnswers(options: { resumed?: boolean } = {}): Promise<void> {
    const applied = await applyInbox(this.context);
    const news = options.resumed ? answersSincePlan(this.context.state) : applied;
    const forPlanner = news.some((answer) => answer.action !== "requeue" || answer.requested !== undefined);
    if (forPlanner && !this.replanTriggers.includes(ANSWER_TRIGGER) && !this.options.config.solo) this.replanTriggers.push(ANSWER_TRIGGER);
  }

  /** The planner chose to wait for the user, the user allowed it, and something still needs an answer. */
  private waitingForUser(): boolean {
    const { state } = this.context;
    return this.context.waitForUser() && state.waitingForUser && needsYouCount(state) > 0;
  }

  /** Resolves with `work`, or with nothing as soon as an answer arrives (or, with `wakeOnStop`, a stop). */
  private async withAnswerWait<T>(work: Promise<T>, wakeOnStop = false): Promise<T | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const answered = new Promise<undefined>((resolve) => {
      timer = setInterval(() => {
        if ((wakeOnStop && this.stopReason) || readInbox(this.context.paths.dir).length > 0 || this.plannerDue()) resolve(undefined);
      }, ANSWER_POLL_MS);
    });
    try {
      return await Promise.race([work, answered, this.planning?.then(() => undefined) ?? new Promise<undefined>(() => undefined)]);
    } finally {
      clearInterval(timer);
    }
  }

  /** The earliest time a backed-off retry may start, if one is waiting. */
  private nextRetryAt(): number | undefined {
    const { state } = this.context;
    const times = this.readyIds()
      .map((id) => state.tasks[id]?.notBefore)
      .filter((value): value is string => value !== undefined)
      .map((value) => Date.parse(value))
      .filter((time) => time > Date.now());
    return times.length > 0 ? Math.min(...times) : undefined;
  }

  /** Resolves (with nothing) when the next backed-off retry is due; never, if none is waiting. */
  /** Retries the event log while it refuses writes; resolves once one lands (recorded as event_log_recovered). */
  private logRecovery(): Promise<undefined> {
    this.logRetry ??= new Promise<undefined>((resolve) => {
      const timer = setInterval(() => {
        const { fault, faultSince } = this.log;
        try {
          if (fault) this.log.append({ type: "event_log_recovered", error: fault.message, since: faultSince ?? new Date().toISOString() });
        } catch {
          return;
        }
        clearInterval(timer);
        this.logRetry = undefined;
        resolve(undefined);
      }, LOG_RETRY_MS);
      timer.unref();
    });
    return this.logRetry;
  }

  private retryWait(): Promise<undefined> {
    const at = this.nextRetryAt();
    if (at === undefined) return new Promise(() => undefined);
    return new Promise((resolve) => setTimeout(() => resolve(undefined), Math.max(0, at - Date.now()) + 10).unref());
  }

  private readyIds(): string[] {
    const { state } = this.context;
    const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
    const ready = readyTasks(tasks)
      .map((task) => task.spec.id)
      .filter((id) => !heldByConflictLoop(state, id));
    if (state.priority.length === 0) return ready;
    const rank = (id: string) => {
      const index = state.priority.indexOf(id);
      return index === -1 ? state.priority.length : index;
    };
    return ready.map((id, index) => ({ id, index })).sort((a, b) => rank(a.id) - rank(b.id) || a.index - b.index).map((item) => item.id);
  }

  private idleTrigger(): string {
    const { state } = this.context;
    const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
    const stuck = stuckTasks(tasks);
    if (stuck.length > 0) {
      return "No task can run: every open task waits on a dependency that failed, was cancelled, is blocked or does not exist.";
    }
    const counts = new Map<string, number>();
    for (const task of tasks) counts.set(task.status, (counts.get(task.status) ?? 0) + 1);
    const summary = [...counts.entries()].map(([status, count]) => `${status}: ${count}`).join(", ");
    return `All current tasks are settled (${summary}). Review the merged work on the integration branch against the goal: add the next tasks, or set goalComplete if the goal is met.`;
  }

  private startReadyTasks(): void {
    const { state, log } = this.context;
    for (const id of this.readyIds()) {
      const task = state.tasks[id];
      if (!task || this.running.has(id) || this.pruning.has(id)) continue;
      if (this.held instanceof Set && this.held.has(id)) continue;
      if (task.status === "pending") log.append({ type: "task_status", taskId: id, status: "queued" });
      if (task.notBefore && Date.parse(task.notBefore) > Date.now()) continue;
      if (!this.agentSlotLeft()) continue;
      if (!ManagedAgents.isManaged(task) && this.plannedRunning() >= this.context.concurrency()) continue;
      if (!this.admitted()) continue;
      this.running.set(id, this.runTask(id));
    }
  }

  private async runTask(taskId: string): Promise<TaskCompletion> {
    const { context } = this;
    const task = context.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task ${taskId}`);
    const attempt = task.attempt + 1;
    const agentId = `${taskId}-a${task.agentIds.filter((id) => context.state.agents[id]?.role === "worker").length + 1}`;
    context.setTaskStatus(taskId, "running", { agentId, attempt });
    this.starting.add(taskId);
    try {
      const worktree = context.taskWorktree(taskId);
      const branch = context.taskBranch(taskId);
      const base = mergeTarget(context, taskId).branch;
      const parent = task.spec.parent;
      const hadWorktree = existsSync(join(worktree, ".git"));
      await ensureWorktree(context.root, worktree, branch, base);
      if (!hadWorktree) await this.restoreWip(taskId, worktree);
      if (!hadWorktree) await this.seed(existsSync(join(context.integrationWorktree, "node_modules")) ? context.integrationWorktree : context.root, worktree, taskId);
      if (!hadWorktree && task.pruned) {
        const from = task.branchPruned ? `its pruned branch was deleted, so attempt ${attempt} starts from ${base}` : `attempt ${attempt} started`;
        context.log.append({ type: "worktree_restored", taskId, worktree, branch, reason: from });
      }
      const continuation = await continuationNote(worktree, base, previousWorker(context.state, taskId));
      const conflictRetry = task.conflictRetry?.open ? task.conflictRetry : undefined;
      if (conflictRetry && !this.retryReasons.has(taskId)) this.retryReasons.set(taskId, conflictRetryInstruction(conflictRetry.files, base, this.options.config.merge));
      // A conflict retry is the same attempt: its handoff still stands.
      if (!conflictRetry) rmSync(join(worktree, HANDOFF_FILE), { force: true });
      rmSync(join(worktree, BLOCKED_FILE), { force: true });
      const profile = context.taskProfile(task.spec);
      const contextPolicy = context.contextPolicy(profile);
      const resumeSessionId = this.resumeUnlessLarge(resumableSession(context.state, taskId, profile), taskId, contextPolicy);
      const subagents = context.subagentPolicy(task.spec);
      const memory = context.briefMemory(agentId, task.spec);
      const steering = this.steering.channel(agentId, profile, context.adapter(profile).resumesSessions === true);
      const unread = this.steering.forBrief(taskId);
      const callerAgent = parent ? (previousWorker(context.state, parent.taskId)?.id ?? parent.agentId) : undefined;
      const parts = workerBriefParts({
        task: task.spec,
        branch,
        integrationBranch: base,
        runBranch: context.integrationBranch,
        steerToken: steering.token,
        userMessages: unread.render(steering.token),
        managedBy: callerAgent ? { agentId: callerAgent, branch: base } : undefined,
        managedChildren: this.managed.summary(taskId),
        memory,
        attempt,
        previousFailure: this.retryReasons.get(taskId),
        continuation,
        template: context.templates.worker.text,
        subagents,
        maxDepth: this.options.config.limits.maxDepth,
        userAnswers: answerSection(context.state, taskId),
        workerModels: context.workerModels(),
        tests: testTiersForBrief(this.options.config, task.spec.ownedPaths, context.state.integrationGates.lastGreenSha),
        autonomous: context.autonomous(),
        resources: context.resources?.warning(),
        pollSeconds: this.options.config.context.pollSeconds,
        heavyWaitSeconds: context.resources?.heavyWaitSeconds(),
        ideasRegister: this.options.config.ideas.register,
        maxToolOutputTokens: context.adapter(profile).capsToolOutput ? this.options.config.context.maxToolOutputTokens : undefined,
      });
      const adapter = context.adapter(profile);
      const harness = {
        profile,
        allowSubagents: subagentsEnabled({ subagents, limits: this.options.config.limits }),
        writableDirs: [await commonDir(context.root)],
        cacheDirs: this.options.config.caches.sandboxWritable ? sharedCacheDirs(context.env.env) : [],
        toolTimeoutMs: (this.options.config.recovery.toolHungMinutes || 24 * 60) * 60_000,
        resultGraceMs: this.options.config.recovery.resultGraceSeconds * 1000,
      };
      const start = resumeSessionId
        ? { prompt: joinBrief(parts), resumeSessionId }
        : await this.forkedStart(taskId, attempt, { adapter, harness, parts, worktree, branch, callerAgent, steerToken: steering.token, continuation, userMessages: unread.render(steering.token) });
      const derived = this.options.config.merge.derived;
      const handoff = handoffEnabled(this.options.config.handoff) ? new WorkerHandoff(context, { taskId, agentId, worktree, branch, base, ...(derived.length > 0 ? { resolve: async (files: string[]) => resolveDerivedConflicts(worktree, files, derived, await syncSide(worktree)) } : {}) }) : undefined;
      const controller = new AbortController();
      const stop = context.stopController.signal;
      if (stop.aborted) controller.abort();
      else stop.addEventListener("abort", () => controller.abort(), { once: true });
      // Cancelled while its worktree was being prepared, before there was anything to abort.
      if (this.cancelling.has(taskId)) controller.abort();
      this.attempts.set(taskId, { taskId, agentId, worktree, abort: () => controller.abort() });
      // AgentRunner logs agent_spawned synchronously, so the slot moves from starting to spawned in one step.
      this.starting.delete(taskId);
      const running = context.runner.run(
        adapter,
        {
          ...harness,
          agentId,
          parentId: callerAgent ?? ORCHESTRATOR_ID,
          role: "worker",
          envScope: { profile: context.taskProfileName(task.spec) },
          title: task.spec.title,
          prompt: start.prompt,
          cwd: worktree,
          readOnly: false,
          maxDepth: this.options.config.limits.maxDepth,
          timeoutMs: this.options.config.budget.taskTimeoutMinutes === undefined ? undefined : this.options.config.budget.taskTimeoutMinutes * 60_000,
          taskId,
          memorySlices: memory.slices,
          worktree,
          branch,
          ...(start.resumeSessionId ? { resumeSessionId: start.resumeSessionId } : {}),
          ...(start.fork ? { fork: start.fork } : {}),
          context: contextPolicy,
          baseRef: base,
          continuation: { max: this.options.config.recovery.maxContinuations, handoffPath: join(worktree, HANDOFF_FILE) },
          steering,
          children: this.managed.childrenOf(taskId),
          managed: parent !== undefined,
          ...(handoff ? { beforeDone: (signal: AbortSignal) => handoff.beforeDone(signal) } : {}),
        },
        controller.signal,
      );
      // The runner logged agent_spawned with the brief before its first await.
      this.steering.deliveredInBrief(unread.steerIds, agentId);
      const outcome = await running;
      return { taskId, attempt, agentId, outcome, ...(handoff?.failure ? { handoffFailure: handoff.failure } : {}) };
    } catch (error) {
      // A single task's infrastructure failure (git, spawn) must not take down a long run;
      // it is recorded and handled like a failed attempt.
      this.starting.delete(taskId);
      if (!(error instanceof Error)) throw error;
      logger.error("Task attempt could not run", { task: taskId, error: error.message });
      return { taskId, attempt, agentId, error: error.message };
    } finally {
      this.attempts.delete(taskId);
    }
  }

  /**
   * How a worker starts when it does not resume an interrupted attempt (docs/forking.md): a retry
   * continues the failed attempt's session; a managed agent spawned with `fork` copies its
   * caller's session; otherwise it forks the warm base session for its setup when there is one.
   * Without any of these it starts fresh with the whole brief.
   */
  private async forkedStart(
    taskId: string,
    attempt: number,
    input: {
      adapter: ReturnType<RunContext["adapter"]>;
      harness: Parameters<ForkBases["take"]>[1];
      parts: ReturnType<typeof workerBriefParts>;
      worktree: string;
      branch: string;
      callerAgent?: string;
      steerToken: string;
      continuation?: string;
      userMessages?: string;
    },
  ): Promise<{ prompt: string; resumeSessionId?: string; fork?: AgentLaunch["fork"] }> {
    const { adapter, parts, worktree, branch, steerToken } = input;
    const { state } = this.context;
    const config = this.options.config.fork;
    const fresh = joinBrief(parts);
    const task = state.tasks[taskId];
    // A conflict retry continues the session that did the work whatever `fork` says: it only has to rebase.
    const conflictRetry = task?.conflictRetry?.open === true;
    if (!config.enabled && !conflictRetry) return { prompt: fresh };
    const profile = input.harness.profile;
    const retry = (config.retries || conflictRetry) && adapter.resumesSessions ? retrySession(state, taskId, profile, this.context.contextPolicy(profile)?.compactAtTokens ?? RETRY_CONTEXT_LIMIT) : undefined;
    if (retry?.sessionId) {
      const brief = retryBrief({
        reason: this.retryReasons.get(taskId) ?? `The previous attempt (${retry.id}) ended: ${(retry.summary ?? retry.status).replace(/\s+/g, " ").slice(0, 1500)}`,
        continuation: input.continuation,
        userAnswers: answerSection(state, taskId),
        steerToken,
        userMessages: input.userMessages,
        managedChildren: this.managed.summary(taskId),
      });
      const prompt = `${forkHeader({ kind: "retry", worktree, branch, steerToken })}\n\n${brief}`;
      if (adapter.forksSessions && adapter.forkCacheHits) return { prompt, fork: { sessionId: retry.sessionId, kind: "retry", fromAgentId: retry.id, freshPrompt: fresh } };
      if (!adapter.resumesInPlaceOnly || retry.worktree === worktree) return { prompt, resumeSessionId: retry.sessionId };
    }
    if (!config.enabled) return { prompt: fresh };
    const caller = input.callerAgent ? state.agents[input.callerAgent] : undefined;
    if (task?.spec.fork && attempt === 1 && caller?.sessionId && adapter.forksSessions && caller.backend === profile.backend && caller.model === profile.model) {
      const prompt = `${forkHeader({ kind: "parent", worktree, branch, parentId: caller.id, steerToken })}\n\n${parts.task}`;
      return { prompt, fork: { sessionId: caller.sessionId, kind: "parent", fromAgentId: caller.id, freshPrompt: fresh } };
    }
    const base = await this.forkBases.take(adapter, input.harness, parts.shared);
    if (base) return { prompt: `${forkHeader({ kind: "base", worktree, branch })}\n\n${parts.task}`, fork: { sessionId: base, kind: "base", freshPrompt: fresh } };
    return { prompt: fresh };
  }

  /** A recreated worktree gets back the files of its last work-in-progress snapshot, if any. */
  /** A retry starts a fresh session (its brief carries the earlier attempt's work) instead of resuming one past `context.compactAtTokens`. */
  private resumeUnlessLarge(sessionId: string | undefined, taskId: string, policy: { compactAtTokens: number; fresh: boolean } | undefined): string | undefined {
    if (!sessionId || !policy?.fresh) return sessionId;
    const previous = previousWorker(this.context.state, taskId);
    const tokens = previous?.contextTokens ?? 0;
    if (!previous || tokens < policy.compactAtTokens) return sessionId;
    this.context.log.append({ type: "context_reset", agentId: previous.id, contextTokens: tokens, compactAtTokens: policy.compactAtTokens, sessionId });
    return undefined;
  }

  private async restoreWip(taskId: string, worktree: string): Promise<void> {
    const ref = wipRef(this.runId, taskId);
    let sha: string;
    try {
      sha = await git(this.context.root, ["rev-parse", "--verify", "-q", ref]);
    } catch (error) {
      if (error instanceof GitError) return;
      throw error;
    }
    await restoreSnapshot(worktree, sha, this.options.config.recovery.keepWip);
    logger.info("Restored work in progress into a recreated worktree", { task: taskId, sha: sha.slice(0, 8) });
  }

  private checkBudgets(): void {
    if (this.stopReason) return;
    const { state, log } = this.context;
    const budget = this.context.limits();
    const tokens = state.totals.usage.inputTokens + state.totals.usage.outputTokens;
    const wallMinutes = wallTimeMs(state, new Date().toISOString()) / 60_000;
    const checks: { kind: "cost" | "tokens" | "wall"; used: number; limit?: number }[] = [
      { kind: "cost", used: state.totals.costUsd, limit: budget.maxCostUsd },
      { kind: "tokens", used: tokens, limit: budget.maxTokens },
      { kind: "wall", used: wallMinutes, limit: budget.maxWallMinutes },
    ];
    for (const check of checks) {
      if (check.limit === undefined || check.used < check.limit) continue;
      log.append({ type: "budget", kind: check.kind, used: check.used, limit: check.limit, exhausted: true });
      this.requestStop(`${check.kind} budget reached (${check.used.toFixed(2)} of ${check.limit})`);
      return;
    }
    this.checkAgentCap();
  }

  /**
   * Once the cap is reached no new planner or worker starts. Running workers finish, so their
   * subagents can still push the count past the cap; that is recorded, not prevented.
   */
  private checkAgentCap(): void {
    const { state, log } = this.context;
    const limit = this.context.limits().maxAgents;
    if (limit === undefined) return;
    const used = agentsSpawned(state);
    const logged = state.caps.filter((cap) => cap.kind === "agents");
    const exceeded = used > limit && !logged.some((cap) => cap.used > limit);
    if (used >= limit && (logged.length === 0 || exceeded)) {
      const latest = state.agentOrder.at(-1);
      log.append({ type: "cap", kind: "agents", used, limit, agentId: exceeded ? latest : undefined });
      logger.warn(exceeded ? "Agent cap exceeded by subagents" : "Agent cap reached", { used, limit });
    }
    if (used >= limit && this.running.size === 0 && !this.stopReason) this.requestStop(`agent cap reached (${used} of ${limit})`);
  }

  private agentSlotLeft(): boolean {
    const limit = this.context.limits().maxAgents;
    if (limit === undefined) return true;
    return agentsSpawned(this.context.state) + this.starting.size < limit;
  }

  /** A completed run lands its integration head; with promotions, only once that head is the last green commit. */
  private async landResult(integrationSha: string): Promise<void> {
    const lastGreen = this.context.state.integrationGates.lastGreenSha;
    if (this.integrationGates?.promoting && lastGreen !== integrationSha) {
      logger.warn("Not landing: the integration head is not the last green commit", { run: this.runId, head: integrationSha.slice(0, 10), lastGreen: lastGreen?.slice(0, 10) });
      return;
    }
    await landOnBase(this.context, integrationSha);
  }

  /**
   * Removes worktrees whose work is safe on a branch. The integration checkout stays when the
   * result did not land, and task branches stay unless they are merged into integration.
   */
  private async cleanup(status: Exclude<RunStatus, "running">): Promise<void> {
    const { context } = this;
    const policy = this.options.config.cleanup;
    if (policy === "never" || (policy === "on-success" && status !== "completed")) return;
    try {
      const keep = context.state.landed ? [] : ["_integration"];
      const worktrees = await removeRunWorktrees(context.root, context.worktreeRoot(), keep);
      const unmerged: string[] = [context.integrationBranch, context.memoryBranch];
      for (const taskId of context.state.taskOrder) {
        const branch = context.taskBranch(taskId);
        if ((await branchExists(context.root, branch)) && !(await isAncestor(context.root, branch, context.integrationBranch))) unmerged.push(branch);
      }
      const branches = await deleteRunBranches(context.root, this.runId, unmerged);
      logger.info("Cleaned up the run's worktrees", { run: this.runId, worktrees: worktrees.length, branches: branches.length, kept: keep.join(",") || undefined });
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      logger.warn("Could not clean up the run's worktrees; remove them with octoswarm clean", { run: this.runId, error: error.message });
    }
  }

  private async finish(status: Exclude<RunStatus, "running">, reason: string): Promise<RunOutcome> {
    const { context } = this;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    await this.pruneChain;
    this.steering.finish(`the run ${status === "completed" ? "finished" : status} before the agent read it`, { keepPlannerFeedback: status !== "completed" });
    let integrationSha: string | undefined;
    await context.artifacts?.idle();
    if (status !== "failed") {
      context.writePlan(ORCHESTRATOR_ID);
      await context.commitMemory(`run ${status}`);
      integrationSha = await headSha(context.integrationWorktree);
      if (status === "completed" && this.options.config.land) await this.landResult(integrationSha);
    }
    context.log.append({ type: "agent_finished", agentId: ORCHESTRATOR_ID, status: status === "completed" ? "done" : status === "failed" ? "failed" : "cancelled", summary: reason });
    context.log.append({ type: "run_finished", status, reason, integrationSha });
    logger.info("Run finished", { run: this.runId, status, reason, costUsd: context.state.totals.costUsd.toFixed(2) });
    await this.cleanup(status);
    return { runId: this.runId, status, reason, state: context.state, integrationBranch: context.integrationBranch };
  }
}

function afterMergesTrigger(count: number): string {
  return `${count} ${count === 1 ? "task has" : "tasks have"} merged since your last pass (replan.afterMerges). Review the merged work against the plan: adjust the remaining tasks if it changed what they need.`;
}
