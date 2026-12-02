import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentAdapter } from "../agents/adapter.js";
import type { AdapterRegistry } from "../agents/registry.js";
import type { Config, RoleProfile, SubagentPolicy } from "../config/config.js";
import { availableRunners, type Catalog } from "../catalog/catalog.js";
import { TEMPLATE_NAMES, loadTemplate, type LoadedTemplate, type TemplateName } from "../prompts/templates.js";
import { scopedEnv, secretValues, type EnvMap, type EnvTarget, type ResolvedEnv } from "../config/env.js";
import { withoutSecretsLocation } from "../requests/checks.js";
import { secretsDirOf } from "./requests.js";
import { readEvents, type EventLog } from "../events/log.js";
import type { PlanChoice, TaskSpec, TaskStatus } from "../events/types.js";
import { commitAll, headSha } from "../git/git.js";
import { ProjectMemory, memoryCutSummary, selectMemory, type BriefMemory, type MemoryWrite } from "../memory/memory.js";
import type { RunState } from "../state/run-state.js";
import type { RunPaths } from "../state/run-store.js";
import { assertTransition } from "../state/task-machine.js";
import { AgentRunner, type AgentLaunch, type RunCoordination } from "./agent-runner.js";
import { briefPlan, renderPlan } from "./briefs.js";
import { logger } from "../log.js";
import { startCoordinationService } from "../coordination/index.js";
import { startCoordinationHooks } from "../git/coordination-hooks.js";
import { recoverCoordinationConfigs } from "../agents/coordination-config.js";
import { SerialQueue } from "./serial.js";
import { ArtifactStore } from "../artifacts/store.js";
import type { ArtifactsApi } from "../coordination/artifacts-api.js";
import type { RosterApi } from "../coordination/roster-api.js";
import type { HumanApi } from "../coordination/human-api.js";
import { createHumanApi } from "../human/inbox.js";
import { buildRoster, formatRoster, mailDirectory } from "../coordination/roster.js";
import type { DirectoryEntry } from "../coordination/recipients.js";
import { ResourceService, heavyBinDir } from "../resources/service.js";
import { ProcessReaper, describeReap, type ReapReport } from "../processes/reaper.js";
import { KillGuard, killGuardDir } from "../processes/kill-guard.js";
import type { GateProcesses } from "../gates/gate.js";
import { ORCHESTRATOR_ID, type ProcessesReapedEvent } from "../events/types.js";
import { RunawayWatch } from "../resources/runaway.js";
import { AgentFootprints } from "../resources/admission.js";
import { reapSignature } from "../resources/heavy.js";
import { formatBytes } from "../processes/describe.js";

