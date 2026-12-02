import { DEPENDENCY_KINDS, HEALTH_ACTIONS, TASK_SIZE_UNITS, type DecisionAsk, type HealthResponse, type DependencyKind, type DependencyReason, type PlanChoice, type RunChoices, type TaskSize, type TaskSpec } from "../events/types.js";
import { findCycle } from "../plan/dag.js";
import { classifyLegacy, isPhrasedAsQuestion, letterOptions, matchOption, parseInlineOptions } from "../memory/asks.js";

/** What the planner returns, after validation. */
export interface PlanOutput {
  summary: string;
  /** A 3-6 word title for the run. */
  title?: string;
  goalComplete: boolean;
  finishWhenDone: boolean;
  run?: RunChoices;
  choices: PlanChoice[];
  tasks: TaskSpec[];
  cancel: string[];
  decisions: string[];
  /** Choices left for the user; unanswered ones take their recommended option on the next pass. */
  decisionsNeeded: DecisionAsk[];
  /** Caveats and FYIs; never shown as questions. */
  notes: string[];
  /** The planner chose to leave blocked work for the user instead of working around it. */
  waitForUser: boolean;
  /** Messages to running agents (an agent id or a task id), delivered like the user's own. */
  forward: { to: string; message: string }[];
  /** Task ids (new or existing) to start first when several are ready. */
  prioritize: string[];
  /** Failed or blocked tasks whose branch should merge as it stands, without a retry. */
  accept: { task: string; reason: string }[];
  /** Replaces every decision in memory so far with this shorter list; unset leaves memory alone. */
  compactDecisions?: string[];
  /** Dependency edges to drop from tasks that have not started. */
  unblock: { task: string; dependsOn: string[]; reason: string }[];
  /** The planner's answers to agents' questions (`q<seq>`) and blocked tasks, under full autonomy. */
  answers: PlanAnswer[];
  /** Human-only actions the run works around ("Blocked on operator"); they never block. */
  operatorItems: string[];
  /** Answers to run-health escalations (required in an escalation pass, ignored elsewhere). */
  health: HealthResponse[];
  /** Ids of the user's feedback that arrived during the pass and that this plan already handles. */
  acknowledged: string[];
}

function parseHealthResponses(value: unknown): HealthResponse[] {
  if (value === undefined || value === null) return [];
  const shape = `{ "id": "<finding id>", "action": "resolved" | "acknowledged", "plan": "...", "changes": ["..."] }`;
  if (!Array.isArray(value)) throw new PlanParseError(`health must be an array of ${shape}`);
  return value.map((item, index) => {
    const id = isObject(item) ? text(item.id) : undefined;
    const action = isObject(item) ? HEALTH_ACTIONS.find((candidate) => candidate === item.action) : undefined;
    if (!isObject(item) || !id || !action) throw new PlanParseError(`health[${index}] must be ${shape}`);
    const changes = stringList(item.changes ?? undefined, `health[${index}].changes`).map((change) => change.trim()).filter(Boolean);
    return { id, action, plan: text(item.plan) ?? "", changes };
  });
}

export interface PlanAnswer {
  /** A decision ref (`q12`) or a blocked task's id. */
  to: string;
  answer: string;
  reason?: string;
}

function parseAnswers(value: unknown): PlanAnswer[] {
  if (value === undefined || value === null) return [];
  const shape = `{ "to": "<question ref or blocked task id>", "answer": "...", "reason": "..." }`;
  if (!Array.isArray(value)) throw new PlanParseError(`answers must be an array of ${shape}`);
  return value.map((item, index) => {
    const to = isObject(item) && typeof item.to === "string" ? item.to.trim() : "";
    const answer = isObject(item) && typeof item.answer === "string" ? item.answer.trim() : "";
    if (!isObject(item) || !to || !answer) throw new PlanParseError(`answers[${index}] must be ${shape}`);
    const reason = typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : undefined;
    return { to, answer, ...(reason ? { reason } : {}) };
  });
}

function parseAccept(value: unknown, existing: ReadonlySet<string>): { task: string; reason: string }[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PlanParseError("accept must be an array of { task, reason }");
  return value.map((item, index) => {
    if (!isObject(item) || typeof item.task !== "string" || !item.task.trim()) throw new PlanParseError(`accept[${index}] must be { "task": "<task id>", "reason": "..." }`);
    if (!existing.has(item.task)) throw new PlanParseError(`accept references unknown task ${item.task}`);
    return { task: item.task, reason: typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : "no reason given" };
  });
}

