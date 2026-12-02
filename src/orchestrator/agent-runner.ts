import { basename, join } from "node:path";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { adapterPricing, type AgentAdapter, type AgentEventSink, type AgentResult, type AgentStreamEvent } from "../agents/adapter.js";
import { SubagentTracker, type TrackedSubagent } from "../agents/open-subagents.js";
import { DEFAULT_RESULT_GRACE_MS } from "../agents/process.js";
import type { EnvAgentKind, RoleProfile } from "../config/config.js";
import { priceUsage, type Pricing } from "../config/pricing.js";
import type { EnvMap } from "../config/env.js";
import type { EventLog } from "../events/log.js";
import { CUT_OFF_SUMMARY, type AgentRole, type AgentStatus, type ContinuationReason, type ForkKind, type MemorySlice, type TokenUsage } from "../events/types.js";
import { hashText } from "./briefs.js";
import { cutOffMessage, managedChildrenMessage, steerMessage, unfinishedEvidence, unfinishedMessage, unfinishedReason } from "./continuation.js";
import { MAIN_THREAD } from "../steering/mailbox.js";
import type { ManagedChildren, SteerChannel } from "../steering/live.js";
import { contextHandoff } from "./context-handoff.js";
import { LiveUsageEstimate } from "./live-estimate.js";
import { SessionUsageLedger, type SessionTotals } from "./session-usage.js";
import { LiveProgress, PLANNER_PROGRESS_EVERY_MS, PROGRESS_EVERY_MS } from "./live-progress.js";
import { logger } from "../log.js";
import type { AgentMcpLaunch, CoordinationService } from "../coordination/index.js";
import type { CoordinationHooks, InstalledCoordinationHook } from "../git/coordination-hooks.js";
import type { ArtifactStore } from "../artifacts/store.js";
import { ArtifactWatcher } from "../artifacts/watch.js";

export interface RunCoordination {
  service: CoordinationService;
  configRoot: string;
  hooks: CoordinationHooks;
}

/** Resume the agent's session when it ends its turn before its work is done. */
export interface ContinuationPolicy {
  /** Most resumes for this launch; 0 never resumes. */
  max: number;
  /** Read with the final summary for "unfinished" wording when the agent wrote it this turn. */
  handoffPath?: string;
}

/** The OS processes of attempts: who started what, and stopping all of it once an attempt is over. */
export interface AttemptProcesses {
  /** An agent CLI process of the attempt started (one per pass). */
  track(agentId: string, pid: number): void;
  /** The attempt is over: stop everything it left running. Resolves once it is gone; never rejects. */
  end(agentId: string, taskId?: string): Promise<void>;
}

export interface AgentLaunch {
  agentId: string;
  parentId: string;
  role: AgentRole;
  title: string;
  profile: RoleProfile;
  /** Which configured env scopes apply (config/env.ts); unset: by `role`, planners with the planner profile. */
  envScope?: { kind?: EnvAgentKind; profile?: string };
  prompt: string;
  cwd: string;
  readOnly: boolean;
  allowSubagents: boolean;
  /** Subagent nesting deeper than this is recorded as a cap event; the harness cannot be stopped mid-spawn. */
  maxDepth?: number;
  writableDirs: string[];
  cacheDirs?: string[];
  timeoutMs?: number;
  toolTimeoutMs?: number;
  taskId?: string;
  memorySlices?: MemorySlice[];
  worktree?: string;
  branch?: string;
  /** Abort this agent when its own cost passes this amount. */
  maxCostUsd?: number;
  /** Continue this backend session (an interrupted earlier attempt) instead of starting fresh. */
  resumeSessionId?: string;
  /**
   * Start from a copy of this session (adapters with `forksSessions`); `prompt` is then what the
   * fork is told. When the fork fails before it starts a session, the agent starts fresh with
   * `freshPrompt` instead.
   */
  fork?: { sessionId: string; kind: ForkKind; fromAgentId?: string; freshPrompt: string };
  continuation?: ContinuationPolicy;
  /** Messages from the user while it runs (workers and managed agents). */
  steering?: SteerChannel;
  /** Managed agents it spawns; it is not finished while any of them is open. */
  children?: ManagedChildren;
  /** Logged on `agent_spawned`: started by another agent's `spawn` call. */
  managed?: boolean;
  /** How long the process may outlive its final result before it is stopped; see AgentRunRequest. */
  resultGraceMs?: number;
  /** `context.compactAtTokens`: handed to a CLI that compacts natively, or acted on here when `fresh`. */
  context?: { compactAtTokens: number; fresh: boolean };
  /** The branch the worktree started from, for the handoff after a context reset. */
  baseRef?: string;
  /**
   * Runs when the agent ends a turn as done. A message resumes its session with it (the agent
   * fixes something the harness found); none lets the turn end.
   */
  beforeDone?: (signal: AbortSignal) => Promise<{ reason: ContinuationReason; message: string; round: number; max: number } | undefined>;
}

