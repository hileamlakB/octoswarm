/**
 * The user's answers to blocked tasks and decisions. Picking a decision's option is an answer too.
 *
 * Only the orchestrator writes a run's event log, so answers never go there directly. The CLI
 * and the tracker server drop each answer as one file in `<run>/inbox/` (written atomically);
 * the running orchestrator polls the inbox, or a later `octoswarm resume` drains it. Applying an
 * answer appends one `user_answer` event (which carries its id) and then removes the file, so a
 * crash at any point applies each answer exactly once.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../events/log.js";
import type { AnswerAction } from "../events/types.js";
import { logger } from "../log.js";
import { writeFileAtomic } from "../state/durable.js";
import { foldEvents, type RunState, type UserAnswer } from "../state/run-state.js";
import { pickOption } from "../memory/asks.js";
import { readManifest, runIsLive, runPaths } from "../state/run-store.js";

export const ANSWER_ACTIONS: readonly AnswerAction[] = ["requeue", "cancel", "note"];

/** One answer waiting in the inbox. */
export interface AnswerRequest {
  answerId: string;
  taskId?: string;
  questionRef?: string;
  text: string;
  /** The decision option picked; `text` then reads "B) SQLite". */
  option?: string;
  action: AnswerAction;
  submittedAt: string;
  source: "cli" | "ui";
}

export class AnswerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AnswerError";
  }
}

/** Messages to running agents share the inbox; see `steering/inbox.ts`. */
export const STEER_PREFIX = "steer-";
/** So do acks of agents' messages to the human; see `human/inbox.ts`. */
export const HUMAN_ACK_PREFIX = "human-ack-";
/** And the human's fulfils and declines of resource requests; see `requests/inbox.ts`. */
export const REQUEST_ACTION_PREFIX = "request-action-";

export function inboxDir(runDir: string): string {
  return join(runDir, "inbox");
}

/** A task id, or a decision ref (`q12`); a decision raised by a task also targets that task. */
export function resolveTarget(state: RunState, target: string): { taskId?: string; questionRef?: string } {
  if (state.tasks[target]) return { taskId: target };
  const question = state.questions.find((item) => item.ref === target.toLowerCase());
  if (question) return { questionRef: question.ref, taskId: question.taskId };
  if (state.notes.some((note) => note.ref === target.toLowerCase())) throw new AnswerError(`${target} is a note, not a question; it needs no answer.`);
  throw new AnswerError(`No task or decision "${target}" in run ${state.runId}. List them with: octoswarm blockers`);
}

/** Checks an answer against the run as it is now; the orchestrator re-checks when it applies it. */
export function validateAnswer(state: RunState, target: string, text: string, action: AnswerAction): { taskId?: string; questionRef?: string } {
  if (!text.trim()) throw new AnswerError("The answer is empty.");
  if (!ANSWER_ACTIONS.includes(action)) throw new AnswerError(`Unknown action "${action}". Use one of: ${ANSWER_ACTIONS.join(", ")}`);
  const resolved = resolveTarget(state, target);
  const question = resolved.questionRef ? state.questions.find((item) => item.ref === resolved.questionRef) : undefined;
  if (question?.answerId) throw new AnswerError(`Decision ${question.ref} is already answered.`);
  if (action !== "note") {
    const task = resolved.taskId ? state.tasks[resolved.taskId] : undefined;
    if (!task) throw new AnswerError(`Only a blocked task can be ${action === "requeue" ? "requeued" : "cancelled"}; ${target} is a decision.`);
    if (task.status !== "blocked") throw new AnswerError(`Task ${task.spec.id} is ${task.status}, not blocked; only a blocked task can be ${action === "requeue" ? "requeued" : "cancelled"}.`);
  }
  return resolved;
}

function newAnswerId(): string {
  return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`;
}

function isSimulated(runDir: string): boolean {
  const paths = runPaths(runDir);
  return existsSync(paths.manifest) && readManifest(paths).simulated === true;
}

/** Validates an answer and puts it in the run's inbox. `live`: a running orchestrator will pick it up now. */
export function submitAnswer(
  runDir: string,
  input: { target: string; text: string; action: AnswerAction; source: "cli" | "ui" },
): { request: AnswerRequest; live: boolean } {
  const paths = runPaths(runDir);
  const events = readEvents(paths.events);
  if (events.length === 0) throw new AnswerError(`No run found in ${runDir}`);
  if (isSimulated(runDir)) throw new AnswerError("This is a simulated demo run; it cannot take answers.");
  const state = foldEvents(events);
  const resolved = validateAnswer(state, input.target, input.text, input.action);
  const question = resolved.questionRef ? state.questions.find((item) => item.ref === resolved.questionRef) : undefined;
  const picked = question ? pickOption(question.ask, input.text) : undefined;
  const request: AnswerRequest = {
    answerId: newAnswerId(),
    ...resolved,
    text: picked ? `${picked.key}) ${picked.text}` : input.text.trim(),
    ...(picked ? { option: picked.key } : {}),
    action: input.action,
    submittedAt: new Date().toISOString(),
    source: input.source,
  };
  mkdirSync(inboxDir(runDir), { recursive: true });
  writeFileAtomic(join(inboxDir(runDir), `${request.answerId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return { request, live: runIsLive(paths) };
}

const warned = new Set<string>();

function warnOnce(path: string, message: string, fields: Record<string, string>): void {
  if (warned.has(path)) return;
  warned.add(path);
  logger.warn(message, fields);
}

/** Answers waiting to be applied, oldest first. Temp files (dotfiles) of a write in progress are skipped. */
export function readInbox(runDir: string): AnswerRequest[] {
  const dir = inboxDir(runDir);
  if (!existsSync(dir)) return [];
  const requests: AnswerRequest[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (name.startsWith(".") || name.startsWith(STEER_PREFIX) || name.startsWith(HUMAN_ACK_PREFIX) || name.startsWith(REQUEST_ACTION_PREFIX) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const request = JSON.parse(readFileSync(path, "utf8")) as AnswerRequest;
      if (request.answerId === name.slice(0, -5) && typeof request.text === "string" && ANSWER_ACTIONS.includes(request.action)) requests.push(request);
      else warnOnce(path, "Ignoring a malformed answer in the inbox", { file: path });
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      warnOnce(path, "Ignoring an unreadable answer in the inbox", { file: path, error: error.message });
    }
  }
  return requests;
}

export function removeFromInbox(runDir: string, answerId: string): void {
  rmSync(join(inboxDir(runDir), `${answerId}.json`), { force: true });
}

/** Waits until the orchestrator has applied the answer, or the timeout passes. */
export async function waitForApplied(runDir: string, answerId: string, timeoutMs: number): Promise<UserAnswer | undefined> {
  const deadline = Date.now() + timeoutMs;
  const events = runPaths(runDir).events;
  while (true) {
    const answer = foldEvents(readEvents(events)).answers.find((item) => item.answerId === answerId);
    if (answer || Date.now() >= deadline) return answer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
