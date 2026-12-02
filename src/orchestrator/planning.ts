import { userChoseConcurrency, type RunContext } from "./context.js";
import { BackendUnavailableError, classifyBackendFailure } from "../agents/failure.js";
import { randomBytes } from "node:crypto";
import { hotspotsForPlanner } from "./conflicts.js";
import { answersForPlanner, feedbackForPlanner, gatesSection, mailForPlanner, plannerBrief, questionsForPlanner, stuckForPlanner } from "./briefs.js";
import { recordAnswers } from "./answers.js";
import { git, headSha, isClean } from "../git/git.js";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { logger } from "../log.js";
import { PlanParseError, extractJson, parsePlanOutput, parseRunner, type PlanAnswer, type PlanOutput } from "../plan/plan-output.js";
import { analyzePlan, briefQuality, chainLike, concurrencyLimit, formatBriefs, formatShape, limitBinds, type PlanShape } from "../plan/analysis.js";

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}
import { ORCHESTRATOR_ID, PLANNER_TARGET, type DecisionAsk, type HealthResponse, type PlanReconciled, type PlannerForward, type PlanRevisedEvent, type TaskSpec, type TaskStatus } from "../events/types.js";
import { subagentsEnabled, type RoleProfile } from "../config/config.js";
import { availableRunners, renderCatalog } from "../catalog/catalog.js";
import { optionText, pickOption } from "../memory/asks.js";
import { dropDependencies, openDecisions, queuedSteers, type Question, type RunState, type SteerRecord } from "../state/run-state.js";
import { newSteerId } from "../steering/inbox.js";
import { previousWorker } from "./recovery.js";
import type { AgentLaunch } from "./agent-runner.js";
import { healthNote } from "./health.js";
import { requestsNote } from "./requests.js";
import { acceptedLateAcks, lateFeedbackNote, lateFeedbackPath, writeLateFeedback } from "./late-feedback.js";

export const SOLO_TASK_ID = "solo";

const CANCELLABLE = new Set(["pending", "queued", "blocked", "failed"]);

export class PlannerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerError";
  }
}

function plannerCount(context: RunContext): number {
  return Object.values(context.state.agents).filter((agent) => agent.role === "planner").length;
}

/**
 * The planner's checkout, detached at the integration branch's current commit with anything a
 * previous planner left discarded. The planner reads it for minutes; it is its own worktree, so
 * merges keep landing in the integration checkout meanwhile.
 */
export async function plannerCheckout(context: Pick<RunContext, "root" | "integrationWorktree" | "plannerWorktree">): Promise<string> {
  const path = context.plannerWorktree;
  const sha = await headSha(context.integrationWorktree);
  if (!existsSync(join(path, ".git"))) {
    mkdirSync(dirname(path), { recursive: true });
    await git(context.root, ["worktree", "add", "--force", "--detach", path, sha]);
    return path;
  }
  await git(path, ["checkout", "--detach", "--force", sha]);
  await git(path, ["clean", "-fd"]);
  return path;
}

async function noteLeftChanges(cwd: string): Promise<void> {
  if (await isClean(cwd)) return;
  logger.warn("Planner left changes in its checkout; the next pass discards them", { worktree: cwd });
}

/** What the planner read: the task table and the integration commit when its prompt was written. */
export interface PlanSnapshot {
  seq: number;
  sha: string;
  statuses: ReadonlyMap<string, TaskStatus>;
}

interface PlannerAnswer {
  plan: PlanOutput;
  agentId: string;
  /** The plan's JSON as the planner wrote it. */
  json: string;
  snapshot: PlanSnapshot;
}