export interface CutOffSubagent {
  agentId: string;
  title: string;
  /** Started by the agent itself rather than by one of its subagents. */
  direct: boolean;
}

export interface AgentOutcome {
  agentId: string;
  result: AgentResult;
  costUsd: number;
  overBudget: boolean;
  /** Subagents still running when the agent's last turn ended; they stopped with its process. */
  cutOff: CutOffSubagent[];
  /** Quoted words saying the work is unfinished, when they still do after every continuation. */
  unfinished?: string;
  continuations: number;
}

export interface PrimeResult {
  ok: boolean;
  sessionId?: string;
  usage: TokenUsage;
  costUsd?: number;
  /** Part of the cost was priced by Octoswarm rather than reported by the backend. */
  estimated: boolean;
  error?: string;
}

const BRIEF_LIMIT = 20_000;
/** Live cost estimates are logged at most this often per agent. */
const ESTIMATE_INTERVAL_MS = 10_000;
const DELIBERATE_STOP_SUMMARY = "Stopped by its parent before it finished";

interface Continuation {
  reason: ContinuationReason;
  message: string;
  sessionId: string;
  evidence?: string;
}

/**
 * Runs one agent through its adapter and records everything it does in the event log.
 * Nested subagents get ids `<agentId>/<native-ref>` so the tree is stable across replays.
 * With a continuation policy, an agent that ends its turn with subagents still running, or
 * says its work is unfinished, is resumed in the same backend session.
 */
export class AgentRunner {
  constructor(
    private readonly log: EventLog,
    private readonly rawDir: string,
    /** The environment an agent gets before its per-agent additions, fixed or per launch. */
    private readonly env: EnvMap | ((launch: AgentLaunch) => EnvMap),
    private readonly pricing: Record<string, Pricing>,
    private readonly getCoordination?: () => RunCoordination | undefined,
    /** Usage earlier agents counted for a backend session, for an attempt that resumes it. */
    private readonly countedForSession: (sessionId: string) => SessionTotals | undefined = () => undefined,
    private readonly getArtifacts?: () => ArtifactStore | undefined,
    /** Per-agent additions to the environment (heavy-command shims put before `path`, the agent's PATH). */
    private readonly envFor: (agentId: string, path?: string) => EnvMap = () => ({}),
    private readonly processes?: AttemptProcesses,
    /** `context.maxToolOutputTokens`, for every agent this runner starts; 0 or unset leaves the CLIs' defaults. */
    private readonly maxToolOutputTokens = 0,
  ) {}

