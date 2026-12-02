/**
 * Managed agents: workers that a running worker starts with the `spawn` tool. Each is a task of
 * its own (worktree, brief, gates, retries, crash resume), branched from its caller's branch and
 * merged back into it. The caller may not finish while one of its managed agents is open.
 */
import { BACKENDS } from "../agents/registry.js";
import { CoordinationError } from "../coordination/coordinator.js";
import type { ManagedAgentsApi, SpawnRequest } from "../coordination/managed-api.js";
import { ORCHESTRATOR_ID, type RunEvent, type TaskSpec, type TaskStatus } from "../events/types.js";
import { logger } from "../log.js";
import type { TaskNode as TaskState } from "../state/run-state.js";
import { previousWorker } from "./recovery.js";
import { baseAgentBackend } from "./fork-base.js";
import type { ManagedChildren } from "../steering/live.js";
import type { RunContext } from "./context.js";
import type { Headroom } from "../resources/service.js";

/** A task in one of these needs nothing more from its managed agent. */
const SETTLED: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled", "blocked"]);
/** Harnesses that keep an MCP call open for minutes; others get short polls. */
const LONG_CALL_BACKENDS = new Set(["claude-code", "codex", "gemini-cli"]);
const FORKS = "starts from a copy of your conversation";

export const MAX_WAIT_SECONDS = 240;
const SHORT_WAIT_SECONDS = 50;
const WAKE_EVENTS = new Set<RunEvent["type"]>(["task_status", "merge_succeeded", "merge_conflict", "merge_skipped", "agent_finished", "run_finished"]);

export interface ManagedHost {
  /** Starts the task now, outside the concurrency limit. */
  start(taskId: string): void;
  /** Why no new agent may start, if one may not. */
  refusal(): string | undefined;
  /** The machine's room now, for spawn, wait and status results (when the run watches resources). */
  headroom?(): Headroom | undefined;
  /** A caller's turn ended and it now only waits for its managed agents. */
  settling?(taskId: string): void;
}

export interface ManagedStatus {
  id: string;
  title: string;
  status: TaskStatus;
  runner: string;
  branch: string;
  attempt: number;
  agentId?: string;
  reason?: string;
  result?: string;
  merge?: { status: "merged" | "skipped" | "conflict" | "pending"; into: string; sha?: string; files?: string[] };
}

export interface SpawnResult extends ManagedStatus {
  /** Set when it waits for memory instead of starting now. */
  queued?: string;
  /** Whether it starts from a copy of the caller's conversation, and why not when it was asked to. */
  fork?: string;
  headroom?: Headroom;
}

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "agent";
}

export class ManagedAgents implements ManagedAgentsApi {
  private readonly waiters = new Set<() => void>();
  /** Callers whose turn ended and who only wait for their managed agents (no process of their own). */
  private readonly settling = new Set<string>();

  constructor(
    private readonly context: RunContext,
    private readonly host: ManagedHost,
  ) {
    context.log.subscribe((event) => {
      if (WAKE_EVENTS.has(event.type)) this.wake();
    });
  }

  static isManaged(task: TaskState | undefined): boolean {
    return task?.spec.parent !== undefined;
  }

  maxWaitSeconds(callerId: string): number {
    const backend = this.context.state.agents[callerId]?.backend ?? baseAgentBackend(callerId) ?? "";
    return LONG_CALL_BACKENDS.has(backend) ? MAX_WAIT_SECONDS : SHORT_WAIT_SECONDS;
  }

  spawn(callerId: string, request: SpawnRequest): SpawnResult {
    const { state, config, log } = this.context;
    const caller = this.callerTask(callerId);
    const refusal = this.host.refusal();
    if (refusal) throw new CoordinationError(`cannot spawn now: ${refusal}`, "denied");
    const depth = this.depth(caller) + 1;
    const maxDepth = config.limits.maxDepth;
    if (maxDepth !== undefined && depth > maxDepth) throw new CoordinationError(`managed agents may nest at most ${maxDepth} deep (limits.maxDepth)`, "denied");
    const profile = this.context.taskProfile(caller.spec);
    const runner = request.runner ? this.parseRunner(request.runner) : { backend: profile.backend, model: profile.model };
    let id = `${caller.spec.id}--${slug(request.title)}`;
    for (let n = 2; state.tasks[id]; n++) id = `${caller.spec.id}--${slug(request.title)}-${n}`;
    const spec: TaskSpec = {
      id,
      title: request.title.trim(),
      objective: request.objective.trim(),
      ownedPaths: request.ownedPaths,
      dependsOn: [],
      definitionOfDone: request.definitionOfDone,
      budget: {},
      profile: caller.spec.profile,
      notes: request.notes?.trim() || undefined,
      profileReason: request.runner ? `chosen by ${callerId}` : `same as ${callerId}`,
      backend: runner.backend,
      model: runner.model,
      subagents: caller.spec.subagents,
      revision: state.planRevision,
      parent: { taskId: caller.spec.id, agentId: callerId },
    };
    const forkNote = this.forkNote(callerId, runner, request.fork ?? config.spawn.forkDefault);
    if (forkNote === FORKS) spec.fork = true;
    log.append({ type: "task_created", task: spec });
    logger.info("Managed agent requested", { caller: callerId, task: id, runner: `${runner.backend}/${runner.model}` });
    this.host.start(id);
    const status: SpawnResult = { ...this.statusOf(id), ...(forkNote ? { fork: forkNote } : {}) };
    const headroom = this.host.headroom?.();
    if (!headroom) return status;
    const queued = status.status === "queued" && headroom.admission === "paused" ? "Queued: the machine is near its memory limit, so it starts by itself when usage drops. Keep working on your own part meanwhile." : undefined;
    return { ...status, ...(queued ? { queued } : {}), headroom };
  }