async function askPlanner(
  context: RunContext,
  trigger: string,
  revision: number,
  options: { profile?: RoleProfile; envScope?: AgentLaunch["envScope"]; title?: string; requests?: ReadonlySet<string>; lateFeedback?: boolean } = {},
): Promise<PlannerAnswer | undefined> {
  let feedback = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    const profile = options.profile ?? context.config.roles.planner;
    const agentId = `planner-${plannerCount(context) + 1}`;
    const memory = context.briefMemory(agentId);
    const prompt = plannerBrief({
      template: context.templates.planner.text,
      catalog: context.catalog ? renderCatalog(context.catalog, profile) : "(capability discovery has not run)",
      overrides: context.overrides(),
      workerModels: context.workerModels(),
      replan: context.config.replan,
      decisions: context.memory.decisionsSize(),
      goal: context.state.goal,
      memory,
      state: context.state,
      trigger: feedback ? `${trigger}\n\n${feedback}` : trigger,
      revision,
      maxRevisions: context.config.maxPlanRevisions,
      waitForUser: context.waitForUser(),
      autonomous: context.autonomous(),
      gates: gatesSection(context.config, context.state),
      resources: context.resources?.plannerNote() || undefined,
      health: healthNote(context.state) || undefined,
      requests: requestsNote(context.state, Date.now()) || undefined,
      lateFeedback: options.lateFeedback ? lateFeedbackNote(lateFeedbackPath(context.paths.dir)) : undefined,
      ideasRegister: context.config.ideas.register,
    });
    const statuses = new Map(context.state.taskOrder.flatMap((id) => (context.state.tasks[id] ? [[id, context.state.tasks[id].status] as const] : [])));
    const seq = context.state.lastSeq;
    const cwd = await plannerCheckout(context);
    const snapshot: PlanSnapshot = { seq, sha: await headSha(cwd), statuses };
    const outcome = await context.runner.run(
      context.adapter(profile),
      {
        agentId,
        parentId: ORCHESTRATOR_ID,
        role: "planner",
        title: options.title ?? (revision === 1 ? "Initial plan" : `Plan revision ${revision}`),
        profile,
        ...(options.envScope ? { envScope: options.envScope } : {}),
        prompt,
        cwd,
        readOnly: true,
        allowSubagents: subagentsEnabled(context.config),
        writableDirs: [],
        timeoutMs: context.config.planning.timeoutMinutes * 60_000,
        memorySlices: memory.slices,
        context: context.contextPolicy(profile),
        resultGraceMs: context.config.recovery.resultGraceSeconds * 1000,
      },
      context.stopController.signal,
    );
    await noteLeftChanges(cwd);
    if (outcome.result.aborted) return undefined;
    // The plan is validated below, so a last message that holds one is as good as the lost result record.
    const salvage = !outcome.result.ok && outcome.result.resultMissing === true && !outcome.result.timedOut && outcome.result.finalText.trim() !== "";
    if (salvage) logger.warn("Planner ended without a result record; reading the plan from its last message", { agent: agentId, attempt });
    if (!outcome.result.ok && !salvage) {
      const failure = classifyBackendFailure(outcome.result.error);
      if (failure) throw new BackendUnavailableError(failure, profile.backend, profile.model);
      feedback = `A previous planner attempt failed: ${outcome.result.error ?? "unknown error"}.`;
      logger.warn("Planner failed", { agent: agentId, error: outcome.result.error, attempt });
      continue;
    }
    try {
      const plan = parsePlanOutput(outcome.result.finalText, {
        revision,
        existingTaskIds: new Set(context.state.taskOrder),
        profiles: new Set(Object.keys(context.config.roles)),
        pool: context.poolProfiles().length > 0 ? context.config.workerPool : undefined,
        runners: context.allowedRunners(),
        available: context.catalog ? availableRunners(context.catalog) : undefined,
        goalModels: context.state.runChoices.workerModels,
        forcedProfile: context.config.explicit.includes("worker") && !context.config.explicit.includes("workers") ? "worker" : undefined,
        requests: options.requests,
      });
      return { plan, agentId, json: extractJson(outcome.result.finalText), snapshot };
    } catch (error) {
      if (!(error instanceof PlanParseError)) throw error;
      feedback = `Your previous output was rejected: ${error.message}. Reply again with a valid JSON block.`;
      logger.warn("Planner output rejected", { agent: agentId, error: error.message, attempt });
    }
  }
  throw new PlannerError(`Planner did not produce a valid plan for revision ${revision}: ${feedback}`);
}