  async run(adapter: AgentAdapter, launch: AgentLaunch, signal: AbortSignal): Promise<AgentOutcome> {
    const { agentId } = launch;
    const briefFile = `${agentId.replace(/[^a-zA-Z0-9_.-]/g, "_")}.brief.md`;
    mkdirSync(this.rawDir, { recursive: true });
    writeFileSync(join(this.rawDir, briefFile), launch.prompt);
    this.log.append({
      type: "agent_spawned",
      agentId,
      parentId: launch.parentId,
      role: launch.role,
      backend: launch.profile.backend,
      model: launch.profile.model,
      title: launch.title,
      taskId: launch.taskId,
      brief: launch.prompt.length > BRIEF_LIMIT ? `${launch.prompt.slice(0, BRIEF_LIMIT)}\n[truncated; the full brief is in ${basename(this.rawDir)}/${briefFile}]` : launch.prompt,
      briefHash: hashText(launch.prompt),
      briefPath: `${basename(this.rawDir)}/${briefFile}`,
      worktree: launch.worktree,
      branch: launch.branch,
      ...(launch.managed ? { managed: true } : {}),
    });
    if (launch.memorySlices) this.log.append({ type: "memory_read", agentId, slices: launch.memorySlices });

    const controller = new AbortController();
    const forwardAbort = (): void => controller.abort();
    signal.addEventListener("abort", forwardAbort, { once: true });
    if (signal.aborted) controller.abort();

    const refs = new Map<string, string>();
    const nativeIds = new Map<string, string>();
    const finishedChildren = new Set<string>();
    /** Aborted to interrupt one pass (or a wait for managed children) without stopping the agent. */
    let passController = new AbortController();
    let interruptRequested = false;
    let lastSessionId: string | undefined;
    const detach = launch.steering?.attach({
      agentId,
      interrupt: () => {
        interruptRequested = true;
        passController.abort();
      },
      subagentNativeId: (childId) => nativeIds.get(childId),
      subagentRunning: (childId) => [...refs.values()].includes(childId) && !finishedChildren.has(childId),
    });
    const subagentTokens = new Map<string, number>();
    const artifacts = this.watchArtifacts(launch);
    let tracker = new SubagentTracker();
    let lastActivity = "";
    const estimate = new LiveUsageEstimate(launch.prompt);
    const ledger = new SessionUsageLedger(this.countedForSession);
    let pendingUsd = 0;
    let estimatedAt = 0;
    let costUsd = 0;
    let overBudget = false;
    const started = Date.now();
    const progress = new LiveProgress(
      (target, report) => this.log.append({
        type: "agent_progress",
        agentId: target,
        phase: report.phase,
        ...(report.tool ? { tool: report.tool } : {}),
        since: new Date(report.since).toISOString(),
        activeAt: new Date(report.activeAt).toISOString(),
        ...(report.outputTokens !== undefined ? { outputTokens: report.outputTokens } : {}),
      }),
      launch.role === "planner" ? PLANNER_PROGRESS_EVERY_MS : PROGRESS_EVERY_MS,
    );
    const resolveAgent = (ref: string | undefined): string => (ref ? (refs.get(ref) ?? agentId) : agentId);
    const pricing = adapterPricing(adapter, this.pricing, launch.profile.model);
    const checkAgentBudget = (): void => {
      if (launch.maxCostUsd === undefined || overBudget || costUsd + pendingUsd <= launch.maxCostUsd) return;
      overBudget = true;
      logger.warn("Agent exceeded its cost budget", { agent: agentId, costUsd: (costUsd + pendingUsd).toFixed(2), limit: launch.maxCostUsd, estimated: pendingUsd > 0 });
      controller.abort();
    };
    const publishEstimate = (): void => {
      if (!pricing || Date.now() - estimatedAt < ESTIMATE_INTERVAL_MS) return;
      const usage = estimate.take();
      if (!usage) return;
      estimatedAt = Date.now();
      pendingUsd = priceUsage(usage, pricing) ?? 0;
      this.log.append({ type: "usage_estimate", agentId, model: launch.profile.model, usage, costUsd: pendingUsd });
      checkAgentBudget();
    };
    const finishChild = (ref: string, status: Exclude<AgentStatus, "running">, summary?: string): string | undefined => {
      const childId = refs.get(ref);
      if (!childId || finishedChildren.has(childId)) return undefined;
      finishedChildren.add(childId);
      this.log.append({ type: "agent_finished", agentId: childId, status, summary });
      launch.steering?.subagentFinished(childId);
      return childId;
    };

    const onEvent = (event: AgentStreamEvent): void => {
      for (const stopped of tracker.observe(event)) finishChild(stopped.ref, "cancelled", stopped.summary ?? DELIBERATE_STOP_SUMMARY);
      switch (event.kind) {
        case "session": {
          logger.debug("Agent session", { agent: agentId, session: event.sessionId, model: event.model });
          const forked = forkSessionId && event.sessionId !== forkSessionId ? launch.fork : undefined;
          if (forked) ledger.seed(event.sessionId, this.countedForSession(forked.sessionId), forked.kind);
          this.log.append({
            type: "agent_session",
            agentId,
            sessionId: event.sessionId,
            resumedFrom: resumeSessionId,
            ...(forked ? { forkedFrom: forked.sessionId, fork: forked.kind, ...(forked.fromAgentId ? { forkedFromAgent: forked.fromAgentId } : {}) } : {}),
          });
          lastSessionId = event.sessionId;
          sessionStarted = true;
          launch.steering?.mailbox.setSession(event.sessionId);
          return;
        }
        case "progress":
          progress.observe(resolveAgent(event.agentRef), event.phase, event.tool, event.outputTokens);
          return;
        case "message":
          if (event.role === "assistant") progress.end(resolveAgent(event.agentRef));
          this.log.append({ type: "message", agentId: resolveAgent(event.agentRef), role: event.role, text: event.text });
          if (event.role === "assistant") estimate.modelOutput(event.text);
          publishEstimate();
          return;
        case "activity": {
          const target = resolveAgent(event.agentRef);
          const key = `${target}:${event.text}`;
          if (key === lastActivity) return;
          lastActivity = key;
          this.log.append({ type: "agent_activity", agentId: target, activity: event.text });
          return;
        }
        case "tool_call":
          progress.end(resolveAgent(event.agentRef));
          this.log.append({
            type: "tool_call",
            agentId: resolveAgent(event.agentRef),
            callId: event.callId,
            name: event.name,
            input: event.input,
            files: event.files.length > 0 ? event.files : undefined,
          });
          estimate.modelOutput(event.input);
          publishEstimate();
          artifacts?.toolCall(resolveAgent(event.agentRef), event.callId, event.name, event.files);
          return;
        case "tool_result":
          this.log.append({ type: "tool_result", agentId: resolveAgent(event.agentRef), callId: event.callId, ok: event.ok, output: event.output });
          artifacts?.toolResult(event.callId, event.ok);
          estimate.toolOutput(event.output);
          return;
        case "subagent_started": {
          const parent = resolveAgent(event.parentRef);
          const childId = `${parent}/${event.ref.slice(-8)}`;
          refs.set(event.ref, childId);
          this.log.append({
            type: "agent_spawned",
            agentId: childId,
            parentId: parent,
            role: "subagent",
            backend: launch.profile.backend,
            model: event.agentType ? `${launch.profile.model} (${event.agentType})` : launch.profile.model,
            title: event.title,
            taskId: launch.taskId,
            nativeId: event.ref,
            brief: event.prompt ? event.prompt.slice(0, 4000) : undefined,
          });
          const depth = childId.split("/").length - agentId.split("/").length;
          if (launch.maxDepth !== undefined && depth > launch.maxDepth) {
            logger.warn("Subagent nesting exceeds max depth", { agent: childId, depth, limit: launch.maxDepth });
            this.log.append({ type: "cap", kind: "depth", used: depth, limit: launch.maxDepth, agentId: childId });
          }
          return;
        }
        case "subagent_identified": {
          const childId = refs.get(event.ref);
          if (childId) nativeIds.set(childId, event.nativeId);
          return;
        }
        case "subagent_progress": {
          const childId = refs.get(event.ref);
          if (!childId) return;
          if (event.activity) this.log.append({ type: "agent_activity", agentId: childId, activity: event.activity });
          this.recordSubagentTokens(childId, event.ref, event.totalTokens, subagentTokens);
          return;
        }
        case "subagent_finished": {
          const childId = refs.get(event.ref);
          if (!childId) return;
          progress.end(childId);
          this.recordSubagentTokens(childId, event.ref, event.totalTokens, subagentTokens);
          // A harness stop is settled later: cut off if the process is ending, deliberate if the agent keeps working.
          if (event.stopped) return;
          finishChild(event.ref, event.ok ? "done" : "failed", event.summary);
          return;
        }
        case "usage": {
          const model = event.model ?? launch.profile.model;
          const price = (tokens: typeof usage): number | undefined => priceUsage(tokens, adapterPricing(adapter, this.pricing, model) ?? pricing);
          const session = lastSessionId ?? resumeSessionId ?? "";
          let usage: TokenUsage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cachedInputTokens: event.cachedInputTokens };
          if (event.cacheWriteInputTokens) usage.cacheWriteInputTokens = event.cacheWriteInputTokens;
          if (event.cacheWrite1hInputTokens) usage.cacheWrite1hInputTokens = event.cacheWrite1hInputTokens;
          let reported = event.costUsd;
          if (event.sessionTotal) {
            const settled = ledger.settle(session, event.sessionTotal);
            usage = settled.usage;
            reported = settled.costUsd;
          }
          const estimated = reported === undefined;
          const cost = reported ?? price(usage);
          if (!event.sessionTotal) ledger.add(session, usage, cost, estimated);
          else if (estimated && cost !== undefined) ledger.addCost(session, cost, true);
          if (cost === undefined && usage.inputTokens + usage.outputTokens > 0) {
            logger.warn("No price for model; cost not counted", { agent: agentId, model, hint: "add it under pricing in the config" });
          }
          if (cost !== undefined) costUsd += cost;
          estimate.reconcile();
          pendingUsd = 0;
          if (event.contextTokens !== undefined) contextTokens = event.contextTokens;
          this.log.append({
            type: "usage",
            agentId,
            model,
            usage,
            costUsd: cost,
            estimated: estimated && cost !== undefined ? true : undefined,
            ...(session ? { sessionId: session } : {}),
            ...(event.contextTokens !== undefined ? { contextTokens: event.contextTokens } : {}),
            ...(event.sessionTotal ? { settled: true } : {}),
          });
          checkAgentBudget();
          return;
        }
      }
    };