  /** FORKS when the child can start from a copy of the caller's session, else why not; undefined when not asked. */
  private forkNote(callerId: string, runner: { backend: string; model: string }, wanted: boolean): string | undefined {
    if (!wanted) return undefined;
    const caller = this.context.state.agents[callerId];
    if (!this.context.config.fork.enabled) return "starts fresh: forking is off in this run (fork.enabled)";
    if (!caller?.sessionId) return "starts fresh: your session id is not known yet";
    if (caller.backend !== runner.backend || caller.model !== runner.model) return `starts fresh: a fork needs your backend and model (${caller.backend}:${caller.model})`;
    if (!this.context.registry.get(runner.backend).forksSessions) return `starts fresh: ${runner.backend} cannot fork a session`;
    return FORKS;
  }

  async wait(callerId: string, ids: string[] | undefined, timeoutSeconds: number, signal: AbortSignal): Promise<{ settled: boolean; agents: ManagedStatus[]; headroom?: Headroom }> {
    const caller = this.callerTask(callerId, { running: false });
    const watched = ids && ids.length > 0 ? this.ownChildren(caller, ids) : this.open(caller.spec.id);
    const deadline = Date.now() + Math.max(1, timeoutSeconds) * 1000;
    while (!signal.aborted && Date.now() < deadline && watched.some((id) => !this.settled(id))) {
      await this.nextChange(Math.min(deadline - Date.now(), 5_000), signal);
    }
    const headroom = this.host.headroom?.();
    return { settled: watched.every((id) => this.settled(id)), agents: watched.map((id) => this.statusOf(id)), ...(headroom ? { headroom } : {}) };
  }

  status(callerId: string, ids: string[] | undefined): { agents: ManagedStatus[]; headroom?: Headroom } {
    const caller = this.callerTask(callerId, { running: false });
    const list = ids && ids.length > 0 ? this.ownChildren(caller, ids) : this.children(caller.spec.id);
    const headroom = this.host.headroom?.();
    return { agents: list.map((id) => this.statusOf(id)), ...(headroom ? { headroom } : {}) };
  }

  /** Running tasks whose agent ended its turn and only waits for managed agents. */
  waitingCallers(): number {
    return this.settling.size;
  }

  isSettling(taskId: string): boolean {
    return this.settling.has(taskId);
  }

  /** For the caller's runner: its open children, and a wait that ends when they all settled. */
  childrenOf(taskId: string): ManagedChildren {
    return {
      open: () => this.open(taskId),
      settle: async (signal) => {
        const watched = this.open(taskId);
        logger.info("Agent ended its turn with managed agents still open; waiting for them", { task: taskId, open: watched.join(",") });
        this.context.activity(`${taskId}: waiting for managed agents ${watched.join(", ")}`);
        this.settling.add(taskId);
        this.host.settling?.(taskId);
        try {
          while (!signal.aborted && watched.some((id) => !this.settled(id))) await this.nextChange(5_000, signal);
        } finally {
          this.settling.delete(taskId);
        }
        return watched.map((id) => this.describe(this.statusOf(id))).join("\n");
      },
    };
  }

  /** A managed task reached a final state: tell its caller (the current attempt of the caller's task). */
  report(taskId: string, detail?: string): void {
    const task = this.context.state.tasks[taskId];
    if (!task?.spec.parent || !SETTLED.has(task.status)) return;
    const to = previousWorker(this.context.state, task.spec.parent.taskId)?.id ?? task.spec.parent.agentId;
    const coordinator = this.context.coordination?.service.coordinator;
    const body = [this.describe(this.statusOf(taskId)), detail].filter(Boolean).join("\n\n").slice(0, 7_500);
    try {
      coordinator?.send(ORCHESTRATOR_ID, to, `Managed agent ${taskId} ${task.status}`, body);
    } catch (error) {
      logger.warn("Could not send a managed agent's result to its caller", { task: taskId, caller: to, error: error instanceof Error ? error.message : String(error) });
    }
    this.wake();
  }

  /** For a new attempt of a caller's task: the managed agents its earlier attempts spawned. */
  summary(taskId: string): string | undefined {
    const children = this.children(taskId);
    if (children.length === 0) return undefined;
    return children.map((id) => this.describe(this.statusOf(id))).join("\n");
  }