/** Solo fast path: the whole goal becomes one task for one worker, with no planner agent. */
export async function planSolo(context: RunContext): Promise<void> {
  const goal = context.state.goal;
  const firstLine = goal.split("\n")[0]?.trim() ?? goal;
  const task: TaskSpec = {
    id: SOLO_TASK_ID,
    title: firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine,
    objective: goal,
    ownedPaths: [],
    dependsOn: [],
    definitionOfDone: ["The goal is met and verified (tests or a manual check, whichever fits).", "The work is committed."],
    budget: {},
    profile: "worker",
    reason: "Solo run: one worker owns the whole goal.",
    revision: 1,
  };
  const summary = "Solo run: the whole goal goes to one worker, without a planner.";
  context.log.append({
    type: "plan_revised",
    revision: 1,
    trigger: "solo",
    agentId: ORCHESTRATOR_ID,
    summary,
    tasks: [task],
    added: [task.id],
    cancelled: [],
    goalComplete: false,
    finishWhenDone: true,
    choices: [{ topic: "split", choice: "one task, no planner", reason: "--solo", source: "user" }],
  });
  context.planSummary = summary;
  context.writePlan(ORCHESTRATOR_ID);
  await context.commitMemory("solo plan");
}

/** What the planner goes ahead with for a decision nobody answered. */
function defaultChoice(question: Question): string {
  return optionText(question.ask, question.ask.recommended) ?? "no answer; the planner decides";
}

/**
 * Unanswered decisions never hold the run up: each planning pass goes ahead with the recommended
 * option of every decision still open, records "default taken" in decisions.md and drops it from
 * questions.md. A later answer still reaches the planner as an override. Skipped when the run
 * waits for the user. Returns the planner's trigger line, if any defaults were taken.
 */
export function takeDefaults(context: RunContext, revision: number): string | undefined {
  if (context.waitForUser()) return undefined;
  const open = openDecisions(context.state);
  if (open.length === 0) return undefined;
  const source = `plan r${revision}`;
  context.recordMemory(
    open.map((question) => ({ ...context.memory.append("decision", `default taken: ${question.ask.question} -> ${defaultChoice(question)}`, source), defaultFor: question.ref })),
    ORCHESTRATOR_ID,
  );
  context.memory.removeQuestions(open.map((question) => question.text));
  const lines = open.map((question) => `- ${JSON.stringify(question.ask.question)}: ${defaultChoice(question)}`);
  return `Nobody answered these decisions yet, so go ahead with the defaults (the user may still override them):\n${lines.join("\n")}`;
}

/**
 * Runs a planning step: a fresh planner agent reads the goal, the task table and memory,
 * and returns new tasks / cancellations. Returns false when the step was aborted by a stop.
 * Tasks keep starting, gating and merging while the planner works; its plan is reconciled with
 * the task table as it is when the plan applies (see applyPlan). One pass runs at a time.
 */
export async function runPlanning(context: RunContext, why: string): Promise<boolean> {
  const feedback = pendingFeedback(context);
  for (const steer of feedback) context.feedbackInFlight.add(steer.steerId);
  context.planningPass = true;
  context.lateFeedbackShown.clear();
  writeLateFeedback(context);
  try {
    return await planPass(context, why, feedback);
  } finally {
    for (const steer of feedback) context.feedbackInFlight.delete(steer.steerId);
    context.mailInFlight.clear();
    context.planningPass = false;
    context.lateFeedbackShown.clear();
    writeLateFeedback(context);
  }
}

/**
 * The user's feedback to the planner that no planning pass has read yet. A task request to run as
 * written waits until the orchestrator has created its task, so the planner never adds it twice.
 */
export function pendingFeedback(context: RunContext): SteerRecord[] {
  return queuedSteers(context.state, PLANNER_TARGET).filter(
    (steer) => !context.feedbackInFlight.has(steer.steerId) && (steer.task?.mode !== "direct" || (steer.tasks?.length ?? 0) > 0 || context.config.solo),
  );
}

const NOT_STARTED = new Set<TaskStatus>(["pending", "queued", "blocked", "failed"]);

