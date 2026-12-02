/**
 * The orchestrator's side of resource requests (see `requests/requests.ts`): filing through
 * `request_resource`, the human's fulfils and declines from the run's inbox, and the `satisfiedWhen`
 * checks every `requests.checkMinutes`. Settling a request requeues the blocked tasks it unblocks and
 * tells the planner; a decline tells it to go on with the workaround.
 */
import { isAbsolute, resolve } from "node:path";
import type { HumanNotifyConfig, RequestsConfig } from "../config/config.js";
import type { EventSink } from "../coordination/coordinator.js";
import type { RequestsApi, RequestResult } from "../coordination/requests-api.js";
import type { ResourceRequestOutcome, ResourceRequestResolvedEvent, SatisfiedCheck, TaskStatus } from "../events/types.js";
import { recordHumanMessage } from "../human/inbox.js";
import { logger } from "../log.js";
import { readRequestActions, removeRequestAction } from "../requests/inbox.js";
import { fileCheck, firstPassing, resolveDropPath } from "../requests/checks.js";
import {
  RequestError,
  describeCheck,
  expandVars,
  matchingRequest,
  nextRequestId,
  requestCommands,
  requestKey,
  requestNotice,
  validateRequest,
  type RequestInput,
  type ResourceRequest,
} from "../requests/requests.js";
import type { RunState } from "../state/run-state.js";
import { minutes } from "./health.js";

export interface ResourceRequestsOptions {
  state: RunState;
  log: EventSink;
  runDir: string;
  /** The repository root: a relative `requests.secretsDir` is under it, and commands name it. */
  repo: string;
  config: RequestsConfig;
  notify: HumanNotifyConfig;
  /** The run's configured environment (gate scope): `$VARS` in paths, `envVar` and `command` checks. */
  env: () => Readonly<Record<string, string | undefined>>;
  /** Where `command` checks run (the integration worktree). */
  cwd: () => string;
  setTaskStatus: (taskId: string, status: TaskStatus, extra: { reason?: string; attempt?: number }) => void;
  /** Hands text to the next planning pass. */
  trigger: (text: string) => void;
  now?: () => number;
}

const IMPORTANCE = { low: "normal", normal: "normal", high: "high", blocking: "urgent" } as const;

export class ResourceRequests {
  readonly secretsDir: string;
  private readonly checkedAt = new Map<string, number>();
  private checking?: Promise<void>;