  /** Direct children of a task that still need something: not settled. */
  open(taskId: string): string[] {
    return this.children(taskId).filter((id) => !this.settled(id));
  }

  children(taskId: string): string[] {
    const { state } = this.context;
    return state.taskOrder.filter((id) => state.tasks[id]?.spec.parent?.taskId === taskId);
  }

  statusOf(id: string): ManagedStatus {
    const { state } = this.context;
    const task = state.tasks[id];
    if (!task) throw new CoordinationError(`no managed agent ${id}`, "not_found");
    const agent = previousWorker(state, id);
    const agentId = agent?.id;
    const into = task.spec.parent ? this.context.taskBranch(task.spec.parent.taskId) : this.context.integrationBranch;
    const merge = [...state.merges].reverse().find((item) => item.taskId === id);
    const handoff = agent?.handoff;
    const result = handoff?.content.match(/## Summary\s*\n([\s\S]*?)(\n## |$)/)?.[1]?.trim() ?? (agent?.status !== "running" ? agent?.summary : undefined);
    return {
      id,
      title: task.spec.title,
      status: task.status,
      runner: `${task.spec.backend}:${task.spec.model}`,
      branch: this.context.taskBranch(id),
      attempt: task.attempt,
      agentId,
      reason: task.reason,
      result: result?.slice(0, 2_000),
      merge: merge
        ? { status: merge.status === "merged" ? "merged" : merge.status === "conflict" ? "conflict" : merge.status === "skipped" ? "skipped" : "pending", into, sha: merge.sha, files: merge.status === "conflict" ? merge.detail?.split(", ") : undefined }
        : task.status === "done" ? { status: "skipped", into } : undefined,
    };
  }

  private describe(status: ManagedStatus): string {
    const merge = status.merge
      ? status.merge.status === "merged" ? `, merged into ${status.merge.into}${status.merge.sha ? ` at ${status.merge.sha.slice(0, 8)}` : ""}`
        : status.merge.status === "conflict" ? `; merging into ${status.merge.into} conflicted in ${(status.merge.files ?? []).join(", ")}: merge branch ${status.branch} yourself`
          : ""
      : "";
    const reason = status.reason && status.status !== "done" ? ` (${status.reason})` : "";
    const result = status.result ? `\n  Result: ${status.result.replace(/\n/g, "\n  ")}` : "";
    return `- ${status.id} "${status.title}": ${status.status}${reason}${merge}${result}`;
  }

  private settled(id: string): boolean {
    const task = this.context.state.tasks[id];
    return !task || SETTLED.has(task.status);
  }

  private callerTask(callerId: string, options: { running?: boolean } = {}): TaskState {
    const { state } = this.context;
    const caller = state.agents[callerId];
    if (!caller || caller.role !== "worker" || !caller.taskId) throw new CoordinationError("only workers and managed agents can use spawn, wait and status", "denied");
    if (options.running !== false && caller.status !== "running") throw new CoordinationError(`${callerId} is not running`, "denied");
    const task = state.tasks[caller.taskId];
    if (!task) throw new CoordinationError(`no task for ${callerId}`, "not_found");
    return task;
  }

  private ownChildren(caller: TaskState, ids: string[]): string[] {
    const own = new Set(this.children(caller.spec.id));
    const foreign = ids.filter((id) => !own.has(id));
    if (foreign.length > 0) throw new CoordinationError(`not managed agents you spawned: ${foreign.join(", ")}`, "not_found");
    return [...new Set(ids)];
  }

  private depth(task: TaskState): number {
    let depth = 0;
    let parent = task.spec.parent;
    while (parent) {
      depth++;
      parent = this.context.state.tasks[parent.taskId]?.spec.parent;
    }
    return depth;
  }

  private parseRunner(text: string): { backend: string; model: string } {
    const match = text.trim().match(/^([^:/\s]+)[:/](.+)$/);
    if (!match) throw new CoordinationError(`backendModel must look like backend:model, got "${text}"`, "invalid");
    const runner = { backend: match[1]!, model: match[2]!.trim() };
    const allowed = this.context.allowedRunners();
    if (allowed) {
      if (!allowed.some((item) => item.backend === runner.backend && item.model === runner.model)) {
        throw new CoordinationError(`${runner.backend}:${runner.model} is not available in this run; available: ${allowed.map((item) => `${item.backend}:${item.model}`).join(", ")}`, "invalid");
      }
      return runner;
    }
    if (!BACKENDS.includes(runner.backend)) throw new CoordinationError(`unknown backend "${runner.backend}" (known: ${BACKENDS.join(", ")})`, "invalid");
    return runner;
  }

  private wake(): void {
    for (const waiter of [...this.waiters]) waiter();
  }

  private nextChange(ms: number, signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, Math.max(0, ms));
      this.waiters.add(done);
      signal.addEventListener("abort", done, { once: true });
    });
  }
}