/** Tasks that have not started whose id appears in `texts` as a whole word (ids are kebab-case). */
export function tasksNamedIn(state: RunState, texts: readonly string[]): Set<string> {
  const named = new Set<string>();
  const text = texts.join("\n");
  if (!text.trim()) return named;
  for (const id of state.taskOrder) {
    const status = state.tasks[id]?.status;
    if (!status || !NOT_STARTED.has(status)) continue;
    const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`).test(text)) named.add(id);
  }
  return named;
}

/** The agent a forward to `to` (an agent id or a task id) reaches: the running agent, or the task's latest worker. */
function forwardTarget(state: RunState, to: string): { agentId: string; taskId?: string } | undefined {
  const agent = state.agents[to];
  if (agent && agent.role !== "orchestrator" && agent.role !== "planner") return { agentId: agent.id };
  const worker = state.tasks[to] ? previousWorker(state, to) : undefined;
  return worker ? { agentId: worker.id, taskId: to } : undefined;
}

async function planPass(context: RunContext, why: string, feedback: SteerRecord[]): Promise<boolean> {
  const revision = context.state.planRevision + 1;
  context.activity(`planning (revision ${revision})`);
  const autonomous = context.autonomous();
  const answers = answersForPlanner(context.state);
  // Under full autonomy the planner answers open questions itself; defaults cover only what it leaves.
  const defaults = autonomous ? questionsForPlanner(context.state) : takeDefaults(context, revision);
  const coordinator = context.coordination?.service.coordinator;
  const mail = coordinator?.unreadMessages(ORCHESTRATOR_ID) ?? [];
  for (const message of mail) context.mailInFlight.add(message.id);
  const trigger = [why, feedbackForPlanner(context.state, feedback), answers, defaults, mailForPlanner(mail), stuckForPlanner(context.state), hotspotsForPlanner(context.state)].filter(Boolean).join("\n\n");
  const requests = new Set(feedback.filter((steer) => steer.task).map((steer) => steer.steerId));
  const drafted = await askPlanner(context, trigger, revision, { requests, lateFeedback: true });
  if (!drafted) return false;
  const reviewed = await critique(context, trigger, revision, drafted, requests);
  if (reviewed === "aborted") return false;
  const answer = reviewed?.answer ?? drafted;
  // Merges change the task table too: the plan applies between two of them, never in the middle of one.
  const applied = await context.serial.run(async () => applyPlan(context, { revision, trigger, feedback, mail, autonomous, answer, draftAgentId: drafted.agentId, reviewed }));
  const { agentId } = answer;
  await context.commitMemory(`plan revision ${revision}`);
  if (applied.answered > 0) await recordAnswers(context);
  for (const item of applied.accepted) context.onAccept?.(item.taskId, item.reason);
  for (const id of applied.stopping) context.onCancelRunning?.(id, `cancelled by ${agentId}`);
  return true;
}

/**
 * A run-health escalation pass (`health.escalation`): a planning pass of its own, whose trigger is only
 * the escalated findings. It reads no feedback, mail or open decisions (the next regular pass does) and
 * gets no critic. Returns the applied plan and the planner's `health` answers; undefined when a stop aborted it.
 */
export async function runEscalation(context: RunContext, trigger: string, ids: readonly string[]): Promise<{ revised: PlanRevisedEvent; responses: HealthResponse[]; agentId: string } | undefined> {
  const revision = context.state.planRevision + 1;
  context.activity(`run-health escalation pass (revision ${revision})`);
  const answer = await askPlanner(context, trigger, revision, { title: `Health escalation (revision ${revision})` });
  if (!answer) return undefined;
  const applied = await context.serial.run(async () =>
    applyPlan(context, { revision, trigger, feedback: [], mail: [], autonomous: context.autonomous(), answer, draftAgentId: answer.agentId, reviewed: undefined, escalation: { ids: [...ids], responses: answer.plan.health } }),
  );
  await context.commitMemory(`plan revision ${revision} (health escalation)`);
  if (applied.answered > 0) await recordAnswers(context);
  for (const item of applied.accepted) context.onAccept?.(item.taskId, item.reason);
  for (const id of applied.stopping) context.onCancelRunning?.(id, `cancelled by ${answer.agentId}`);
  return { revised: applied.revised, responses: answer.plan.health, agentId: answer.agentId };
}

interface PassInput {
  revision: number;
  trigger: string;
  feedback: readonly SteerRecord[];
  mail: readonly { id: string }[];
  autonomous: boolean;
  answer: PlannerAnswer;
  draftAgentId: string;
  reviewed: { before: PlanShape; shape: PlanShape } | undefined;
  /** An escalation pass: the findings it is for and the planner's answers. */
  escalation?: { ids: string[]; responses: HealthResponse[] };
}

/**
 * Applies a finished plan to the task table as it is now, which may have moved on since the
 * planner read it (its snapshot): tasks that started, finished, merged or failed meanwhile keep
 * their real status, and each plan edit applies only if it is still valid:
 * - a cancel applies to a task still pending, queued, blocked or failed; a task that started after
 *   the snapshot is stopped (`stopping`); one that was already running, or is gating, merging or
 *   done, is left alone;
 * - an accept applies to a task still failed or blocked; an unblock to one still pending or queued;
 * - a new task whose id a task created meanwhile took is dropped;
 * - dependencies on tasks that merged meanwhile are simply satisfied.
 * Edits dropped or changed because the table moved are recorded in `reconciled`. Synchronous, so
 * the event is written against exactly the state it was checked against.
 */
function applyPlan(context: RunContext, input: PassInput): { answered: number; accepted: { taskId: string; reason: string }[]; stopping: string[]; revised: PlanRevisedEvent } {
  const { revision, trigger, feedback, mail, autonomous, answer, reviewed } = input;
  const { state } = context;
  const { plan, agentId, snapshot } = answer;
  const reconciled: PlanReconciled[] = [];
  /** Records a plan edit the table outran: the task's status changed since the planner read it. */
  const outran = (taskId: string, edit: PlanReconciled["edit"], outcome: PlanReconciled["outcome"] = "skipped"): boolean => {
    const was = snapshot.statuses.get(taskId);
    const now = state.tasks[taskId]?.status;
    if (was === now) return false;
    reconciled.push({ taskId, edit, ...(was ? { was } : {}), ...(now ? { now } : {}), outcome });
    return true;
  };

  const tasks = plan.tasks.filter((spec) => !state.tasks[spec.id] || !outran(spec.id, "add"));
  const late = input.escalation ? [] : acceptedLateAcks(context, plan.acknowledged, feedback);
  if (late.length > 0) logger.info("Planner handled feedback that arrived during its pass", { revision, feedback: late.join(", ") });
  const read = [...feedback.map((steer) => steer.steerId), ...late];
  const shape = reviewed?.shape ?? proposedShape(state, { ...plan, tasks }, planConcurrency(context, plan).limit);
  const briefs = briefQuality(tasks);
  logger.info("Plan shape", { revision, shape: formatShape(shape), briefs: formatBriefs(briefs), critic: reviewed ? `${formatShape(reviewed.before)} before` : undefined });
  const forwards: PlannerForward[] = [];
  for (const item of plan.forward) {
    const target = forwardTarget(state, item.to);
    if (!target) {
      logger.warn("Planner forwarded a message to an agent or task that has none", { to: item.to });
      continue;
    }
    forwards.push({ steerId: newSteerId(), ...target, text: item.message });
  }
  // Waiting needs the user's consent, which may come with this very plan (run.waitForUser from the goal).
  const waitForUser = plan.waitForUser && (context.waitForUser() || plan.run?.waitForUser === true);

  const accepted: { taskId: string; reason: string }[] = [];
  for (const item of plan.accept) {
    const status = state.tasks[item.task]?.status;
    if (status !== "failed" && status !== "blocked") {
      if (!outran(item.task, "accept")) logger.warn("Planner accepted a task that is not failed or blocked", { task: item.task, status });
      continue;
    }
    if (plan.cancel.includes(item.task) || state.tasks[item.task]?.spec.parent) continue;
    accepted.push({ taskId: item.task, reason: item.reason });
  }
  const before = plan.compactDecisions ? context.memory.decisionsSize() : undefined;

  const unblocked = validUnblocks(state, plan);
  for (const item of plan.unblock) if (!unblocked.some((done) => done.taskId === item.task)) outran(item.task, "unblock");

  const cancelled: string[] = [];
  const stopping: string[] = [];
  for (const id of plan.cancel) {
    const task = state.tasks[id];
    if (task && CANCELLABLE.has(task.status)) {
      cancelled.push(id);
      continue;
    }
    const was = snapshot.statuses.get(id);
    if (task?.status === "running" && was !== undefined && CANCELLABLE.has(was)) {
      stopping.push(id);
      outran(id, "cancel", "stopped");
      continue;
    }
    if (!outran(id, "cancel")) logger.warn("Planner tried to cancel a task that cannot be cancelled", { task: id, status: task?.status });
  }
  if (reconciled.length > 0) {
    logger.info("Plan reconciled with tasks that moved on while the planner ran", { revision, edits: reconciled.map((item) => `${item.edit} ${item.taskId}: ${item.was ?? "-"} -> ${item.now ?? "-"} (${item.outcome})`).join("; ") });
  }
  // One event for the whole revision: a crash leaves either all of it or none of it.
  const revised = context.log.append({
    type: "plan_revised",
    revision,
    trigger: trigger.slice(0, 2000),
    agentId,
    summary: plan.summary,
    title: plan.title,
    tasks,
    added: tasks.map((task) => task.id),
    cancelled,
    goalComplete: plan.goalComplete,
    finishWhenDone: plan.finishWhenDone,
    run: plan.run,
    choices: plan.choices,
    waitForUser: waitForUser || undefined,
    feedback: read.length > 0 ? read : undefined,
    lateFeedback: late.length > 0 ? late : undefined,
    forwards: forwards.length > 0 ? forwards : undefined,
    mail: mail.length > 0 ? mail.map((message) => message.id) : undefined,
    prioritize: plan.prioritize.length > 0 ? plan.prioritize : undefined,
    accepted: accepted.length > 0 ? accepted : undefined,
    unblocked: unblocked.length > 0 ? unblocked : undefined,
    compactedDecisions: before && plan.compactDecisions ? { before: before.entries, after: plan.compactDecisions.length, beforeChars: before.chars } : undefined,
    shape,
    briefs: tasks.length > 0 ? briefs : undefined,
    critic: reviewed ? { draftAgentId: input.draftAgentId, before: reviewed.before } : undefined,
    base: { seq: snapshot.seq, sha: snapshot.sha },
    reconciled: reconciled.length > 0 ? reconciled : undefined,
    stopping: stopping.length > 0 ? stopping : undefined,
    escalation: input.escalation,
  }) as PlanRevisedEvent;
  context.coordination?.service.coordinator.markRead(ORCHESTRATOR_ID, mail.map((message) => message.id));
  if (forwards.length > 0) {
    logger.info("Planner forwarded messages to running agents", { agent: agentId, to: forwards.map((forward) => forward.agentId).join(",") });
    context.onForwards?.(forwards.map((forward) => forward.steerId));
  }
  context.planSummary = plan.summary;
  if (plan.answers.length > 0 && !autonomous) logger.warn("Planner answered questions, but the run is not fully autonomous; the user answers them", { count: plan.answers.length });
  const answered = autonomous ? applyPlannerAnswers(context, plan.answers, agentId) : 0;
  const source = `plan r${revision}`;
  context.recordMemory(
    [
      ...(plan.compactDecisions ? context.memory.replaceDecisions(plan.compactDecisions, source) : []),
      ...plan.decisions.map((decision) => context.memory.append("decision", decision, source)),
      ...plan.notes.map((note) => context.memory.append("note", note, source)),
      ...plan.operatorItems.map((item) => context.memory.append("operator", item, source)),
      ...plan.decisionsNeeded.map((ask) => (autonomous ? context.memory.append("decision", decidedWithoutAsking(ask), source) : context.memory.appendDecisionNeeded(ask, source))),
    ],
    agentId,
  );
  // Whatever the planner left unanswered goes ahead with its recommended option now, so nothing waits.
  // An escalation pass was not shown the open decisions, so it takes no defaults.
  if (autonomous && !input.escalation) takeDefaults(context, revision);
  context.writePlan(agentId);
  return { answered, accepted, stopping, revised };
}

/** The decisions.md line for a decision the planner raised under full autonomy: taken at once. */
function decidedWithoutAsking(ask: DecisionAsk): string {
  const choice = optionText(ask, ask.recommended) ?? ask.ifUnanswered ?? "the planner's call";
  return `decided without asking (full autonomy): ${ask.question} -> ${choice}${ask.reason ? `, because ${ask.reason.replace(/^because\s+/i, "")}` : ""}`;
}

/**
 * Applies the planner's answers to open questions (`q12`) and blocked tasks, under full autonomy.
 * Each is a user_answer event with source "planner": the question is settled, a blocked task is
 * requeued with the answer in its brief, and recordAnswers puts it in decisions.md with its reason.
 */
export function applyPlannerAnswers(context: RunContext, answers: readonly PlanAnswer[], agentId: string): number {
  const { state } = context;
  let applied = 0;
  for (const item of answers) {
    const question = state.questions.find((candidate) => candidate.ref === item.to.toLowerCase() && !candidate.answerId);
    const taskId = question ? question.taskId : state.tasks[item.to]?.status === "blocked" ? item.to : undefined;
    if (!question && !taskId) {
      logger.warn("Planner answered a question or blocked task this run does not have open", { to: item.to });
      continue;
    }
    const picked = question ? pickOption(question.ask, item.answer) : undefined;
    const blocked = taskId !== undefined && state.tasks[taskId]?.status === "blocked";
    context.log.append({
      type: "user_answer",
      answerId: `planner-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
      taskId,
      questionRef: question?.ref,
      text: picked ? `${picked.key}) ${picked.text}` : item.answer,
      option: picked?.key,
      action: blocked ? "requeue" : "note",
      source: "planner",
      agentId,
      ...(item.reason ? { reason: item.reason } : {}),
    });
    applied++;
  }
  if (applied > 0) logger.info("Planner answered agents' questions in the user's place", { agent: agentId, answers: applied });
  return applied;
}