    let prompt = launch.prompt;
    /** The brief for a pass that starts a new session without forking. */
    const freshBrief = launch.fork?.freshPrompt ?? launch.prompt;
    let resumeSessionId = launch.fork && adapter.forksSessions ? undefined : launch.resumeSessionId;
    /** Set for the first pass only, when it forks. */
    let forkSessionId = launch.fork && adapter.forksSessions ? launch.fork.sessionId : undefined;
    if (launch.fork && !forkSessionId) prompt = launch.fork.freshPrompt;
    let sessionStarted = false;
    let contextTokens = 0;
    let continuations = 0;
    let unfinishedContinued = false;
    let cutOff: CutOffSubagent[] = [];
    let unfinished: string | undefined;
    let steerResumes = 0;
    let childWaits = 0;
    let result: AgentResult;
    const steering = launch.steering?.hooks ? launch.steering.mailbox.install() : undefined;
    const steerLaunch = steering ? { hookCommand: steering.command, claudeSettings: steering.claudeSettings } : undefined;
    const freshPass = (): AbortSignal => {
      passController = new AbortController();
      if (controller.signal.aborted) passController.abort();
      else controller.signal.addEventListener("abort", () => passController.abort(), { once: true });
      if (interruptRequested) passController.abort();
      return passController.signal;
    };
    /** The session to continue; none when the backend cannot, so the next pass starts again from the brief. */
    const continuable = (): string | undefined => (adapter.resumesSessions ? (result.sessionId ?? lastSessionId ?? resumeSessionId) : undefined);
    /** Resumes the session with the user's messages; false when there is nothing to deliver. */
    const resumeWithSteers = (interrupted: boolean, extra?: string): boolean => {
      const mails = launch.steering ? launch.steering.mailbox.claim() : [];
      if (!interrupted && mails.length === 0) return false;
      const method = interrupted ? "interrupt" : "resume";
      launch.steering?.claimed(mails, method, agentId);
      const texts = mails.map((mail) => (mail.target === MAIN_THREAD ? mail.text : (mail.fallback ?? mail.text)));
      const message = [steerMessage(interrupted, texts), ...(extra ? [extra] : [])].join("\n\n");
      const sessionId = continuable();
      steerResumes++;
      logger.info(interrupted ? "Resuming the agent's session after an interrupt" : "Resuming the agent's session with the user's message", { agent: agentId, messages: mails.length });
      this.log.append({ type: "continuation_requested", agentId, reason: "steer", continuation: steerResumes, max: 0, sessionId: sessionId ?? "", message });
      prompt = sessionId ? message : `${freshBrief}\n\n${message}`;
      resumeSessionId = sessionId;
      return true;
    };
    /** Resumes the session when `beforeDone` finds something to fix; false lets the turn end. */
    const resumeBeforeDone = async (): Promise<boolean> => {
      if (!launch.beforeDone || controller.signal.aborted) return false;
      const next = await launch.beforeDone(controller.signal);
      if (!next || controller.signal.aborted) return false;
      const sessionId = continuable();
      logger.info("Resuming the agent's session to fix its branch before handing it off", { agent: agentId, reason: next.reason, round: next.round, max: next.max });
      this.log.append({ type: "continuation_requested", agentId, reason: next.reason, continuation: next.round, max: next.max, sessionId: sessionId ?? "", message: next.message });
      prompt = sessionId ? next.message : `${freshBrief}\n\n${next.message}`;
      resumeSessionId = sessionId;
      return true;
    };
    try {
      while (true) {
        const passStarted = Date.now();
        if (resumeSessionId && launch.context?.fresh && contextTokens >= launch.context.compactAtTokens) {
          logger.info("Starting a fresh session instead of resuming a large context", { agent: agentId, contextTokens, compactAtTokens: launch.context.compactAtTokens });
          this.log.append({ type: "context_reset", agentId, contextTokens, compactAtTokens: launch.context.compactAtTokens, sessionId: resumeSessionId });
          prompt = [freshBrief, await contextHandoff(launch.cwd, launch.baseRef, contextTokens), prompt].join("\n\n");
          resumeSessionId = undefined;
          contextTokens = 0;
        }
        const forking = forkSessionId;
        result = await this.runProcess(adapter, launch, prompt, resumeSessionId, freshPass(), onEvent, steerLaunch, forking);
        forkSessionId = undefined;
        if (forking && launch.fork && !sessionStarted && !result.ok && !result.aborted && !controller.signal.aborted) {
          logger.warn("Fork failed before it started a session; starting fresh", { agent: agentId, from: forking, error: result.error });
          this.log.append({ type: "agent_activity", agentId, activity: `fork of ${launch.fork.kind} session failed (${(result.error ?? "no session").slice(0, 200)}); starting fresh` });
          prompt = launch.fork.freshPrompt;
          resumeSessionId = undefined;
          continue;
        }
        await artifacts?.settle();
        const interrupted = interruptRequested && !controller.signal.aborted;
        interruptRequested = false;
        if (result.lingered) this.log.append({ type: "agent_lingered", agentId, graceSeconds: (launch.resultGraceMs ?? DEFAULT_RESULT_GRACE_MS) / 1000 });
        const settled = tracker.settle();
        tracker = new SubagentTracker();
        cutOff = this.settleSubagents(settled, refs, result, finishChild);
        for (const [ref, childId] of refs) {
          if (!finishedChildren.has(childId)) finishChild(ref, result.aborted ? "cancelled" : "cut_off", result.aborted ? undefined : CUT_OFF_SUMMARY);
        }
        if (cutOff.length > 0) {
          logger.warn("Agent ended its turn with subagents still running", { agent: agentId, subagents: cutOff.map((item) => item.agentId).join(", ") });
          this.log.append({ type: "subagent_cut_off", agentId, subagentIds: cutOff.map((item) => item.agentId), titles: cutOff.map((item) => item.title) });
        }
        const policy = launch.continuation;
        unfinished = undefined;
        if (interrupted) {
          resumeWithSteers(true);
          continue;
        }
        if (!result.ok || result.aborted || overBudget) break;
        const cutOffNote = cutOff.length > 0 ? this.nextContinuation("cut_off", cutOff, undefined, "-")?.message : undefined;
        if (resumeWithSteers(false, cutOffNote)) continue;
        if (launch.children && launch.children.open().length > 0) {
          const report = await launch.children.settle(freshPass());
          if (controller.signal.aborted) break;
          const sessionId = continuable();
          const message = managedChildrenMessage(report);
          const steered = interruptRequested;
          interruptRequested = false;
          if (steered && resumeWithSteers(true, message)) continue;
          if (resumeWithSteers(false, message)) continue;
          this.log.append({ type: "continuation_requested", agentId, reason: "managed_children", continuation: ++childWaits, max: 0, sessionId: sessionId ?? "", message });
          prompt = sessionId ? message : `${freshBrief}\n\n${message}`;
          resumeSessionId = sessionId;
          continue;
        }
        if (!policy) {
          if (await resumeBeforeDone()) continue;
          break;
        }
        const evidence = unfinishedEvidence([result.finalText, this.freshHandoff(policy.handoffPath, passStarted)].join("\n\n"));
        const words = unfinishedReason(evidence, cutOff.length > 0);
        const reason: ContinuationReason | undefined = cutOff.length > 0 ? "cut_off" : words ? "unfinished" : undefined;
        if (!reason) {
          if (await resumeBeforeDone()) continue;
          break;
        }
        const next = this.nextContinuation(reason, cutOff, words, result.sessionId ?? resumeSessionId);
        const blocked = !next ? "the backend reported no session to resume" : continuations >= policy.max ? `continuation limit (${policy.max}) reached` : reason === "unfinished" && unfinishedContinued ? "already continued once for unfinished work" : undefined;
        if (blocked || !next) {
          unfinished = words;
          const titles = cutOff.map((item) => `"${item.title}"`).join(", ");
          const note = words
            ? `Not accepted as done (${blocked}): the agent still says its work is unfinished: ${words}`
            : `Accepted (${blocked}) although subagent(s) ${titles} were cut off; their work may be missing.`;
          logger.warn("Agent ended its turn early and is not continued", { agent: agentId, reason, note });
          this.log.append({ type: "continuation_ended", agentId, reason, continuations, outcome: words ? "failed" : "accepted", note });
          if (!words && (await resumeBeforeDone())) continue;
          break;
        }
        continuations++;
        if (reason === "unfinished") unfinishedContinued = true;
        logger.info("Resuming the agent's session to finish its work", { agent: agentId, reason, continuation: continuations, max: policy.max });
        this.log.append({ type: "continuation_requested", agentId, reason, continuation: continuations, max: policy.max, sessionId: next.sessionId, message: next.message, evidence: next.evidence });
        prompt = next.message;
        resumeSessionId = next.sessionId;
      }
    } finally {
      progress.stop();
      signal.removeEventListener("abort", forwardAbort);
      detach?.();
      // Only now is the attempt over: tools a pass detached stay up for the passes that resume its session.
      await this.processes?.end(agentId, launch.taskId);
    }