function parseUnblock(value: unknown, existing: ReadonlySet<string>): { task: string; dependsOn: string[]; reason: string }[] {
  if (value === undefined || value === null) return [];
  const shape = `{ "task": "<task id>", "dependsOn": ["<task id>"], "reason": "..." }`;
  if (!Array.isArray(value)) throw new PlanParseError(`unblock must be an array of ${shape}`);
  return value.map((item, index) => {
    if (!isObject(item) || typeof item.task !== "string" || !item.task.trim()) throw new PlanParseError(`unblock[${index}] must be ${shape}`);
    if (!existing.has(item.task)) throw new PlanParseError(`unblock references unknown task ${item.task}`);
    const dependsOn = stringList(item.dependsOn, `unblock[${index}].dependsOn`);
    if (dependsOn.length === 0) throw new PlanParseError(`unblock[${index}].dependsOn must list the dependencies to drop`);
    return { task: item.task, dependsOn, reason: typeof item.reason === "string" && item.reason.trim() ? item.reason.trim() : "no reason given" };
  });
}

function parseCompaction(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = stringList(value, "compactDecisions").map((line) => line.trim()).filter(Boolean);
  if (list.length === 0) throw new PlanParseError("compactDecisions must list the decisions to keep; leave it out to keep memory as it is");
  return list;
}

export const MAX_FORWARD_CHARS = 8_000;

function parseForwards(value: unknown): { to: string; message: string }[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new PlanParseError("forward must be an array of { to, message }");
  return value.map((item, index) => {
    if (!isObject(item) || typeof item.to !== "string" || !item.to.trim() || typeof item.message !== "string" || !item.message.trim()) {
      throw new PlanParseError(`forward[${index}] must be { "to": "<agent or task id>", "message": "..." }`);
    }
    if (item.message.length > MAX_FORWARD_CHARS) throw new PlanParseError(`forward[${index}].message is longer than ${MAX_FORWARD_CHARS} characters`);
    return { to: item.to.trim(), message: item.message.trim() };
  });
}

export class PlanParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlanParseError";
  }
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,47}$/;

/** Extracts the last fenced ```json block, or the whole text if it is bare JSON. */
export function extractJson(text: string): string {
  const fences = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)];
  const last = fences.at(-1)?.[1];
  if (last) return last.trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) return text.slice(start, end + 1);
  throw new PlanParseError("No JSON object found in planner output");
}

type RawObject = Record<string, unknown>;

function isObject(value: unknown): value is RawObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
    throw new PlanParseError(`${field} must be an array of strings`);
  }
  return value;
}

export interface Runner {
  backend: string;
  model: string;
}

export interface PlanContext {
  revision: number;
  existingTaskIds: ReadonlySet<string>;
  profiles: ReadonlySet<string>;
  /** Worker pool fixed by the user (profile names); a task without a runner gets the first. */
  pool?: readonly string[];
  /** Backend + model pairs a task may pick. Unset: any (tests and legacy profiles). */
  runners?: readonly Runner[];
  /** Everything that works on this machine, to check the worker models a goal lists. */
  available?: readonly Runner[];
  /** Worker models an earlier revision read from the goal ("backend:model"). */
  goalModels?: readonly string[];
  /** The user fixed one worker profile; per-task backend choices are replaced by it. */
  forcedProfile?: string;
  /** Ids of the user's task requests in this pass; a task's `request` must be one of them. */
  requests?: ReadonlySet<string>;
}

export function parseRunner(value: string): Runner | undefined {
  const separator = value.indexOf(":");
  if (separator <= 0 || separator === value.length - 1) return undefined;
  return { backend: value.slice(0, separator), model: value.slice(separator + 1) };
}

const runnerText = (runner: Runner): string => `${runner.backend}:${runner.model}`;

const POLICIES = ["off", "allowed", "encouraged"] as const;
type Policy = (typeof POLICIES)[number];