/** Unblocks that apply: the task has not started and still has those dependencies. */
function validUnblocks(state: RunState, plan: Pick<PlanOutput, "unblock">): { taskId: string; removed: string[]; reason: string }[] {
  const result: { taskId: string; removed: string[]; reason: string }[] = [];
  for (const item of plan.unblock) {
    const task = state.tasks[item.task];
    const removed = item.dependsOn.filter((dep) => task?.spec.dependsOn.includes(dep));
    if (!task || (task.status !== "pending" && task.status !== "queued") || removed.length === 0) {
      logger.warn("Planner tried to unblock a task that has started or lacks those dependencies", { task: item.task, status: task?.status, dependsOn: item.dependsOn.join(", ") });
      continue;
    }
    result.push({ taskId: item.task, removed, reason: item.reason });
  }
  return result;
}

/** The run's concurrency limit with `plan` applied, and whether the user set it (in config, flags or the goal). */
export function planConcurrency(context: Pick<RunContext, "config" | "state">, plan: Pick<PlanOutput, "run" | "choices">): { limit: number; fromUser: boolean } {
  const { config, state } = context;
  if (config.explicit.includes("concurrency") && config.concurrency !== undefined) return { limit: config.concurrency, fromUser: true };
  const fromUser = userChoseConcurrency(state, plan.choices);
  const chosen = plan.run?.concurrency === null ? undefined : (plan.run?.concurrency ?? state.runChoices.concurrency);
  return { limit: chosen ?? config.concurrency ?? Number.POSITIVE_INFINITY, fromUser };
}

