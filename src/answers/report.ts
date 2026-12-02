/** Plain-text views of what a run needs from the user, for `octoswarm blockers` and `status`. */
import { PRODUCT_NAME } from "../name.js";
import { optionText } from "../memory/asks.js";
import { blockedNote, blockedTasks, decisionsMade, openDecisions, unansweredDecisions, type Question, type RunState } from "../state/run-state.js";
import type { AnswerRequest } from "./inbox.js";

const NOTE_LINES = 40;

function indent(text: string, prefix: string): string {
  const lines = text.trim().split("\n");
  const shown = lines.slice(0, NOTE_LINES).map((line) => `${prefix}${line}`.trimEnd());
  if (lines.length > NOTE_LINES) shown.push(`${prefix}[${lines.length - NOTE_LINES} more lines]`);
  return shown.join("\n");
}

function pendingLabel(request: AnswerRequest): string {
  return `${request.questionRef ?? request.taskId ?? "?"}  ${request.action}  ${JSON.stringify(request.text.length > 80 ? `${request.text.slice(0, 77)}...` : request.text)}`;
}

function sourceLabel(state: RunState, question: Question): string {
  if (question.taskId) return state.tasks[question.taskId]?.spec.title ?? question.taskId;
  return /^\[([^\]]+)\]/.exec(question.text)?.[1] ?? "";
}

/** The decision with its options, recommendation and whether the default is in effect. */
function decisionLines(state: RunState, question: Question, prefix: string): string[] {
  const { ask } = question;
  const source = sourceLabel(state, question);
  const lines = [`${prefix}${question.ref}  ${ask.question}${source ? `  (${source})` : ""}`];
  const pad = `${prefix}${" ".repeat(question.ref.length + 2)}`;
  for (const option of ask.options) lines.push(`${pad}${option.key}) ${option.text}${option.key === ask.recommended ? "  (recommended)" : ""}`);
  if (ask.reason && ask.recommended) lines.push(`${pad}Why ${ask.recommended}: ${ask.reason}`);
  if (question.defaultTaken) lines.push(`${pad}${question.defaultTaken.option ? `Using recommended: ${question.defaultTaken.option}` : "Going ahead without an answer"}`);
  return lines;
}

function answerHint(question: Question): string {
  return question.ask.options.length > 0 ? `${question.ask.options.map((option) => option.key).join("|")}|"text"` : `"text"`;
}

const DECISIONS_LISTED = 15;

/** `octoswarm blockers` under full autonomy: what was decided in the user's place, and operator items. */
function formatAutonomous(state: RunState, pending: readonly AnswerRequest[], live: boolean, options: { notes?: boolean }): string {
  const out: string[] = [`${state.runId}  ${state.status}${live ? "" : state.status === "running" ? " (not running)" : ""}`, "", "Full autonomy: nothing waits for you. The planner answers agents' questions and records why.", ""];
  const made = decisionsMade(state);
  if (made.length > 0) {
    out.push(`Decisions made (${made.length})`);
    for (const item of made.slice(0, DECISIONS_LISTED)) out.push(`  ${item.ref}  ${item.question}  -> ${item.choice}${item.reason ? `  (${item.reason})` : ""}`);
    if (made.length > DECISIONS_LISTED) out.push(`  ${made.length - DECISIONS_LISTED} more in decisions.md`);
    out.push("");
  }
  const deciding = openDecisions(state);
  const blocked = blockedTasks(state);
  if (deciding.length + blocked.length > 0) {
    out.push("Being decided by the planner (on its next pass)");
    for (const question of deciding) out.push(`  ${question.ref}  ${question.ask.question}`);
    for (const task of blocked) out.push(`  ${task.spec.id}  blocked: ${(task.reason ?? "").split("\n")[0]}`);
    out.push("");
  }
  if (state.operatorItems.length > 0) {
    out.push("Operator items (non-blocking; the run works around them)");
    for (const item of state.operatorItems) out.push(`  ${item.ref}  ${item.text}${item.source ? `  (${item.source})` : ""}`);
    out.push("");
  }
  if (pending.length > 0) {
    out.push(live ? "Answers being applied" : `Answers waiting for \`${PRODUCT_NAME} resume ${state.runId}\``);
    for (const request of pending) out.push(`  ${pendingLabel(request)}`);
    out.push("");
  }
  if (state.notes.length > 0) {
    if (options.notes) out.push("Notes", ...state.notes.map((note) => `  ${note.ref}  ${note.text}${note.source ? `  (${note.source})` : ""}`), "");
    else out.push(`${state.notes.length} ${state.notes.length === 1 ? "note" : "notes"} (--notes to list them)`, "");
  }
  if (made.length + deciding.length + blocked.length + state.operatorItems.length === 0) out.push("Nothing decided in your place yet.");
  out.push(`Override a decision: ${PRODUCT_NAME} answer <ref> "<text>"   Steer the run: ${PRODUCT_NAME} feedback "<text>"`);
  return `${out.join("\n").trimEnd()}\n`;
}