/** Shared, per-run services used by the planning and integration steps. */
export class RunContext {
  readonly runner: AgentRunner;
  readonly memory: ProjectMemory;
  readonly integrationWorktree: string;
  /** The planner's own checkout of the integration branch, detached at the commit a pass starts on. */
  readonly plannerWorktree: string;
  readonly integrationBranch: string;
  /** Memory lives on its own branch so it is versioned but never lands in the product. */
  readonly memoryWorktree: string;
  readonly memoryBranch: string;
  readonly stopController = new AbortController();
  /**
   * Merges, completion gates and applying a finished plan run through this queue, one at a time.
   * Gates run in task worktrees and a planner reads its own checkout; neither waits for it.
   */
  readonly serial = new SerialQueue();
  /** Feedback to the planner that a planning pass is reading right now. */
  readonly feedbackInFlight = new Set<string>();
  /** A regular planning pass is running (it may read feedback that arrives meanwhile; see late-feedback.ts). */
  planningPass = false;
  /** Feedback that arrived during the running pass and was shown to it; only these may be acknowledged late. */
  readonly lateFeedbackShown = new Set<string>();
  /** Orchestrator mail that a planning pass is reading right now. */
  readonly mailInFlight = new Set<string>();
  /** Delivers the messages a planning pass forwarded (set by the orchestrator). */
  onForwards?: (steerIds: string[]) => void;
  /** Gates and merges a task the planner accepted as it is, in the background (set by the orchestrator). */
  onAccept?: (taskId: string, reason: string) => void;
  /** Stops a running task the plan cancelled; it started after the planner read the task table (set by the orchestrator). */
  onCancelRunning?: (taskId: string, reason: string) => void;
  /** Recreates a pruned task's worktree from its branch, if the branch is still there (set by the orchestrator). */
  recreateWorktree?: (taskId: string, reason: string) => Promise<void>;
  /** Agents' measured memory without their heavy commands (`resources.admission.fit`). */
  readonly footprints = new AgentFootprints();
  /** Fix-first: a finished task's merge into the integration branch waits here while the queue holds for fixes (set by the orchestrator). */
  mergeHold?: { waitToMerge(taskId: string): Promise<void> };
  /** Memory commits, from merges, blockers, answers and plans, one at a time. */
  private readonly memoryCommits = new SerialQueue();
  /** Runaway stops of a heavy command signature counted before it last ran to its end; they no longer refuse it. */
  private readonly cleanStops = new Map<string, number>();
  /** Memory commits that failed in a row, and the pending retry of the last one. */
  private memoryFailures = 0;
  private memoryRetryTimer?: NodeJS.Timeout;
  readonly templates: Record<TemplateName, LoadedTemplate>;
  /** Set once discovery has run for this session. */
  catalog?: Catalog;
  planSummary = "";
  coordination?: RunCoordination;
  /** Screenshots, videos and reports copied into the run (`artifacts.enabled`). */
  readonly artifacts?: ArtifactStore;
  /** Memory and process headroom, admission and heavy-command slots (`resources.enabled`). */
  readonly resources?: ResourceService;
  /** Marks agent and gate processes and stops what they leave running (`processes.reapOnExit`). */
  readonly processes: ProcessReaper;
  /** Owner-scoped pkill/killall on agents' PATH (`processes.guardKills`); unset when off or it could not be written. */
  readonly killGuard?: KillGuard;
  /** Stops runaway heavy commands and agent tools while they run (`resources.reaper`); unset with resources off. */
  readonly runaway?: RunawayWatch;