/** The open part of the plan as it would be with `plan` applied: its unblocks, cancellations and new tasks. */
export function proposedShape(state: RunState, plan: Pick<PlanOutput, "tasks" | "cancel" | "unblock">, concurrency = Number.POSITIVE_INFINITY): PlanShape {
  const cancelled = new Set(plan.cancel);
  const unblocked = new Map(validUnblocks(state, plan).map((item) => [item.taskId, item.removed]));
  const current = state.taskOrder.flatMap((id) => {
    const task = state.tasks[id];
    if (!task) return [];
    const removed = unblocked.get(id);
    return [{ spec: removed ? dropDependencies(task.spec, removed) : task.spec, status: cancelled.has(id) ? ("cancelled" as const) : task.status }];
  });
  const tasks = [...current, ...plan.tasks.map((spec) => ({ spec, status: "pending" as const }))];
  const shape = analyzePlan(tasks);
  const limit = concurrencyLimit(tasks, shape, concurrency);
  return limit ? { ...shape, limit } : shape;
}

function criticProfile(context: RunContext): RoleProfile {
  const named = context.config.planning.criticModel;
  if (!named) return context.config.roles.planner;
  const role = context.config.roles[named];
  if (role) return role;
  const runner = parseRunner(named);
  if (!runner) throw new PlannerError(`planning.criticModel ${JSON.stringify(named)} is neither a role profile nor backend:model`);
  return { ...context.config.roles.planner, backend: runner.backend, model: runner.model };
}