  constructor(private readonly options: ResourceRequestsOptions) {
    this.secretsDir = secretsDirOf(options.repo, options.config);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  api(): RequestsApi {
    return { file: (callerId, input) => this.file(callerId, input), withdraw: (callerId, id, reason) => this.withdraw(callerId, id, reason) };
  }

  file(callerId: string, input: RequestInput): RequestResult {
    const { state, log, config } = this.options;
    const draft = validateRequest(input);
    const env = this.options.env();
    const dropPath = draft.dropPath ? resolveDropPath(expandVars(draft.dropPath, env), this.secretsDir) : undefined;
    let satisfiedWhen: SatisfiedCheck[] = draft.satisfiedWhen.map((check) => {
      if (!("fileExists" in check)) return check;
      const path = expandVars(check.fileExists, env);
      if (!isAbsolute(path)) throw new RequestError(`satisfiedWhen fileExists must be an absolute path (or start with a $VAR): ${check.fileExists}`);
      return { fileExists: resolve(path) };
    });
    if (satisfiedWhen.length === 0 && dropPath) satisfiedWhen = [{ fileExists: dropPath }];
    const callerTask = state.agents[callerId]?.taskId;
    const unblocks = draft.unblocks.length > 0 ? draft.unblocks : callerTask ? [callerTask] : [];
    const unknown = unblocks.filter((id) => !state.tasks[id]);
    if (unknown.length > 0) throw new RequestError(`unblocks names no task in this run: ${unknown.join(", ")}`);
    const key = requestKey({ ...draft, ...(dropPath ? { dropPath } : {}) });
    const match = matchingRequest(state.resourceRequests, { ...draft, ...(dropPath ? { dropPath } : {}), key });
    if (match?.status === "declined") {
      return { requestId: match.id, status: "declined", message: `The human declined ${match.id}${match.note ? `: ${match.note}` : ""}. Go on with the workaround and do not file it again.` };
    }
    if (!match) {
      for (const check of satisfiedWhen) {
        const result = "fileExists" in check ? fileCheck(check.fileExists) : "envVar" in check ? { passed: Boolean(env[check.envVar]), detail: `$${check.envVar} is set` } : undefined;
        if (result?.passed) return { status: "already_satisfied", message: `Already met (${result.detail}); use it. Never print or commit secret contents.` };
      }
    }
    const id = match?.id ?? nextRequestId(state.resourceRequests);
    const commands = requestCommands(id, { cli: config.cli, ...(config.ssh ? { ssh: config.ssh } : {}), repo: this.options.repo, ...(dropPath ? { dropPath } : {}) });
    const merged = match ? [...new Set([...match.unblocks, ...unblocks])] : unblocks;
    log.append({
      type: "resource_request_filed",
      requestId: id,
      agentId: callerId,
      ...(callerTask ? { taskId: callerTask } : {}),
      key,
      requestType: draft.type,
      title: draft.title,
      why: draft.why,
      provide: draft.provide,
      ...(dropPath ? { dropPath } : {}),
      ...(draft.action ? { action: draft.action } : {}),
      workaround: draft.workaround,
      triedAlready: draft.triedAlready,
      urgency: draft.urgency,
      unblocks: merged,
      satisfiedWhen,
      commands,
      ...(match ? { refiled: true as const } : {}),
    });
    this.checkedAt.delete(id);
    if (match) {
      logger.info("An agent refiled a resource request", { id, agent: callerId });
      return { requestId: id, status: "updated", commands, message: `${id} was already open; it now has your details. Keep working on the workaround.` };
    }
    logger.info("An agent filed a resource request", { id, agent: callerId, type: draft.type, urgency: draft.urgency });
    const request = state.resourceRequests.find((item) => item.id === id)!;
    recordHumanMessage({ state, log, config: this.options.notify }, callerId, { kind: "request", ...requestNotice(request), importance: IMPORTANCE[draft.urgency], links: [], requestId: id });
    return { requestId: id, status: "filed", commands, message: `Filed ${id}; the human was notified. Keep working on the workaround; the planner hears when it is met.` };
  }

  withdraw(callerId: string, id: string, reason: string): RequestResult {
    const { state } = this.options;
    const request = state.resourceRequests.find((item) => item.id === id);
    if (!request) throw new RequestError(`No request ${id}`);
    if (request.status !== "open") throw new RequestError(`${id} is already ${request.status}`);
    if (!request.filers.includes(callerId) && state.agents[callerId]?.role !== "planner") throw new RequestError(`${id} was filed by ${request.filers.join(", ")}; only they or the planner can withdraw it`);
    this.resolve(request, "withdrawn", "agent", { note: reason.trim().slice(0, 2_000) });
    return { requestId: id, status: "withdrawn", message: `Withdrew ${id}.` };
  }

  /** Records the human's actions waiting in the inbox, then runs the checks that are due. Never throws. */
  async tick(): Promise<void> {
    try {
      this.takeActions();
    } catch (error) {
      logger.warn("Could not record request actions; trying again next tick", { error: error instanceof Error ? error.message : String(error) });
    }
    if (!this.checking) {
      this.checking = this.runChecks().finally(() => {
        this.checking = undefined;
      });
    }
    await this.checking;
  }

  private takeActions(): void {
    const { state, runDir } = this.options;
    for (const action of readRequestActions(runDir)) {
      const request = state.resourceRequests.find((item) => item.id === action.requestId);
      if (request?.status === "open") {
        this.resolve(request, action.action === "fulfill" ? "fulfilled" : "declined", action.source, { ...(action.installed ? { detail: action.installed } : {}), ...(action.note ? { note: action.note } : {}) });
      } else if (request && action.action === "fulfill" && action.installed) {
        logger.info("The human replaced a settled request's file", { id: request.id });
        this.options.trigger(`The human installed new contents for resource request ${request.id} ("${request.title}"): ${action.installed}. Work that reads it picks up the new file; never print or commit its contents.`);
      }
      removeRequestAction(runDir, action);
    }
  }

  private async runChecks(): Promise<void> {
    const { state, config } = this.options;
    const due = state.resourceRequests.filter((request) => request.status === "open" && request.satisfiedWhen.length > 0 && this.now() - (this.checkedAt.get(request.id) ?? -Infinity) >= config.checkMinutes * 60_000);
    for (const request of due) {
      this.checkedAt.set(request.id, this.now());
      try {
        const passed = await firstPassing(request.satisfiedWhen, { env: this.options.env(), cwd: this.options.cwd(), commandChecks: config.commandChecks });
        if (passed && request.status === "open") this.resolve(request, "satisfied", "check", { detail: passed.detail });
      } catch (error) {
        logger.warn("A resource request check failed", { id: request.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  private resolve(request: ResourceRequest, outcome: ResourceRequestOutcome, via: ResourceRequestResolvedEvent["via"], extra: { detail?: string; note?: string }): void {
    const { state, log } = this.options;
    const requeued: string[] = [];
    if (outcome === "satisfied" || outcome === "fulfilled") {
      for (const taskId of request.unblocks) {
        if (state.tasks[taskId]?.status !== "blocked") continue;
        this.options.setTaskStatus(taskId, "queued", { attempt: 0, reason: `resource request ${request.id} ${outcome}` });
        requeued.push(taskId);
      }
    }
    log.append({ type: "resource_request_resolved", requestId: request.id, outcome, via, ...extra, ...(requeued.length > 0 ? { requeued } : {}) });
    logger.info("Resource request settled", { id: request.id, outcome, via, requeued: requeued.join(", ") || undefined });
    const unblocks = request.unblocks.length > 0 ? request.unblocks.join(", ") : "no task listed";
    const note = extra.note ? ` The human's note: ${extra.note}` : "";
    if (outcome === "satisfied" || outcome === "fulfilled") {
      this.options.trigger(
        `Resource request ${request.id} ("${request.title}") is ${outcome}${extra.detail ? ` (${extra.detail})` : ""}.${note}` +
          `${request.dropPath ? ` The file is at ${request.dropPath}; code reads it there, and nobody prints, logs or commits its contents.` : ""}` +
          `${requeued.length > 0 ? ` Requeued blocked task(s): ${requeued.join(", ")}.` : ""} It unblocks: ${unblocks}. Plan the work that uses it now (requeue, add or reprioritize tasks); until now the run used the workaround: ${request.workaround}`,
      );
    } else if (outcome === "declined") {
      this.options.trigger(`The human declined resource request ${request.id} ("${request.title}").${note} Go on with the workaround (${request.workaround}), re-plan the tasks that waited on it (${unblocks}), and do not file it again.`);
    }
  }
}

/** The absolute secrets directory: `requests.secretsDir`, relative to the repository root. */
export function secretsDirOf(repo: string, config: RequestsConfig): string {
  return resolve(repo, config.secretsDir);
}

/** Open, declined and met requests for every planning pass. */
export function requestsNote(state: RunState, now: number): string {
  const requests = state.resourceRequests ?? [];
  if (requests.length === 0) return "";
  const lines: string[] = [];
  for (const request of requests.filter((item) => item.status === "open")) {
    lines.push(
      `- ${request.id} OPEN (${request.urgency}, ${request.type}, waiting ${minutes(now - Date.parse(request.ts))}): ${request.title}. Unblocks ${request.unblocks.join(", ") || "-"}. Done when: ${request.satisfiedWhen.map(describeCheck).join("; or ") || "the human fulfils it"}. Workaround: ${request.workaround}`,
    );
  }
  for (const request of requests.filter((item) => item.status !== "open").slice(-10)) {
    if (request.status === "declined") lines.push(`- ${request.id} declined by the human${request.note ? ` (${request.note})` : ""}: ${request.title}. Use the workaround; do not file it again.`);
    else if (request.status === "withdrawn") lines.push(`- ${request.id} withdrawn: ${request.title}.`);
    else lines.push(`- ${request.id} ${request.status}${request.detail ? ` (${request.detail})` : ""}: ${request.title}.${request.dropPath ? ` At ${request.dropPath}.` : ""}`);
  }
  return lines.join("\n");
}