    const status = result.aborted && !overBudget ? "cancelled" : result.ok ? "done" : "failed";
    this.log.append({
      type: "agent_finished",
      agentId,
      status,
      summary: result.ok ? result.finalText.slice(0, 2000) : (result.error ?? "failed"),
      durationMs: Date.now() - started,
    });
    return { agentId, result, costUsd: costUsd + pendingUsd, overBudget, cutOff, unfinished, continuations };
  }

  /**
   * Runs one prompt to start a warm base session (see fork-base.ts): the same harness setup as a
   * worker, so its tool list matches theirs, without agent events. The caller logs its cost.
   */
  async prime(adapter: AgentAdapter, launch: AgentLaunch, signal: AbortSignal): Promise<PrimeResult> {
    const ledger = new SessionUsageLedger(this.countedForSession);
    const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0 };
    let sessionId: string | undefined;
    let costUsd: number | undefined;
    let estimated = false;
    const onEvent = (event: AgentStreamEvent): void => {
      if (event.kind === "session") sessionId = event.sessionId;
      if (event.kind !== "usage") return;
      let delta: TokenUsage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cachedInputTokens: event.cachedInputTokens, cacheWriteInputTokens: event.cacheWriteInputTokens ?? 0 };
      let reported = event.costUsd;
      if (event.sessionTotal) ({ usage: delta, costUsd: reported } = ledger.settle(sessionId ?? "", event.sessionTotal));
      const price = reported ?? priceUsage(delta, adapterPricing(adapter, this.pricing, event.model ?? launch.profile.model));
      if (!event.sessionTotal) ledger.add(sessionId ?? "", delta, price, reported === undefined);
      else if (reported === undefined && price !== undefined) ledger.addCost(sessionId ?? "", price, true);
      usage.inputTokens += delta.inputTokens;
      usage.outputTokens += delta.outputTokens;
      usage.cachedInputTokens += delta.cachedInputTokens;
      usage.cacheWriteInputTokens = (usage.cacheWriteInputTokens ?? 0) + (delta.cacheWriteInputTokens ?? 0);
      if (price !== undefined) costUsd = (costUsd ?? 0) + price;
      if (reported === undefined && price !== undefined) estimated = true;
    };
    let result: AgentResult;
    try {
      result = await this.runProcess(adapter, launch, launch.prompt, undefined, signal, onEvent);
    } finally {
      await this.processes?.end(launch.agentId);
    }
    return { ok: result.ok && !result.aborted, sessionId: result.sessionId ?? sessionId, usage, costUsd, estimated, error: result.error };
  }

  /** Automatic artifact detection in the agent's worktree, when artifacts are on. */
  private watchArtifacts(launch: AgentLaunch): ArtifactWatcher | undefined {
    const store = this.getArtifacts?.();
    if (!store || !launch.worktree || launch.readOnly) return undefined;
    try {
      return new ArtifactWatcher(store, { agentId: launch.agentId, taskId: launch.taskId, root: launch.worktree, watch: store.config.watch, ignore: store.config.ignore });
    } catch (error) {
      logger.warn("Could not watch the worktree for artifacts", { agent: launch.agentId, error: error instanceof Error ? error.message : String(error) });
      return undefined;
    }
  }

  /**
   * Subagents open or stopped when the process ended were cut off by it, unless the orchestrator
   * stopped the agent. Returns the cut-off ones, the agent's direct subagents first.
   */
  private settleSubagents(
    settled: TrackedSubagent[],
    refs: Map<string, string>,
    result: AgentResult,
    finishChild: (ref: string, status: Exclude<AgentStatus, "running">, summary?: string) => string | undefined,
  ): CutOffSubagent[] {
    const cutOff: CutOffSubagent[] = [];
    for (const item of settled) {
      if (result.aborted) {
        finishChild(item.ref, "cancelled", item.summary);
        continue;
      }
      const childId = finishChild(item.ref, "cut_off", CUT_OFF_SUMMARY) ?? refs.get(item.ref);
      if (childId) cutOff.push({ agentId: childId, title: item.title, direct: item.parentRef === undefined });
    }
    return [...cutOff.filter((item) => item.direct), ...cutOff.filter((item) => !item.direct)];
  }

  private nextContinuation(reason: ContinuationReason, cutOff: CutOffSubagent[], words: string | undefined, sessionId: string | undefined): Continuation | undefined {
    if (!sessionId) return undefined;
    if (reason === "unfinished" && words) return { reason, sessionId, message: unfinishedMessage(words), evidence: words };
    const direct = cutOff.filter((item) => item.direct);
    const titles = [...new Set((direct.length > 0 ? direct : cutOff).map((item) => item.title))];
    return { reason, sessionId, message: cutOffMessage(titles), evidence: words };
  }

  /** The handoff file, when the agent wrote it during this turn; an older one says nothing about this turn. */
  private freshHandoff(path: string | undefined, since: number): string {
    if (!path || !existsSync(path)) return "";
    try {
      if (statSync(path).mtimeMs < since - 1000) return "";
      return readFileSync(path, "utf8").slice(0, 20_000);
    } catch {
      return "";
    }
  }

  /** One OS process of the agent, with its coordination identity registered for exactly that process. */
  private async runProcess(
    adapter: AgentAdapter,
    launch: AgentLaunch,
    prompt: string,
    resumeSessionId: string | undefined,
    signal: AbortSignal,
    onEvent: AgentEventSink,
    steering?: { hookCommand: string; claudeSettings: string },
    forkSessionId?: string,
  ): Promise<AgentResult> {
    const { agentId } = launch;
    const env = typeof this.env === "function" ? this.env(launch) : this.env;
    const coordination = this.getCoordination?.();
    let registration: (AgentMcpLaunch & { configDir: string }) | undefined;
    let hook: InstalledCoordinationHook | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      clearInterval(heartbeat);
      if (registration) coordination?.service.unregisterAgent(agentId);
    };
    try {
      if (coordination) {
        const identity = coordination.service.registerAgent(agentId);
        registration = { ...identity, configDir: join(coordination.configRoot, identity.sessionId) };
        mkdirSync(registration.configDir, { recursive: true, mode: 0o700 });
        hook = await coordination.hooks.install(launch.cwd, identity, launch.taskId, launch.profile.backend === "cursor" ? [".cursor/mcp.json", ".cursor/cli.json"] : []);
        // The watchdog's silence clock starts at spawn; harness setup is not the agent going quiet.
        this.log.append({ type: "agent_activity", agentId, activity: "starting" });
      }
      return await adapter.run(
        {
          agentId,
          prompt,
          cwd: launch.cwd,
          model: launch.profile.model,
          effort: launch.profile.effort,
          extraArgs: launch.profile.extraArgs ?? [],
          readOnly: launch.readOnly,
          allowSubagents: launch.allowSubagents,
          writableDirs: launch.writableDirs,
          ...(launch.cacheDirs && launch.cacheDirs.length > 0 ? { cacheDirs: launch.cacheDirs } : {}),
          env: { ...env, ...this.envFor(agentId, env.PATH) },
          ...(this.log.secrets.length > 0 ? { secrets: this.log.secrets } : {}),
          timeoutMs: launch.timeoutMs,
          ...(launch.toolTimeoutMs !== undefined ? { toolTimeoutMs: launch.toolTimeoutMs } : {}),
          ...(launch.context && !launch.context.fresh ? { compactAtTokens: launch.context.compactAtTokens } : {}),
          ...(this.maxToolOutputTokens > 0 ? { maxToolOutputTokens: this.maxToolOutputTokens } : {}),
          rawLogPath: join(this.rawDir, `${agentId.replace(/[^a-zA-Z0-9_.-]/g, "_")}.jsonl`),
          signal,
          coordination: registration,
          processLifecycle: registration ? {
            onSpawn: () => {
              if (released || heartbeat) return;
              // Minimum lease TTL is one second. Only a live OS child starts this clock.
              heartbeat = setInterval(() => {
                if (!coordination?.service.coordinator.authenticate(registration?.token)) { release(); return; }
                coordination.service.heartbeat(agentId);
              }, 200);
              heartbeat.unref();
            },
            onExit: release,
          } : undefined,
          resumeSessionId,
          ...(forkSessionId ? { forkSessionId } : {}),
          steering,
          resultGraceMs: launch.resultGraceMs,
          onProcess: (pid, command) => {
            this.processes?.track(agentId, pid);
            this.log.append({ type: "agent_process", agentId, pid, command });
          },
        },
        onEvent,
      );
    } finally {
      release();
      // A failed Cursor restore leaves original project settings here for recovery.
      if (registration && existsSync(join(registration.configDir, "cursor-project-recovery.json"))) {
        hook?.retainForRecovery();
      } else {
        await hook?.cleanup();
        if (registration) rmSync(registration.configDir, { recursive: true, force: true });
      }
    }
  }

  /** Subagent tokens are already in the parent's session totals, so they are logged as rolled up. */
  private recordSubagentTokens(childId: string, ref: string, total: number | undefined, seen: Map<string, number>): void {
    if (total === undefined) return;
    const previous = seen.get(ref) ?? 0;
    if (total <= previous) return;
    seen.set(ref, total);
    this.log.append({
      type: "usage",
      agentId: childId,
      model: "",
      usage: { inputTokens: total - previous, outputTokens: 0, cachedInputTokens: 0 },
      rolledUp: true,
    });
  }
}