  constructor(
    readonly root: string,
    readonly runId: string,
    readonly paths: RunPaths,
    readonly log: EventLog,
    readonly state: RunState,
    readonly config: Config,
    readonly env: ResolvedEnv,
    readonly registry: AdapterRegistry,
  ) {
    if (config.artifacts.enabled) this.artifacts = new ArtifactStore(paths.dir, log, config.artifacts, state.artifacts);
    if (config.resources.enabled) this.resources = new ResourceService(config.resources, log, heavyBinDir(paths.dir));
    this.processes = new ProcessReaper(runId, config.processes);
    const resources = this.resources;
    if (resources) {
      resources.taskOf = (agentId) => this.state.agents[agentId]?.taskId;
      resources.refuse = (key, name, agentId, stopped) => this.refuseRepeat(key, name, agentId, stopped);
      resources.ranClean = (key, agentId) => this.ranClean(key, agentId);
      if (config.resources.admission.fit) resources.footprints = this.footprints;
    }
    if (resources && config.resources.reaper.enabled) {
      this.runaway = new RunawayWatch({
        reaper: config.resources.reaper,
        heavy: config.resources.heavy,
        slots: resources.heavy,
        processes: this.processes,
        log,
        view: () => resources.pressureView(),
        docker: config.processes.docker,
        taskOf: (agentId) => this.state.agents[agentId]?.taskId,
        notify: (agentId, subject, body) => this.coordination?.service.coordinator.send(ORCHESTRATOR_ID, agentId, subject, body),
        repeats: (signature) => this.stopsSinceClean(signature),
        ...(config.resources.admission.fit ? { onFootprints: (base: Map<string, number>) => this.footprints.observe(base) } : {}),
      });
    }
    if (config.processes.guardKills && process.platform !== "win32") {
      try {
        this.killGuard = new KillGuard(killGuardDir(paths.dir));
      } catch (error) {
        logger.warn("Could not install the owner-scoped pkill/killall for agents; their kill commands are not limited", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    log.redact(withoutSecretsLocation(secretValues(config.env, env), secretsDirOf(root, config.requests)));
    log.redact([config.notify.human.command, config.notify.human.webhook, config.health.notify?.command, config.health.notify?.webhook].filter((value): value is string => value !== undefined));
    this.runner = new AgentRunner(
      log,
      paths.raw,
      (launch) => this.launchEnv(launch),
      config.pricing,
      () => this.coordination,
      (sessionId) => this.state.sessionUsage[sessionId],
      () => this.artifacts,
      (agentId, path) => this.agentEnv(agentId, path),
      { track: (agentId, pid) => this.processes.track(agentId, pid), end: (agentId, taskId) => this.reapAttempt(agentId, taskId) },
      config.context.maxToolOutputTokens,
    );
    this.integrationWorktree = join(this.worktreeRoot(), "_integration");
    this.plannerWorktree = join(this.worktreeRoot(), "_planner");
    this.integrationBranch = `octoswarm/${runId}/integration`;
    this.memoryWorktree = join(this.worktreeRoot(), "_memory");
    this.memoryBranch = `octoswarm/${runId}/memory`;
    if (this.resources) this.resources.diskPaths = [root, this.worktreeRoot(), paths.dir];
    this.memory = new ProjectMemory(join(this.memoryWorktree, "memory"));
    this.templates = Object.fromEntries(TEMPLATE_NAMES.map((name) => [name, loadTemplate(root, name)])) as Record<TemplateName, LoadedTemplate>;
  }

  /**
   * An attempt ended: stops every process it left running and frees its heavy-command slots.
   * Passes of one attempt (continuations, interrupts, steering) are never reaped in between; the
   * next attempt of a task starts only after this returns. Never throws.
   */
  async reapAttempt(agentId: string, taskId?: string): Promise<void> {
    try {
      const report = await this.processes.reap(agentId);
      const slots = this.resources?.heavy?.releaseAgent(agentId) ?? [];
      if (slots.length > 0) this.resources?.logStatus(false);
      if (!report && slots.length === 0) return;
      this.recordReap({ reason: "attempt", agentId, taskId }, report, slots.length);
    } catch (error) {
      logger.warn("Could not stop the processes an attempt left running", { agent: agentId, error: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Per-agent environment: the heavy-command shims and the kill guard first on `path`, and the owner stamp. */
  private agentEnv(agentId: string, path?: string): Record<string, string> {
    const env: Record<string, string> = { ...this.resources?.envFor(agentId, path), ...this.processes.stamp(agentId) };
    if (this.killGuard) env.PATH = `${this.killGuard.dir}:${env.PATH ?? path ?? this.env.env.PATH ?? ""}`;
    return env;
  }

  private readonly scopedEnvs = new Map<string, EnvMap>();

  /** The configured environment for `target` (config/env.ts), before Octoswarm's per-process variables. */
  envFor(target: EnvTarget): EnvMap {
    const key = `${target.kind ?? ""}\0${target.backend ?? ""}\0${target.profile ?? ""}`;
    let env = this.scopedEnvs.get(key);
    if (!env) {
      env = scopedEnv(this.config.env, this.env, target).env;
      this.scopedEnvs.set(key, env);
    }
    return env;
  }

  /** Gate, test and check commands. */
  get gateEnv(): EnvMap {
    return this.envFor({ kind: "gates" });
  }

  /** An agent's: planners run the planner profile, workers their task's profile when the launch names one. */
  private launchEnv(launch: AgentLaunch): EnvMap {
    const planner = launch.role === "planner";
    const kind = launch.envScope?.kind ?? (planner ? "planner" : "worker");
    const profile = launch.envScope?.profile ?? (planner ? "planner" : undefined);
    return this.envFor({ kind, backend: launch.profile.backend, profile });
  }

  /** The role profile name a task's agents take env from: its own when it exists, else the default worker's. */
  taskProfileName(spec: TaskSpec): string {
    return this.config.roles[spec.profile] ? spec.profile : "worker";
  }

  /** For gate commands of `taskId`: marks what they start, keeps agents' kill commands off them, and stops what they leave behind. */
  gateProcesses(taskId: string): GateProcesses {
    return {
      stamp: (owner) => this.processes.stamp(owner),
      track: (owner, pid) => {
        this.processes.track(owner, pid);
        this.killGuard?.protect(owner, pid);
      },
      owner: () => `gate:${taskId}:${randomUUID().slice(0, 8)}`,
      reap: async (owner, gate) => {
        try {
          const report = await this.processes.reap(owner);
          if (report) this.recordReap({ reason: "gate", agentId: this.latestAttempt(taskId), taskId, gate }, report, 0);
        } catch (error) {
          logger.warn("Could not stop the processes a gate command left running", { task: taskId, gate, error: error instanceof Error ? error.message : String(error) });
        } finally {
          this.killGuard?.release(owner);
        }
      },
    };
  }

  /**
   * On resume: processes stamped with this run belong to attempts and gates of an earlier session
   * (none of this session's has started yet). Stops them. Returns how many were stopped.
   */
  async sweepOrphanProcesses(): Promise<number> {
    let total = 0;
    try {
      for (const report of await this.processes.sweep()) {
        const gate = /^gate:([^:]+):/.exec(report.owner);
        const taskId = gate ? gate[1] : this.state.agents[report.owner]?.taskId;
        const agentId = gate ? (taskId ? this.latestAttempt(taskId) : undefined) : this.state.agents[report.owner] ? report.owner : undefined;
        this.recordReap({ reason: "orphan", agentId, taskId }, report, 0);
        total += report.processes;
      }
    } catch (error) {
      logger.warn("Could not stop processes an earlier session left running", { error: error instanceof Error ? error.message : String(error) });
    }
    return total;
  }

  private recordReap(fields: Pick<ProcessesReapedEvent, "reason" | "agentId" | "taskId" | "gate">, report: ReapReport | undefined, heavySlots: number): void {
    const processes = report?.processes ?? 0;
    const containers = report?.containers ?? [];
    if (processes === 0 && containers.length === 0 && heavySlots === 0) return;
    const summary = { processes, forced: report?.forced ?? 0, freedBytes: report?.freedBytes ?? 0, heaviest: report?.heaviest ?? [], containers };
    logger.info(fields.reason === "orphan" ? "Stopped processes an earlier session left running" : fields.reason === "gate" ? "Stopped processes a gate command left running" : "Stopped processes an attempt left running", {
      agent: fields.agentId,
      task: fields.taskId,
      gate: fields.gate,
      stopped: describeReap(summary),
      heavySlots: heavySlots || undefined,
    });
    this.log.append({
      type: "processes_reaped",
      ...fields,
      ...summary,
      containers: containers.length > 0 ? containers : undefined,
      ...(heavySlots > 0 ? { heavySlots } : {}),
      graceSeconds: this.config.processes.graceSeconds,
    });
  }

  /** The task's newest attempt, the one whose work its gates check. */
  private latestAttempt(taskId: string): string | undefined {
    const ids = this.state.tasks[taskId]?.agentIds ?? [];
    for (let index = ids.length - 1; index >= 0; index--) {
      const role = this.state.agents[ids[index]!]?.role;
      if (role === "worker") return ids[index];
    }
    return ids.at(-1);
  }

  /** Start under the run lock. Replayed leases belong to interrupted processes, never this session. */
  async startCoordination(): Promise<void> {
    if (this.coordination) return;
    mkdirSync(this.paths.coordination, { recursive: true, mode: 0o700 });
    await recoverCoordinationConfigs(join(this.paths.coordination, "agents"));
    const service = await startCoordinationService({
      log: this.log,
      events: readEvents(this.paths.events),
      isTask: (id) => Boolean(this.state.tasks[id]),
      predecessors: (id) => this.earlierAttempts(id),
      directory: () => this.mailDirectory(),
      credentialDir: join(this.paths.coordination, "credentials"),
    });
    try {
      const hooks = await startCoordinationHooks(service, join(this.paths.coordination, "hooks"));
      this.coordination = { service, hooks, configRoot: join(this.paths.coordination, "agents") };
      this.stopController.signal.addEventListener("abort", () => service.coordinator.park(), { once: true });
    } catch (error) {
      await service.close();
      throw error;
    }
  }

  /** Leases are released only when the run completed; otherwise they stay parked for a resume. */
  async closeCoordination(): Promise<void> {
    const coordination = this.coordination;
    this.coordination = undefined;
    if (!coordination) return;
    try {
      await coordination.hooks.close();
    } finally {
      await coordination.service.close({ releaseLeases: this.state.status === "completed" });
    }
  }

  /** `attach_artifact` for the coordination endpoint: the caller's file, read from its worktree. */
  artifactsApi(): ArtifactsApi | undefined {
    const store = this.artifacts;
    if (!store) return undefined;
    return {
      attach: async (callerId, request) => {
        const agent = this.state.agents[callerId];
        const task = agent?.taskId;
        const root = agent?.worktree ?? (task ? this.taskWorktree(task) : undefined);
        const open = Object.entries(agent?.openTools ?? {}).find(([, call]) => call.name.includes("attach_artifact"));
        return store.attach({ agentId: callerId, taskId: task, root, path: request.path, kind: request.kind, caption: request.caption, milestone: request.milestone, callId: open?.[0], source: "tool" });
      },
    };
  }

  /** `message_human` for the coordination endpoint, recorded in this run's log. */
  humanApi(): HumanApi {
    return createHumanApi({ state: this.state, log: this.log, config: this.config.notify.human });
  }

  /** `roster` for the coordination endpoint, read from the same RunState as the mail directory. */
  rosterApi(waiting?: (taskId: string) => boolean): RosterApi {
    return { roster: (callerId, request) => formatRoster(buildRoster(this.state, callerId, { ...request, waiting })) };
  }

  /** Worker attempts with their tasks, oldest first: who a send can address by task id or title. */
  mailDirectory(): Omit<DirectoryEntry, "live">[] {
    return mailDirectory(this.state);
  }

  /** Earlier worker attempts of the agent's task, oldest first. */
  earlierAttempts(agentId: string): string[] {
    const taskId = this.state.agents[agentId]?.taskId;
    if (!taskId) return [];
    const earlier: string[] = [];
    for (const id of this.state.agentOrder) {
      if (id === agentId) break;
      const agent = this.state.agents[id];
      if (agent?.role === "worker" && agent.taskId === taskId) earlier.push(id);
    }
    return earlier;
  }

  worktreeRoot(): string {
    return join(resolve(this.root, this.config.worktreeRoot), this.runId);
  }

  taskWorktree(taskId: string): string {
    return join(this.worktreeRoot(), taskId);
  }

  taskBranch(taskId: string): string {
    return `octoswarm/${this.runId}/${taskId}`;
  }

  profile(name: string): RoleProfile {
    return this.config.roles[name] ?? this.config.roles.worker;
  }

  /** The planner's backend + model for a task, keeping effort/args from a profile on the same backend. */
  taskProfile(spec: TaskSpec): RoleProfile {
    const escalated = this.state.tasks[spec.id]?.runner;
    if (escalated) return { ...escalated };
    const named = this.profile(spec.profile);
    if (!spec.backend || !spec.model) return named;
    const sameBackend = named.backend === spec.backend ? named : Object.values(this.config.roles).find((role) => role.backend === spec.backend && role !== this.config.roles.planner);
    return { ...(sameBackend ?? {}), backend: spec.backend, model: spec.model };
  }

  /**
   * Flags and config win, then a limit the user asked for in the goal or feedback (the planner
   * records it as a `concurrency` choice from the user). A limit the planner set by itself does not
   * bind: the resource governor decides how many run.
   */
  /**
   * Refuses a heavy command stopped `resources.reaper.maxRepeats` times with the same directory and
   * arguments since it last ran to its end: it would only be stopped again. `stopped` is the
   * refusal the agent's own stops call for; the task's count also covers its earlier attempts and
   * survives a resume. Any change runs normally.
   */
  private refuseRepeat(key: string, name: string, agentId: string | undefined, stopped: string | undefined): string | undefined {
    const limit = this.config.resources.reaper.maxRepeats;
    if (limit <= 0) return undefined;
    const taskId = agentId ? this.state.agents[agentId]?.taskId : undefined;
    const signature = reapSignature(key, taskId);
    const entry = signature ? this.state.resources?.signatures?.[signature] : undefined;
    const count = signature ? this.stopsSinceClean(signature) : 0;
    if (!stopped && count < limit) return undefined;
    const reaps = Math.max(count, limit);
    const peak = formatBytes(entry?.peakBytes ?? 0);
    const message = stopped ?? `refused: ${name} was stopped ${count} times in this task running exactly this command (most memory: ${peak}), so it is not run again unchanged. Change something first: smaller inputs or scenes, fewer threads or parallel jobs, a lighter mode, or split the work into smaller steps. If it cannot be made lighter, write BLOCKED.md saying so.`;
    this.log.append({ type: "heavy_refused", ...(agentId ? { agentId } : {}), ...(taskId ? { taskId } : {}), name, signature: signature ?? key, reaps, peakBytes: entry?.peakBytes ?? 0, message });
    logger.warn("Refused a heavy command stopped too often unchanged", { agent: agentId, task: taskId, name, reaps, peak });
    return message;
  }

  /** Runaway stops of `signature` since it last ran to its end. */
  private stopsSinceClean(signature: string): number {
    const count = this.state.resources?.signatures?.[signature]?.count ?? 0;
    return Math.max(0, count - (this.cleanStops.get(signature) ?? 0));
  }

  private ranClean(key: string, agentId: string | undefined): void {
    const taskId = agentId ? this.state.agents[agentId]?.taskId : undefined;
    const signature = reapSignature(key, taskId);
    const count = signature ? this.state.resources?.signatures?.[signature]?.count : undefined;
    if (signature && count) this.cleanStops.set(signature, count);
  }

  /** The worker limit: the configured or chosen one, lowered while admission adapts to runaways (`resources.admission.adaptive`). */
  concurrency(): number {
    const adapted = this.config.resources.admission.adaptive ? this.state.resources?.concurrency?.limit : undefined;
    return Math.min(chosenConcurrency(this.config, this.state), adapted ?? Number.POSITIVE_INFINITY);
  }

  /** The worker limit before admission lowers it. */
  chosenConcurrency(): number {
    return chosenConcurrency(this.config, this.state);
  }

  subagentPolicy(spec: TaskSpec): SubagentPolicy {
    if (this.config.explicit.includes("subagents")) return this.config.subagents;
    return spec.subagents ?? this.state.runChoices.subagents ?? this.config.subagents;
  }

  /**
   * Hard caps. A value set with a flag or the config overrides the planner's (so a resume can
   * raise a cap); otherwise the cap the planner read from the goal applies.
   */
  limits(): { maxCostUsd?: number; maxTokens?: number; maxWallMinutes?: number; maxAgents?: number } {
    const { budget, limits } = this.config;
    const chosen = this.state.runChoices;
    return {
      maxCostUsd: budget.maxCostUsd ?? chosen.maxCostUsd,
      maxTokens: budget.maxTokens,
      maxWallMinutes: budget.maxWallMinutes ?? chosen.maxWallMinutes,
      maxAgents: limits.maxAgents ?? chosen.maxAgents,
    };
  }

  /** The user asked to be waited for on blockers: with a flag or config, or in the goal (via the planner). Never under full autonomy. */
  waitForUser(): boolean {
    if (this.autonomous()) return false;
    return this.config.waitForUser || this.state.runChoices.waitForUser === true;
  }

  /** Agents never ask the user (`autonomy: "full"`): the planner answers their questions. */
  autonomous(): boolean {
    return this.config.autonomy === "full";
  }

  /** The worker pool fixed by flags or config, as role profiles in the user's order. */
  poolProfiles(): RoleProfile[] {
    const { config } = this;
    if (!config.explicit.includes("workers")) return [];
    return config.workerPool.flatMap((name) => (config.roles[name] ? [config.roles[name]] : []));
  }

  /**
   * Backend + model pairs the planner may assign: the user's pool from flags or config, else the
   * worker models the goal lists (recorded by the planner as run.workerModels), else everything
   * that works.
   */
  allowedRunners(): { backend: string; model: string }[] | undefined {
    const pool = this.poolProfiles();
    if (pool.length > 0) return pool.map((role) => ({ backend: role.backend, model: role.model }));
    const available = this.catalog ? availableRunners(this.catalog) : undefined;
    const fromGoal = this.state.runChoices.workerModels;
    if (!fromGoal || fromGoal.length === 0) return available;
    const listed = fromGoal.map((runner) => ({ backend: runner.slice(0, runner.indexOf(":")), model: runner.slice(runner.indexOf(":") + 1) }));
    return available ? listed.filter((runner) => available.some((item) => item.backend === runner.backend && item.model === runner.model)) : listed;
  }

  /** The user's worker pool with their descriptions, for the planner; empty when no pool is fixed. */
  workerModels(): string {
    const pool = this.poolProfiles();
    if (pool.length >= 2) {
      return pool
        .map((role, index) => `- ${role.backend} / ${role.model}${index === 0 ? " (default)" : ""}${role.description ? `: ${role.description}` : ""}`)
        .join("\n");
    }
    const listed = pool.length === 0 ? (this.state.runChoices.workerModels ?? []) : [];
    if (listed.length < 2) return "";
    return listed.map((runner) => `- ${runner.replace(":", " / ")}`).join("\n");
  }

  /** Lines describing settings fixed by flags or config, for the planner. */
  overrides(): string {
    const { config } = this;
    const lines: string[] = [];
    if (config.explicit.includes("worker") && !config.explicit.includes("workers")) {
      lines.push(`- Every task runs on ${config.roles.worker.backend} / ${config.roles.worker.model}.`);
    }
    const pool = this.poolProfiles();
    if (pool.length === 1) lines.push(`- Every task runs on ${pool[0]?.backend} / ${pool[0]?.model}.`);
    if (pool.length > 1) lines.push(`- Workers come only from the worker models listed under "What is available"; pick one per task.`);
    if (config.explicit.includes("concurrency") && config.concurrency !== undefined) lines.push(`- At most ${config.concurrency} workers at once.`);
    if (config.explicit.includes("subagents")) lines.push(`- Subagents: ${config.subagents}.`);
    const { budget, limits } = config;
    if (budget.maxCostUsd !== undefined) lines.push(`- Spend cap: $${budget.maxCostUsd}.`);
    if (budget.maxWallMinutes !== undefined) lines.push(`- Wall-time cap: ${budget.maxWallMinutes} minutes.`);
    if (budget.maxTokens !== undefined) lines.push(`- Token cap: ${budget.maxTokens}.`);
    if (limits.maxAgents !== undefined) lines.push(`- Agent cap: ${limits.maxAgents}.`);
    if (config.solo) lines.push("- Solo run: one worker on the whole goal.");
    if (config.escalation.length > 0) {
      lines.push(`- A failed attempt is retried on the next model of this ladder (weakest first), if its model is on it: ${config.escalation.map((step) => `${step.backend} / ${step.model}`).join(" -> ")}. Up to ${config.maxAttempts} attempts per task.`);
    }
    return lines.join("\n");
  }

  adapter(profile: RoleProfile): AgentAdapter {
    return this.registry.get(profile.backend);
  }

  /** `context.compactAtTokens` for an agent on this backend: the CLI's own compaction, or a fresh session at the next boundary. */
  contextPolicy(profile: RoleProfile): { compactAtTokens: number; fresh: boolean } | undefined {
    const { compactAtTokens, strategy } = this.config.context;
    if (compactAtTokens === undefined) return undefined;
    return { compactAtTokens, fresh: strategy === "fresh" || this.adapter(profile).compactsNatively !== true };
  }

  setTaskStatus(taskId: string, status: TaskStatus, extra: { reason?: string; agentId?: string; attempt?: number; notBefore?: string } = {}): void {
    const task = this.state.tasks[taskId];
    if (!task) throw new Error(`Unknown task ${taskId}`);
    if (task.status === status) return;
    assertTransition(taskId, task.status, status);
    this.log.append({ type: "task_status", taskId, status, ...extra });
  }

  activity(text: string): void {
    this.log.append({ type: "agent_activity", agentId: "orchestrator", activity: text });
  }

  recordMemory(writes: (MemoryWrite | undefined)[], agentId: string, taskId?: string): void {
    for (const write of writes) {
      if (!write) continue;
      this.log.append({
        type: "memory_write",
        agentId,
        kind: write.kind,
        file: write.file,
        text: write.text.slice(0, 8000),
        taskId,
        decision: write.decision,
        defaultFor: write.defaultFor,
      });
    }
  }

  /** Memory for a brief (a task's worker, or the planner without one), with a warning when it had to be cut. */
  briefMemory(agentId: string, task?: TaskSpec): BriefMemory {
    const memory = selectMemory(this.memory.read(), task, this.config.memoryBudgetChars, { plan: briefPlan(this.state, this.planSummary) });
    const cut = memoryCutSummary(memory.slices);
    if (cut) logger.warn("Memory cut to fit the brief; raise memoryBudgetChars to give agents more context", { agent: agentId, budget: this.config.memoryBudgetChars, cut });
    return memory;
  }

  writePlan(agentId: string): void {
    this.recordMemory([this.memory.writePlan(renderPlan(this.state, this.planSummary))], agentId);
  }

  /**
   * Commits memory on the memory branch; each commit doubles as a resumable checkpoint. Never
   * throws: memory is bookkeeping, and its files stay on disk, so a failed commit is a warning and
   * is tried again after a backoff (or by the next commit, whichever comes first).
   */
  commitMemory(label: string): Promise<void> {
    return this.memoryCommits.run(async () => {
      try {
        const committed = await commitAll(this.memoryWorktree, `octoswarm: ${label}`);
        this.memoryFailures = 0;
        clearTimeout(this.memoryRetryTimer);
        this.memoryRetryTimer = undefined;
        if (!committed) return;
        this.log.append({ type: "checkpoint", integrationSha: await headSha(this.integrationWorktree), memorySha: await headSha(this.memoryWorktree), label });
      } catch (error) {
        this.memoryFailures++;
        const message = error instanceof Error ? error.message : String(error);
        const retry = !this.stopController.signal.aborted;
        const delayMs = Math.min(memoryRetry.maxMs, memoryRetry.baseMs * 2 ** (this.memoryFailures - 1));
        logger.warn("Memory commit failed; the run continues and the commit is retried", { label, failures: this.memoryFailures, error: message.slice(0, 500) });
        this.log.append({
          type: "bookkeeping_failed",
          what: "memory_commit",
          label,
          error: message.slice(0, 2000),
          failures: this.memoryFailures,
          ...(retry ? { retryInSeconds: Math.round(delayMs / 1000) } : {}),
        });
        if (retry && !this.memoryRetryTimer) {
          this.memoryRetryTimer = setTimeout(() => {
            this.memoryRetryTimer = undefined;
            if (!this.stopController.signal.aborted) void this.commitMemory(`retry of ${label}`);
          }, delayMs);
          this.memoryRetryTimer.unref();
        }
      }
    });
  }
}

/** Backoff between tries of a failed memory commit: 30 s doubling, at most 5 min. */
export const memoryRetry = { baseMs: 30_000, maxMs: 5 * 60_000 };

/** The user asked for a concurrency limit: in the goal or feedback, as the planner recorded it. */
export function userChoseConcurrency(state: Pick<RunState, "choices">, more: readonly PlanChoice[] = []): boolean {
  return [...more, ...state.choices].some((choice) => choice.topic === "concurrency" && choice.source === "user");
}

function chosenConcurrency(config: Config, state: Pick<RunState, "choices" | "runChoices">): number {
  if (config.explicit.includes("concurrency") && config.concurrency !== undefined) return config.concurrency;
  const chosen = state.runChoices.concurrency;
  if (chosen !== undefined && userChoseConcurrency(state)) return chosen;
  return config.concurrency ?? Number.POSITIVE_INFINITY;
}