function policy(value: unknown, field: string): Policy | undefined {
  if (value === undefined) return undefined;
  const found = POLICIES.find((item) => item === value);
  if (!found) throw new PlanParseError(`${field} must be one of ${POLICIES.join(", ")}`);
  return found;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** Which backend/model or profile runs a task: the user's fixed choice, the planner's, or the pool. */
function taskRunner(raw: RawObject, index: number, context: PlanContext): Pick<TaskSpec, "profile" | "backend" | "model" | "profileReason"> {
  if (context.forcedProfile) return { profile: context.forcedProfile, profileReason: "set on the command line" };
  const backend = text(raw.backend);
  const model = text(raw.model);
  const reason = text(raw.profileReason);
  if (backend || model) {
    if (!backend || !model) throw new PlanParseError(`tasks[${index}] must set both backend and model, or neither`);
    const allowed = context.runners;
    if (allowed && !allowed.some((runner) => runner.backend === backend && runner.model === model)) {
      const list = allowed.map((runner) => `${runner.backend}/${runner.model}`).join(", ");
      throw new PlanParseError(`tasks[${index}] picks ${backend}/${model}, which is not available. Available: ${list || "(none)"}`);
    }
    const pooled = context.pool?.find((name) => name === backend);
    return { profile: pooled ?? "worker", backend, model, profileReason: reason };
  }
  const pool = context.pool ?? [];
  const named = text(raw.profile);
  if (!named && pool.length === 0 && context.goalModels && context.goalModels.length > 0) {
    const first = parseRunner(context.goalModels[0] as string);
    if (first) return { profile: "worker", ...first, profileReason: reason ?? "the first worker model the goal lists" };
  }
  const profile = named ?? pool[0] ?? "worker";
  if (!context.profiles.has(profile) || profile === "planner") {
    throw new PlanParseError(`tasks[${index}].profile ${JSON.stringify(profile)} is not a worker profile`);
  }
  return { profile, profileReason: named ? reason : pool.length > 1 ? (reason ?? "the pool's default model (the planner picked none)") : reason };
}

/** `dependsOn` entries: a task id, or `{ "task": id, "reason": "...", "kind": "interface|file|data|order" }`. */
function parseDependencies(value: unknown, index: number): { dependsOn: string[]; dependencyReasons?: Record<string, DependencyReason> } {
  if (value === undefined || value === null) return { dependsOn: [] };
  const field = `tasks[${index}].dependsOn`;
  if (!Array.isArray(value)) throw new PlanParseError(`${field} must be an array`);
  const dependsOn: string[] = [];
  const reasons: Record<string, DependencyReason> = {};
  for (const [position, item] of value.entries()) {
    if (typeof item === "string") {
      dependsOn.push(item);
      continue;
    }
    if (!isObject(item) || typeof item.task !== "string" || !item.task.trim()) {
      throw new PlanParseError(`${field}[${position}] must be { "task": "<task id>", "reason": "...", "kind": "interface|file|data|order" }`);
    }
    const kind = item.kind === undefined || item.kind === null ? undefined : item.kind;
    if (kind !== undefined && !DEPENDENCY_KINDS.includes(kind as DependencyKind)) {
      throw new PlanParseError(`${field}[${position}].kind must be one of ${DEPENDENCY_KINDS.join(", ")}`);
    }
    const task = item.task.trim();
    dependsOn.push(task);
    const reason = text(item.reason);
    if (reason || kind) reasons[task] = { reason: reason ?? "", ...(kind ? { kind: kind as DependencyKind } : {}) };
  }
  return { dependsOn: [...new Set(dependsOn)], ...(Object.keys(reasons).length > 0 ? { dependencyReasons: reasons } : {}) };
}

function parseSize(value: unknown, index: number): TaskSize | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !(value.toLowerCase() in TASK_SIZE_UNITS)) {
    throw new PlanParseError(`tasks[${index}].size must be one of ${Object.keys(TASK_SIZE_UNITS).join(", ")}`);
  }
  return value.toLowerCase() as TaskSize;
}

function optionalLists(raw: Record<string, unknown>, index: number, fields: readonly ("provides" | "consumes" | "readFirst" | "tests" | "fixes")[]): Partial<TaskSpec> {
  const result: Partial<TaskSpec> = {};
  for (const field of fields) {
    const list = optionalList(raw[field], `tasks[${index}].${field}`);
    if (list) result[field] = list;
  }
  return result;
}

function optionalList(value: unknown, field: string): string[] | undefined {
  const list = value === null ? [] : stringList(value, field).map((item) => item.trim()).filter(Boolean);
  return list.length > 0 ? list : undefined;
}