export function formatBlockers(state: RunState, pending: readonly AnswerRequest[], live: boolean, options: { notes?: boolean } = {}): string {
  if (state.autonomy === "full") return formatAutonomous(state, pending, live, options);
  const blocked = blockedTasks(state);
  const decisions = unansweredDecisions(state);
  const out: string[] = [`${state.runId}  ${state.status}${live ? "" : state.status === "running" ? " (not running)" : ""}`, ""];
  const noteLines = state.notes.map((note) => `  ${note.ref}  ${note.text}${note.source ? `  (${note.source})` : ""}`);
  if (blocked.length === 0 && decisions.length === 0 && pending.length === 0) {
    out.push("Nothing needs you.");
  }
  if (blocked.length > 0) {
    out.push("Blocked");
    for (const task of blocked) {
      out.push(`  ${task.spec.id}  ${task.spec.title}`);
      const note = blockedNote(state, task.spec.id);
      if (note) out.push(indent(note.content, "    | "));
      else if (task.reason) out.push(`    ${task.reason}`);
      for (const question of state.questions.filter((item) => item.taskId === task.spec.id && !item.answerId)) out.push(...decisionLines(state, question, "    "));
      out.push("");
    }
  }
  if (decisions.length > 0) {
    out.push("Decisions");
    for (const question of decisions) out.push(...decisionLines(state, question, "  "), "");
  }
  if (pending.length > 0) {
    out.push(live ? "Answers being applied" : `Answers waiting for \`${PRODUCT_NAME} resume ${state.runId}\``);
    for (const request of pending) out.push(`  ${pendingLabel(request)}`);
    out.push("");
  }
  if (noteLines.length > 0) {
    if (options.notes) out.push("Notes (no answer needed)", ...noteLines, "");
    else out.push(`${noteLines.length} ${noteLines.length === 1 ? "note" : "notes"}, no answer needed (--notes to list them)`, "");
  }
  if (blocked.length > 0) out.push(`Answer a blocked task: ${PRODUCT_NAME} answer ${blocked[0]?.spec.id} "<text>" [--requeue|--cancel]`);
  const first = decisions[0];
  if (first) out.push(`Answer a decision: ${PRODUCT_NAME} answer ${first.ref} ${answerHint(first)}`);
  return `${out.join("\n").trimEnd()}\n`;
}

/** Lines for `octoswarm status`. */
export function needsYouLines(state: RunState, pending: readonly AnswerRequest[]): string[] {
  if (state.autonomy === "full") {
    const made = decisionsMade(state).length;
    const lines = [`  autonomy: full, nothing waits for you${made > 0 ? `; ${made} ${made === 1 ? "decision" : "decisions"} made in your place (${PRODUCT_NAME} blockers)` : ""}`];
    for (const item of state.operatorItems) lines.push(`  OPERATOR ${item.ref} (non-blocking): ${item.text}`);
    for (const request of pending) lines.push(`  ANSWER waiting: ${pendingLabel(request)}`);
    return lines;
  }
  const blocked = blockedTasks(state);
  const decisions = openDecisions(state);
  const lines: string[] = [];
  if (blocked.length + decisions.length > 0) {
    const parts = [blocked.length > 0 ? `${blocked.length} blocked` : "", decisions.length > 0 ? `${decisions.length} ${decisions.length === 1 ? "decision" : "decisions"}` : ""].filter(Boolean);
    lines.push(`  needs you: ${parts.join(", ")}  (${PRODUCT_NAME} blockers)`);
  }
  for (const task of blocked) lines.push(`  BLOCKED ${task.spec.id}: ${(task.reason ?? "").split("\n")[0]}`);
  for (const question of decisions) {
    const recommended = optionText(question.ask, question.ask.recommended);
    lines.push(`  DECISION ${question.ref}: ${question.ask.question}${recommended ? `  (recommended ${recommended})` : ""}`);
  }
  if (state.notes.length > 0) lines.push(`  notes: ${state.notes.length} (no answer needed)`);
  for (const request of pending) lines.push(`  ANSWER waiting: ${pendingLabel(request)}`);
  for (const answer of state.answers) lines.push(`  answered ${answer.questionRef ?? answer.taskId}: ${answer.option ? `picked ${answer.option}` : answer.action}${answer.requested ? ` (asked ${answer.requested})` : ""}`);
  return lines;
}