/** The role profile the critic takes env from: `planning.criticModel` when it names one, else the planner's. */
export function criticProfileName(context: Pick<RunContext, "config">): string {
  const named = context.config.planning.criticModel;
  return named && context.config.roles[named] ? named : "planner";
}

export function criticTrigger(trigger: string, shape: PlanShape, json: string, capped = false): string {
  const edges = shape.suspicious.map((edge) => `- \`${edge.task}\` waits on \`${edge.dependsOn}\`${edge.reason ? ` ("${edge.reason}")` : ""}: ${edge.why}`);
  const limit =
    capped && shape.limit
      ? [
          "",
          `The draft sets \`run.concurrency\` to ${shape.limit.concurrency}, below the plan's width of ${shape.width}: at that limit the plan takes ${round(shape.limit.length)} units instead of ${round(shape.criticalPath)}. The user did not ask for a limit. Raise it to the plan's width or more, unless something real requires a lower one (the machine cannot run more, a shared resource such as a single GPU or device); then say what in \`choices\`.`,
        ]
      : [];
  return [
    trigger,
    "",
    "## Plan critic",
    "",
    `You are reviewing this revision's draft plan before anything runs. With unlimited workers it measures: ${formatShape(shape)}. Critical path: ${shape.criticalTasks.join(" -> ") || "-"}.`,
    "",
    ...(edges.length > 0 ? ["Dependencies that look unnecessary:", ...edges] : ["No dependency looks unnecessary."]),
    ...limit,
    "",
    "Check every dependency edge in the draft, not only these. Keep an edge only when the waiting task needs the other's merged code or API, data it produces, or a file both must edit, and say which in its `reason` and `kind`. Remove edges that exist for ordering or convenience. Break a hard dependency interface-first: one small contracts task (types, stubs, schemas, test hooks), then parallel lanes against the contracts, then an integration task. Split long tasks on the critical path into parallel pieces. If the draft is right as it is, return it unchanged and justify its edges; the call is yours.",
    "",
    "Reply with the complete plan for this revision in the same JSON format. It replaces the draft.",
    "",
    "Draft:",
    "",
    "```json",
    json,
    "```",
  ].join("\n");
}