function parseTask(raw: unknown, index: number, context: PlanContext): TaskSpec {
  if (!isObject(raw)) throw new PlanParseError(`tasks[${index}] must be an object`);
  const id = raw.id;
  if (typeof id !== "string" || !ID_PATTERN.test(id)) {
    throw new PlanParseError(`tasks[${index}].id must be a lowercase slug (a-z, 0-9, -), got ${JSON.stringify(id)}`);
  }
  if (context.existingTaskIds.has(id)) throw new PlanParseError(`tasks[${index}].id ${id} already exists; task specs are frozen, use a new id`);
  if (typeof raw.title !== "string" || !raw.title.trim()) throw new PlanParseError(`tasks[${index}].title is required`);
  if (typeof raw.objective !== "string" || !raw.objective.trim()) throw new PlanParseError(`tasks[${index}].objective is required`);
  const budget = isObject(raw.budget) ? raw.budget : {};
  const maxMinutes = typeof budget.maxMinutes === "number" && budget.maxMinutes > 0 ? budget.maxMinutes : undefined;
  const maxCostUsd = typeof budget.maxCostUsd === "number" && budget.maxCostUsd > 0 ? budget.maxCostUsd : undefined;
  const request = text(raw.request);
  return {
    id,
    title: raw.title.trim(),
    objective: raw.objective.trim(),
    ownedPaths: stringList(raw.ownedPaths, `tasks[${index}].ownedPaths`),
    ...parseDependencies(raw.dependsOn, index),
    ...optionalLists(raw, index, ["provides", "consumes", "readFirst", "tests", "fixes"]),
    ...(parseSize(raw.size, index) ? { size: parseSize(raw.size, index) } : {}),
    definitionOfDone: stringList(raw.definitionOfDone, `tasks[${index}].definitionOfDone`),
    budget: { maxMinutes, maxCostUsd },
    ...taskRunner(raw, index, context),
    subagents: policy(raw.subagents, `tasks[${index}].subagents`),
    notes: text(raw.notes),
    reason: text(raw.reason),
    revision: context.revision,
    ...(request && context.requests?.has(request) ? { request } : {}),
  };
}

function positive(value: unknown, field: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) throw new PlanParseError(`${field} must be a positive number`);
  return value;
}

/** A limit in `run`: `null` means no limit (clearing an earlier one), absent keeps the current value. */
function limit(value: unknown, field: string, whole = false): number | null | undefined {
  if (value === null) return null;
  const number = positive(value, field);
  return number === undefined || !whole ? number : Math.floor(number);
}

function parseWorkerModels(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = stringList(value, "run.workerModels").map((item) => item.trim()).filter(Boolean);
  for (const item of list) if (!parseRunner(item)) throw new PlanParseError(`run.workerModels entries must be "backend:model", got ${JSON.stringify(item)}`);
  return list.length > 0 ? [...new Set(list)] : undefined;
}

function parseRun(value: unknown): RunChoices | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new PlanParseError("run must be an object");
  return {
    concurrency: limit(value.concurrency, "run.concurrency", true),
    workerModels: parseWorkerModels(value.workerModels),
    subagents: policy(value.subagents, "run.subagents"),
    maxCostUsd: limit(value.maxCostUsd, "run.maxCostUsd"),
    maxWallMinutes: limit(value.maxWallMinutes, "run.maxWallMinutes"),
    maxAgents: limit(value.maxAgents, "run.maxAgents", true),
    waitForUser: value.waitForUser === true ? true : undefined,
  };
}

function parseChoices(value: unknown): PlanChoice[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new PlanParseError("choices must be an array");
  return value.flatMap((item): PlanChoice[] => {
    if (!isObject(item)) return [];
    const choice = text(item.choice);
    if (!choice) return [];
    return [{ topic: text(item.topic) ?? "other", choice, reason: text(item.reason) ?? "", source: item.source === "user" ? "user" : "planner" }];
  });
}

function parseDecisionNeeded(item: unknown): { decision: DecisionAsk } | { note: string } | undefined {
  if (typeof item === "string") return item.trim() ? classifyLegacy(item) : undefined;
  if (!isObject(item)) return undefined;
  const question = text(item.question);
  if (!question) return undefined;
  const options = Array.isArray(item.options)
    ? letterOptions(item.options.filter((option): option is string => typeof option === "string"))
    : typeof item.options === "string"
      ? parseInlineOptions(item.options)
      : [];
  if (options.length === 0 && !isPhrasedAsQuestion(question)) return { note: question };
  const matched = matchOption(options, item.recommended);
  const reason = text(item.reason) ?? (matched?.rest || undefined);
  return { decision: { question, options, recommended: matched?.key, reason, ifUnanswered: text(item.default) ?? text(item.ifUnanswered) } };
}

