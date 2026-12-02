import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { inboxDir, readInbox, removeFromInbox } from "../answers/inbox.js";
import { ORCHESTRATOR_ID, USER_ID } from "../events/types.js";
import { logger } from "../log.js";
import { effectiveAction, type RunState, type UserAnswer } from "../state/run-state.js";
import type { RunContext } from "./context.js";

/** The decisions.md line for an answer, with the planner's reason when it answered. */
export function answerLine(state: RunState, answer: UserAnswer): string {
  const question = answer.questionRef ? state.questions.find((item) => item.ref === answer.questionRef) : undefined;
  const reason = answer.reason ? `, because ${answer.reason.replace(/^because\s+/i, "")}` : "";
  if (question) return `Answer to "${question.ask.question}": ${answer.text}${reason}${question.defaultTaken ? " (overrides the default taken)" : ""}`;
  if (answer.taskId) return `Answer for blocked task ${answer.taskId}: ${answer.text}${reason}`;
  return `${answer.text}${reason}`;
}

/**
 * Applies every answer in the inbox, oldest first. The user_answer event is the commit point: a
 * file whose answer is already in the log was applied before a crash and is only removed.
 */
export async function applyInbox(context: RunContext): Promise<UserAnswer[]> {
  const { state, log } = context;
  const dir = context.paths.dir;
  const applied: UserAnswer[] = [];
  for (const request of readInbox(dir)) {
    if (!state.answers.some((answer) => answer.answerId === request.answerId)) {
      const unknownTask = request.taskId !== undefined && !state.tasks[request.taskId];
      const unknownQuestion = request.questionRef !== undefined && !state.questions.some((question) => question.ref === request.questionRef);
      if (unknownTask || unknownQuestion) {
        logger.warn("Setting aside an answer for a task or question this run does not have", { answer: request.answerId, task: request.taskId, question: request.questionRef });
        mkdirSync(join(inboxDir(dir), "rejected"), { recursive: true });
        renameSync(join(inboxDir(dir), `${request.answerId}.json`), join(inboxDir(dir), "rejected", `${request.answerId}.json`));
        continue;
      }
      const action = effectiveAction(state, request.taskId, request.action);
      log.append({
        type: "user_answer",
        answerId: request.answerId,
        taskId: request.taskId,
        questionRef: request.questionRef,
        text: request.text,
        option: request.option,
        action,
        requested: action === request.action ? undefined : request.action,
        source: request.source,
        submittedAt: request.submittedAt,
      });
      const answer = state.answers.find((item) => item.answerId === request.answerId);
      if (answer) applied.push(answer);
      logger.info("Applied the user's answer", { task: request.taskId, question: request.questionRef, action });
    }
    removeFromInbox(dir, request.answerId);
  }
  await recordAnswers(context);
  return applied;
}

/**
 * Puts answers that are not in memory yet into decisions.md (attributed to the user) and drops
 * the questions they answer from questions.md. Safe to repeat after a crash at any step.
 */
export async function recordAnswers(context: RunContext): Promise<void> {
  const { state } = context;
  const pending = state.answers.filter((answer) => !answer.recorded);
  if (pending.length === 0) return;
  for (const answer of pending) {
    context.memory.removeQuestions(state.questions.filter((question) => question.answerId === answer.answerId).map((question) => question.text));
    const planner = answer.source === "planner";
    const write = context.memory.append("decision", answerLine(state, answer), planner ? (answer.agentId ?? "planner") : "user", { once: true });
    const agentId = planner ? (answer.agentId ?? ORCHESTRATOR_ID) : USER_ID;
    context.log.append({ type: "memory_write", agentId, kind: write.kind, file: write.file, text: write.text, taskId: answer.taskId, answerId: answer.answerId });
  }
  context.writePlan(ORCHESTRATOR_ID);
  const who = pending.every((answer) => answer.source === "planner") ? "planner" : "user";
  await context.commitMemory(pending.length === 1 ? `${who} answer` : `${pending.length} ${who} answers`);
}