/**
 * With `planning.critic: auto`, a draft that runs close to one task at a time while some of its
 * edges look unnecessary gets one critic pass. A critic that fails leaves the draft in place.
 */
async function critique(
  context: RunContext,
  trigger: string,
  revision: number,
  draft: PlannerAnswer,
  requests: ReadonlySet<string>,
): Promise<{ answer: PlannerAnswer; before: PlanShape; shape: PlanShape } | "aborted" | undefined> {
  if (context.config.planning.critic !== "auto" || draft.plan.tasks.length === 0 || draft.plan.goalComplete) return undefined;
  const drafted = planConcurrency(context, draft.plan);
  const before = proposedShape(context.state, draft.plan, drafted.limit);
  const capped = !drafted.fromUser && limitBinds(before, before.limit);
  if (!chainLike(before) && !capped) return undefined;
  logger.info("Plan looks serialized; asking a critic to review it", { revision, shape: formatShape(before) });
  try {
    const answer = await askPlanner(context, criticTrigger(trigger, before, draft.json, capped), revision, {
      profile: criticProfile(context),
      envScope: { kind: "critic", profile: criticProfileName(context) },
      title: `Plan critic (revision ${revision})`,
      requests,
      lateFeedback: true,
    });
    if (!answer) return "aborted";
    return { answer, before, shape: proposedShape(context.state, answer.plan, planConcurrency(context, answer.plan).limit) };
  } catch (error) {
    if (context.stopController.signal.aborted) return "aborted";
    logger.warn("Plan critic failed; keeping the draft", { revision, error: error instanceof Error ? error.message : String(error) });
    return undefined;
  }
}