/** `decisions_needed` and `notes`; the older `questions` list is split by whether each item is a question. */
function parseAsks(raw: RawObject): { decisionsNeeded: DecisionAsk[]; notes: string[] } {
  const listed = raw.decisions_needed ?? raw.decisionsNeeded;
  if (listed !== undefined && !Array.isArray(listed)) throw new PlanParseError("decisions_needed must be an array");
  const items = [...((listed as unknown[] | undefined) ?? []), ...stringList(raw.questions, "questions")];
  const decisionsNeeded: DecisionAsk[] = [];
  const notes = stringList(raw.notes, "notes").filter((note) => note.trim());
  for (const item of items) {
    const parsed = parseDecisionNeeded(item);
    if (!parsed) continue;
    if ("decision" in parsed) decisionsNeeded.push(parsed.decision);
    else notes.push(parsed.note);
  }
  return { decisionsNeeded, notes };
}

/**
 * Worker models the goal lists narrow what this revision's tasks may use; a list in this revision
 * replaces an earlier one. A pool fixed with flags or config wins over both.
 */
function withGoalModels(context: PlanContext, run: RunChoices | undefined): PlanContext {
  if ((context.pool?.length ?? 0) > 0 || context.forcedProfile) {
    if (run) run.workerModels = undefined;
    return context;
  }
  const listed = run?.workerModels;
  if (!listed) return context;
  const runners = listed.flatMap((item) => parseRunner(item) ?? []);
  const available = context.available;
  if (available) {
    const missing = runners.filter((runner) => !available.some((item) => item.backend === runner.backend && item.model === runner.model));
    if (missing.length > 0) {
      throw new PlanParseError(`run.workerModels lists ${missing.map(runnerText).join(", ")}, not available on this machine. Available: ${available.map(runnerText).join(", ") || "(none)"}`);
    }
  }
  return { ...context, runners, goalModels: listed };
}

/** Parses and validates planner output against the current plan. */
export function parsePlanOutput(text: string, context: PlanContext): PlanOutput {
  let raw: unknown;
  try {
    raw = JSON.parse(extractJson(text));
  } catch (error) {
    if (error instanceof SyntaxError) throw new PlanParseError(`Planner JSON is invalid: ${error.message}`);
    throw error;
  }
  if (!isObject(raw)) throw new PlanParseError("Planner output must be a JSON object");
  const rawTasks = raw.tasks ?? [];
  if (!Array.isArray(rawTasks)) throw new PlanParseError("tasks must be an array");
  const run = parseRun(raw.run);
  const taskContext = withGoalModels(context, run);
  const tasks = rawTasks.map((task, index) => parseTask(task, index, taskContext));

  const newIds = new Set<string>();
  for (const task of tasks) {
    if (newIds.has(task.id)) throw new PlanParseError(`Duplicate task id ${task.id}`);
    newIds.add(task.id);
  }
  for (const task of tasks) {
    for (const dep of task.dependsOn) {
      if (!newIds.has(dep) && !context.existingTaskIds.has(dep)) throw new PlanParseError(`Task ${task.id} depends on unknown task ${dep}`);
    }
  }
  const cycle = findCycle(tasks);
  if (cycle) throw new PlanParseError(`Dependency cycle: ${cycle.join(" -> ")}`);

  const cancel = stringList(raw.cancel, "cancel");
  for (const id of cancel) if (!context.existingTaskIds.has(id)) throw new PlanParseError(`cancel references unknown task ${id}`);
  const prioritize = stringList(raw.prioritize ?? undefined, "prioritize");
  for (const id of prioritize) if (!newIds.has(id) && !context.existingTaskIds.has(id)) throw new PlanParseError(`prioritize references unknown task ${id}`);

  return {
    summary: typeof raw.summary === "string" ? raw.summary : "",
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.replace(/\s+/g, " ").trim().slice(0, 80) : undefined,
    goalComplete: raw.goalComplete === true,
    finishWhenDone: raw.finishWhenDone === true,
    run,
    choices: parseChoices(raw.choices),
    tasks,
    cancel,
    decisions: stringList(raw.decisions, "decisions"),
    ...parseAsks(raw),
    waitForUser: raw.waitForUser === true,
    forward: parseForwards(raw.forward),
    prioritize,
    accept: parseAccept(raw.accept, context.existingTaskIds),
    compactDecisions: parseCompaction(raw.compactDecisions),
    unblock: parseUnblock(raw.unblock, context.existingTaskIds),
    answers: parseAnswers(raw.answers),
    operatorItems: stringList(raw.operatorItems ?? undefined, "operatorItems").map((item) => item.trim()).filter(Boolean),
    health: parseHealthResponses(raw.health),
    acknowledged: stringList(raw.acknowledged ?? undefined, "acknowledged").map((id) => id.trim()).filter(Boolean),
  };
}
