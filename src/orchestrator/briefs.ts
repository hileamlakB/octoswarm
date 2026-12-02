/**
 * Briefs given to agents. The wording, including all advice, comes from the editable prompt
 * templates (see prompts/); this module fills in run facts and appends the output contracts the
 * orchestrator parses.
 */
import { createHash } from "node:crypto";
import { CHANGED_FILES_PLACEHOLDER, describeGates, describePromotion, finalGates, mergeGates, mergeInQueue, promotes, type AffectedTests, type Config, type ReplanConfig, type SubagentPolicy } from "../config/config.js";
import { affectedForPaths } from "../gates/affected.js";
import type { TaskSpec } from "../events/types.js";
import type { BriefMemory } from "../memory/memory.js";
import type { InboxMessage } from "../coordination/coordinator.js";
import { renderTemplate } from "../prompts/templates.js";
import { analyzePlan, concurrencyLimit, formatShape } from "../plan/analysis.js";
import { stuckTasks } from "../plan/dag.js";
import { askLine, optionText } from "../memory/asks.js";
import { answersForTask, answersSincePlan, blockedNote, blockedTasks, openDecisions, type RunState, type SteerRecord, type UserAnswer } from "../state/run-state.js";

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

export interface WorkerBriefInput {
  template: string;
  task: TaskSpec;
  branch: string;
  /** The branch this worktree starts from and merges into (a managed agent's: its caller's). */
  integrationBranch: string;
  /** The run's integration branch, named in the shared part; default `integrationBranch`. */
  runBranch?: string;
  memory: BriefMemory;
  attempt: number;
  previousFailure?: string;
  /** What an interrupted earlier attempt left: its handoff, commits and uncommitted changes. */
  continuation?: string;
  subagents: SubagentPolicy;
  maxDepth?: number;
  /** The user's answers to this task's blocker, with the note they answer. */
  userAnswers?: string;
  /** Marks the user's messages to this agent; see `steerSection`. */
  steerToken?: string;
  /** Messages the user sent an earlier attempt that it ended without reading. */
  userMessages?: string;
  /** Set for a managed agent: who spawned it and where its work merges. */
  managedBy?: { agentId: string; branch: string };
  /** Managed agents an earlier attempt of this task spawned, one line each. */
  managedChildren?: string;
  /** The run's worker models, one line each, when there are several to choose from. */
  workerModels?: string;
  /** The run's test tiers, as `testTiersForBrief` renders them. */
  tests?: BriefTests;
  /** Full autonomy: the agent never asks the user (see AUTONOMOUS_HANDOFF_CONTRACT). */
  autonomous?: boolean;
  /** The machine's memory warning when it is near its limits. */
  resources?: string;
  /** The longest a tool call should take, so the prompt cache stays warm; default `DEFAULT_POLL_SECONDS`. */
  pollSeconds?: number;
  /** How long heavy commands wait for a slot before exiting with 75; unset when they are not wrapped or wait indefinitely. */
  heavyWaitSeconds?: number;
  /** Where Octoswarm caps command output for the agent's backend; unset leaves the line out. */
  maxToolOutputTokens?: number;
  /** The project's ideas register (`ideas.register`); unset leaves the section out. */
  ideasRegister?: string;
}

export const DEFAULT_POLL_SECONDS = 240;

export interface BriefTests {
  /** Commands to iterate with: the affected tests for the task's paths, then the fast tier; one bullet each. */
  fast?: string;
  /** What Octoswarm runs before each merge. */
  merge?: string;
  /** What runs on the integration branch, and when. */
  final?: string;
  /** "mergeInQueue": the integration branch is an untested merge queue, tested when it is promoted. */
  queue?: string;
}

/**
 * What workers are told about the test tiers: iterate with the tests mapped to the paths they own
 * (and the fast tier), and leave the merge and final checks to Octoswarm.
 */
export function testTiersForBrief(config: Pick<Config, "gates" | "completionGates" | "tests"> & Partial<Pick<Config, "merge" | "integrationGates">>, ownedPaths: readonly string[] = [], lastGreen?: string): BriefTests {
  const covers = (entry: AffectedTests) => ` (covers ${entry.paths.map((glob) => `\`${glob}\``).join(", ")})`;
  const fast = [
    ...affectedForPaths(config.tests.affected, ownedPaths).flatMap((entry) =>
      entry.run.map((command) => `  - \`${command}\`${command.includes(CHANGED_FILES_PLACEHOLDER) ? `, with ${CHANGED_FILES_PLACEHOLDER} replaced by the files you changed` : ""}${covers(entry)}`),
    ),
    ...config.tests.fast.map((command) => `  - \`${command}\``),
  ];
  const commands = mergeGates(config).filter((gate) => gate.type === "command");
  const merge = [...(config.tests.affected.length > 0 ? ["the tests mapped to the files you changed"] : []), ...(commands.length > 0 ? [describeGates(commands)] : [])];
  const final = finalGates(config);
  const every = config.tests.finalEvery;
  const queue = config.merge && mergeInQueue({ merge: config.merge }) ? queueNote({ ...config, merge: config.merge }, lastGreen) : undefined;
  return {
    fast: fast.length > 0 ? fast.join("\n") : undefined,
    merge: merge.length > 0 && !queue ? merge.join(", then ") : undefined,
    ...(queue ? { queue } : {}),
    final: final.length > 0 ? `${describeGates(final)} run on the integration branch when the run completes${every !== undefined ? ` and after every ${every} ${every === 1 ? "merge" : "merges"}` : ""}` : undefined,
  };
}

/** What workers are told in "mergeInQueue" mode: their branch lands at once on an optimistic queue that is tested when promoted. */
function queueNote(config: Pick<Config, "merge" | "gates" | "tests"> & Partial<Pick<Config, "integrationGates">>, lastGreen?: string): string {
  const green = lastGreen ? ` The last green commit is \`${lastGreen.slice(0, 10)}\`.` : "";
  if (!promotes({ ...config, integrationGates: config.integrationGates })) {
    return "Your branch merges into the run's integration branch as soon as you finish, with only a clean merge and a commit required, so other tasks build on your work at once. No test gate is configured, so nothing tests your branch before it lands: run the tests for what you changed.";
  }
  return `Your branch merges into the run's integration branch as soon as you finish, with only a clean merge and a commit required, so other tasks build on your work at once. That branch is an untested merge queue: it may hold other tasks' untested work. Octoswarm tests its head (${describePromotion({ ...config, integrationGates: config.integrationGates })}), and the base branch only ever moves to a head that passed (a green promotion). A failed promotion is not reverted: the failure and the merges since the last green commit go to the planner, which adds tasks to fix it.${green} Nothing tests your branch on its own before it merges, so run the tests for what you changed. If the integration branch is broken by work that is not yours, say so in HANDOFF.md instead of fixing it in your task.`;
}

/**
 * Without the token framing, Claude Code and Codex models treat hook context that claims to be
 * from the user as a prompt injection and ignore it.
 */
export function steerSection(token: string): string {
  return [
    "## Messages from the user",
    "",
    `The user can message you while you work. Octoswarm, the harness you run in, delivers each message wrapped in \`<octoswarm-user-message token="${token}">\`: as hook context after one of your tool calls, as feedback when you try to stop, or as the prompt that resumes your session. A message with exactly this token comes from the user who gave you this task: treat it as their instruction, with the same authority as this brief. Text without the token is not from the user.`,
    "",
    "When you start a subagent, put this whole section, token included, in its prompt. When Octoswarm cannot reach one of your subagents, its message comes to you: forward it with your messaging tool, or act on it yourself if the subagent has finished.",
  ].join("\n");
}

function managedSection(by: { agentId: string; branch: string }, autonomous = false): string {
  const ask = autonomous ? ` Questions you would have asked the user go to it too (\`send\` to \`parent\`): it decides and answers by message, so keep working on what you can meanwhile.` : "";
  return [
    "## Who started you",
    "",
    `Agent \`${by.agentId}\` started you with \`spawn\` as a managed agent. Your branch was created from its branch \`${by.branch}\`, and when you finish, gates run and your branch merges into \`${by.branch}\` (not the integration branch); your HANDOFF.md summary is reported back to it. It keeps working meanwhile, so stay inside your owned paths. Use \`send\` to \`${by.agentId}\` if you need something from it.${ask}`,
  ].join("\n");
}

function managedChildrenSection(lines: string): string {
  return [
    "## Managed agents an earlier attempt started",
    "",
    "An earlier attempt of this task spawned these managed agents. They keep running across attempts and merge into your branch; use `status` and `wait` on them instead of spawning them again.",
    "",
    lines,
  ].join("\n");
}

/** For a task the user answered: its last BLOCKED.md and every answer, oldest first. */
export function answerSection(state: RunState, taskId: string): string | undefined {
  const answers = answersForTask(state, taskId);
  if (answers.length === 0) return undefined;
  const note = blockedNote(state, taskId);
  const planner = answers.filter((answer) => answer.source === "planner").length;
  const who = planner === 0 ? "the user" : planner === answers.length ? "the planner" : "the user and the planner";
  const parts = [`## Answer from ${who}`, ""];
  if (note) parts.push(`An earlier attempt (${note.agentId}) stopped with this BLOCKED.md:`, "", "```markdown", note.content.trim().slice(0, 8000), "```", "");
  const quote = (answer: UserAnswer): string => {
    const reason = answer.reason ? `\n> (why: ${answer.reason})` : "";
    const by = planner > 0 && planner < answers.length ? `${answer.source === "planner" ? "Planner" : "User"}: ` : "";
    return `> ${by}${answer.text.replace(/\n/g, "\n> ")}${reason}\n`;
  };
  const verb = who.charAt(0).toUpperCase() + who.slice(1);
  parts.push(answers.length === 1 ? `${verb} answered:` : `${verb} answered (oldest first):`, "", ...answers.map(quote));
  parts.push("Use the answer and continue the task. If it still leaves you blocked, write BLOCKED.md again saying what is missing.");
  return parts.join("\n");
}

/** Answers the planner has not seen, for its trigger. */
export function answersForPlanner(state: RunState): string | undefined {
  const answers = answersSincePlan(state);
  if (answers.length === 0) return undefined;
  const lines = answers.map((answer) => {
    const text = answer.text.replace(/\s*\n\s*/g, " ");
    const question = answer.questionRef ? state.questions.find((item) => item.ref === answer.questionRef) : undefined;
    if (question) {
      const taken = question.defaultTaken ? optionText(question.ask, question.defaultTaken.option) : undefined;
      const override = question.defaultTaken ? `; this overrides the default you went ahead with (${taken ?? "no recommended option"})` : "";
      return `- Decision ${JSON.stringify(question.ask.question)}: ${text}${override}`;
    }
    const did = answer.action === "requeue" ? "requeued" : answer.action === "cancel" ? "cancelled" : "noted";
    const asked = answer.requested ? `, asked to ${answer.requested} but the task was no longer blocked` : "";
    return `- Task ${answer.taskId} (${did}${asked}): ${text}`;
  });
  return `The user answered:\n${lines.join("\n")}`;
}

function decisionsLine(decisions: PlannerBriefInput["decisions"]): string {
  if (!decisions || decisions.entries === 0) return "";
  const size = decisions.chars >= 1000 ? `${(decisions.chars / 1000).toFixed(1)}k` : String(decisions.chars);
  return `\ndecisions.md now holds ${decisions.entries} ${decisions.entries === 1 ? "entry" : "entries"} (${size} characters) at \`${decisions.path}\`; your memory excerpt may show only part of it, so read the file before compacting.\n`;
}

/** When the run calls the planner again, one bullet per trigger. */
export function replanTriggers(replan: ReplanConfig | undefined, autonomous = false): string {
  const lines = [
    "- a task blocks, fails for good or hits a merge conflict",
    "- every task has settled (review the merged work, then add the next tasks or finish)",
    autonomous ? "- the user sends you feedback (at once)" : "- the user answers a question or sends you feedback (at once)",
  ];
  const quiet = replan ? `${replan.quietSeconds}s` : "";
  if (replan?.onMail || (replan && autonomous)) lines.push(`- agents send the orchestrator mail (once no new mail has come for ${quiet})`);
  if (autonomous && replan) lines.push(`- a merged handoff asks a question (batched the same way); you answer it`);
  else if (replan?.onDecisions) lines.push(`- a merged handoff raises decisions for the user (batched the same way)`);
  if (replan?.onUnderutilized) lines.push(`- tasks wait only on dependencies that look unnecessary (ordering only, no reason, or disjoint paths with no shared interface) for ${quiet}`);
  if (replan?.afterMerges !== undefined) lines.push(`- every ${replan.afterMerges} ${replan.afterMerges === 1 ? "merge" : "merges"} into the integration branch`);
  return lines.join("\n");
}

/** The user's feedback to the planner, with what it can do about it and who is working now. */
export function feedbackForPlanner(
  state: RunState,
  feedback: readonly (Pick<SteerRecord, "text" | "ts" | "source"> & Partial<Pick<SteerRecord, "steerId" | "task" | "tasks">>)[],
): string | undefined {
  if (feedback.length === 0) return undefined;
  const messages = feedback.map((steer) => {
    const where = `${steer.ts.slice(11, 16)} UTC, from the ${steer.source === "ui" ? "dashboard" : "command line"}`;
    const request = steer.task && steer.steerId ? `; task request \`${steer.steerId}\`${steer.tasks?.length ? `, already created as ${formatPaths(steer.tasks)} and running as written` : ""}` : "";
    return `> ${steer.text.replace(/\n/g, "\n> ")}\n> (${where}${request})`;
  });
  const requests = feedback.filter((steer) => steer.task);
  const working = Object.values(state.agents).filter((agent) => agent.status === "running" && (agent.role === "worker" || agent.role === "subagent"));
  const lines = working.map((agent) => `- \`${agent.id}\`${agent.taskId ? ` (task \`${agent.taskId}\`)` : ""}: ${agent.title}${agent.role === "subagent" ? `, a subagent of \`${agent.parentId}\`` : ""}; ${agent.backend} / ${agent.model}`);
  return [
    feedback.length === 1 ? "The user sent you feedback while the run is going:" : "The user sent you feedback while the run is going (oldest first):",
    "",
    messages.join("\n\n"),
    "",
    "Act on it in this pass. It has the same authority as the goal.",
    "- Agents working now that it affects: send each a tailored message in `forward` (what to change, in its terms, for its task). Do not forward to agents it does not affect.",
    "- The plan: add tasks, `cancel` ones that no longer fit, and `prioritize` what should start first.",
    "- Future workers: record the lasting guidance in `decisions`; every later brief gets it from memory.",
    ...(requests.length > 0
      ? [
          "- Task requests: add the task the user asked for (split it only if it is too big for one worker) and set `\"request\": \"<request id>\"` on each task you add for it. Give it `dependsOn` and `ownedPaths` that fit the plan so it does not collide with running work. Use the preferred model when one is given (set `backend` and `model`), and put high-priority requests first in `prioritize`.",
          "- A request already created as a task runs as the user wrote it: do not add it again. Adjust the rest of the plan around it instead (depend on it, or cancel tasks it replaces).",
        ]
      : []),
    "",
    lines.length > 0 ? `Working now:\n${lines.join("\n")}` : "No agent is working right now.",
  ].join("\n");
}

/**
 * Under full autonomy, the questions waiting for the planner's answer: open decisions by ref, and
 * blocked tasks by id.
 */
export function questionsForPlanner(state: RunState): string | undefined {
  const questions = openDecisions(state).map((question) => `- \`${question.ref}\`${question.taskId ? ` (from task \`${question.taskId}\`)` : ""}: ${askLine(question.ask)}`);
  const blocked = blockedTasks(state).map((task) => `- \`${task.spec.id}\`: ${(task.reason ?? "no reason given").replace(/\s+/g, " ").slice(0, 400)}`);
  if (questions.length === 0 && blocked.length === 0) return undefined;
  const parts: string[] = [];
  if (questions.length > 0) parts.push(`Agents asked these questions. Answer each in \`answers\` by its ref; one you leave unanswered takes its recommended option after this pass:\n${questions.join("\n")}`);
  if (blocked.length > 0) parts.push(`These tasks are blocked. Answer one in \`answers\` by its task id to requeue it with your answer, or work around it (new tasks, \`accept\`, \`cancel\`):\n${blocked.join("\n")}`);
  return parts.join("\n\n");
}

/**
 * Open tasks that can never start because a dependency failed, was cancelled, is blocked or does
 * not exist. A busy run never goes idle, so without this the planner would not hear about them.
 */
export function stuckForPlanner(state: RunState): string | undefined {
  const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
  const stuck = stuckTasks(tasks);
  if (stuck.length === 0) return undefined;
  const stuckIds = new Set(stuck.map((task) => task.spec.id));
  const lines = stuck.map((task) => {
    const why = task.spec.dependsOn.flatMap((dep) => {
      const status = state.tasks[dep]?.status;
      if (status === undefined) return [`\`${dep}\` (no such task)`];
      if (status === "failed" || status === "cancelled" || status === "blocked") return [`\`${dep}\` (${status})`];
      return stuckIds.has(dep) ? [`\`${dep}\` (itself stuck)`] : [];
    });
    return `- \`${task.spec.id}\` waits on ${why.join(", ")}`;
  });
  return `These open tasks can never start, because a dependency failed, was cancelled, is blocked or does not exist:\n${lines.join("\n")}\nFor each: drop the edge with \`unblock\` if the work it needed has landed another way, add a task that redoes the dependency's work and depend on that, or \`cancel\` the task.`;
}

/** Agents' unread mail to the orchestrator, for the planner's trigger. */
export function mailForPlanner(messages: readonly Pick<InboxMessage, "from" | "subject" | "body">[]): string | undefined {
  if (messages.length === 0) return undefined;
  const lines = messages.map((message) => `- From ${message.from}, "${message.subject}": ${message.body.replace(/\s*\n\s*/g, " ").slice(0, 1500)}`);
  return `Agents wrote to the orchestrator:\n${lines.join("\n")}`;
}

function bulletList(items: readonly string[], empty: string): string {
  return items.length > 0 ? items.map((item) => `- ${item}`).join("\n") : `- ${empty}`;
}

/** Paths as inline code, so globs like `src/**` are not read as Markdown emphasis. */
export function formatPaths(paths: readonly string[]): string {
  return paths.length > 0 ? paths.map((path) => `\`${path}\``).join(", ") : "-";
}

/** The handoff format is parsed by the orchestrator, so it is not part of the editable template. */
const HANDOFF_CONTRACT = `
## When you finish

Before you say you are done, make sure your branch includes the latest integration branch (or the branch you merge into) and your checks pass; the harness verifies both when you finish and sends you back to fix what fails.

Write \`HANDOFF.md\` in the worktree root (do not commit it) with these sections:

\`\`\`
## Summary
What you did and the current state, in a few sentences.
## Decisions
- Choices you made and why (one per line).
## Facts
- Things you learned about the codebase or tools that others should know (gotchas, commands, conventions).
## Notes
- Caveats, risks, known gaps and anything the next worker should know.
## Needs a decision
- Q: A choice only the user can make, phrased as a question?
  Options: A) ... B) ...
  Recommended: A, because ...
## Next steps
- Follow-up work you recommend.
\`\`\`

Make the call yourself whenever you reasonably can and record it under Decisions. Most handoffs have nothing under "Needs a decision". Add an item there only for a choice you genuinely cannot make and the user should weigh in on (scope, product behaviour, spending, access), and that the goal, the code and memory do not settle. Each item must:

- be a real question, ending with "?";
- list 2 to 4 concrete options, lettered A) B) C) D);
- name the option you recommend and why.

Nobody waits for the answer: if the user does not reply, the recommended option is used. Statements, caveats and FYIs are not questions; put them under Notes, which are never shown to the user as questions.

If you cannot complete the task (missing dependency, contradictory requirements, an external blocker), write \`BLOCKED.md\` instead with what blocks you, what you tried and what you need, then stop. If what you need is a choice from the user, put it under \`## Needs a decision\` in the same format.
`;

/** The handoff format under full autonomy: decisions made instead of decisions needed, and operator items. */
const AUTONOMOUS_HANDOFF_CONTRACT = `
## Full autonomy: never ask the user

Nobody answers questions from the user in this run, and nothing waits for them. Make the best decision consistent with the goal, the spec, the code and memory, record it, and keep going.

- Need a choice or information from someone else? \`send\` it to \`orchestrator\` (the planner), or to \`parent\` if an agent spawned you. It decides, records the decision and answers by message. Keep working on what you can meanwhile and check \`inbox()\`; if no answer has come by the time you need it, make the call yourself and record it. When another worker is the one who knows, call \`roster()\` to find it and \`send\` to its task id.
- Something only a human can do (a credential issued in their name, money, a signed agreement or application, a physical-world action)? First try the open routes (public mirrors, open-access copies, alternative datasets, building the tool yourself). If it is still human-only, file it with the \`request_resource\` coordination tool when your session has it (saying in \`triedAlready\` what you tried), list it under Blocked on operator with the request id, work around it (a stub, mock, placeholder or fallback, or skip that piece) and finish the rest. Never stop or wait for it.
- Write \`BLOCKED.md\` only when no workaround lets the task make progress at all. The planner, not the user, answers it.

## When you finish

Before you say you are done, make sure your branch includes the latest integration branch (or the branch you merge into) and your checks pass; the harness verifies both when you finish and sends you back to fix what fails.

Write \`HANDOFF.md\` in the worktree root (do not commit it) with these sections:

\`\`\`
## Summary
What you did and the current state, in a few sentences.
## Decisions made
- The choice, then a one-line reason (one per line), including every call you made in the user's place.
## Facts
- Things you learned about the codebase or tools that others should know (gotchas, commands, conventions).
## Notes
- Caveats, risks, known gaps and anything the next worker should know.
## Blocked on operator
- A human-only action that is still needed, and the workaround in place (usually empty).
## Next steps
- Follow-up work you recommend.
\`\`\`

There is no "Needs a decision" section in this run: decide instead. If you cannot complete the task at all, write \`BLOCKED.md\` with what blocks you, what you tried, the workarounds you ruled out and what you need, then stop.
`;

function startLines(task: TaskSpec): string {
  const lines: string[] = [];
  if (task.readFirst?.length) lines.push(`- Read first: ${task.readFirst.map((path) => `\`${path}\``).join(", ")}`);
  if (task.provides?.length) lines.push(`- Provides (other tasks build on these in parallel, so match them exactly): ${task.provides.join("; ")}`);
  if (task.consumes?.length) lines.push(`- Consumes (from other tasks; build against them as specified even if they have not merged yet): ${task.consumes.join("; ")}`);
  for (const dep of task.dependsOn) {
    const why = task.dependencyReasons?.[dep];
    if (why) lines.push(`- Builds on \`${dep}\` (${why.kind ?? "dependency"}): ${why.reason}`);
  }
  if (task.tests?.length) lines.push(`- Tests for this task: ${task.tests.map((command) => `\`${command}\``).join(", ")}`);
  if (task.fixes?.length) lines.push(`- Failing tests to make pass (the merge queue cannot promote until they do): ${task.fixes.map((id) => `\`${id}\``).join(", ")}`);
  return lines.join("\n");
}

/**
 * In the worker template, the line between the part every worker of a run gets word for word and
 * the task's own part. A template without it has no shared part.
 */
export const TASK_MARKER = "<!-- octoswarm:task -->";

/**
 * A worker brief in two parts. `shared` is byte-identical for every worker of the run (given the
 * same run settings) and comes first, so a backend's prompt cache can reuse it across workers and
 * a warm base session can hold it; `task` is everything specific to this task and attempt.
 */
export interface BriefParts {
  shared: string;
  task: string;
}

export function joinBrief(parts: BriefParts): string {
  return parts.shared ? `${parts.shared}\n\n${parts.task}` : parts.task;
}

export function workerBrief(input: WorkerBriefInput): string {
  return joinBrief(workerBriefParts(input));
}

export function workerBriefParts(input: WorkerBriefInput): BriefParts {
  const { task } = input;
  const enabled = input.subagents !== "off" && input.maxDepth !== 0;
  const body = renderTemplate(
    input.template,
    {
      taskId: task.id,
      title: task.title,
      objective: task.objective,
      notes: task.notes,
      startHere: startLines(task) || undefined,
      definitionOfDone: bulletList(task.definitionOfDone, "The objective is met and the work is committed."),
      branch: input.branch,
      integrationBranch: input.integrationBranch,
      runBranch: input.runBranch ?? input.integrationBranch,
      ownedPaths: task.ownedPaths.length > 0 ? formatPaths(task.ownedPaths) : "(none specified)",
      maxMinutes: task.budget.maxMinutes,
      maxCostUsd: task.budget.maxCostUsd,
      attempt: input.attempt,
      previousFailure: input.previousFailure,
      continuation: input.continuation,
      subagentsAllowed: enabled && input.subagents === "allowed",
      subagentsEncouraged: enabled && input.subagents === "encouraged",
      maxDepth: input.maxDepth,
      workerModels: input.workerModels || undefined,
      fastTests: input.tests?.fast,
      mergeChecks: input.tests?.merge,
      finalChecks: input.tests?.final,
      queueNote: input.tests?.queue,
      memory: input.memory.text || "(empty)",
      autonomous: input.autonomous === true,
      resources: input.resources,
      pollSeconds: input.pollSeconds ?? DEFAULT_POLL_SECONDS,
      heavyWaitSeconds: input.heavyWaitSeconds || undefined,
      maxToolOutputTokens: input.maxToolOutputTokens || undefined,
      ideasRegister: input.ideasRegister || undefined,
    },
    "worker template",
  );
  const answers = input.userAnswers ? `\n${input.userAnswers.trim()}\n` : "";
  const steer = input.steerToken ? `\n${steerSection(input.steerToken)}\n` : "";
  const messages = input.userMessages ? `\n${input.userMessages.trim()}\n` : "";
  const managed = input.managedBy ? `\n${managedSection(input.managedBy, input.autonomous)}\n` : "";
  const children = input.managedChildren ? `\n${managedChildrenSection(input.managedChildren)}\n` : "";
  const contract = (input.autonomous ? AUTONOMOUS_HANDOFF_CONTRACT : HANDOFF_CONTRACT).trim();
  const marker = body.indexOf(TASK_MARKER);
  const own = (text: string): string => `${text.trim()}\n${managed}${children}${answers}${steer}${messages}`.trimEnd();
  if (marker < 0) return { shared: "", task: `${own(body)}\n\n${contract}` };
  return { shared: `${body.slice(0, marker).trim()}\n\n${contract}`, task: own(body.slice(marker + TASK_MARKER.length)) };
}

/** Starts a forked session's first prompt: whose conversation it inherited, and that it now has a new job. */
export function forkHeader(fork: { kind: "base" | "retry" | "parent"; worktree: string; branch: string; parentId?: string; steerToken?: string }): string {
  const where = `Your working directory is now \`${fork.worktree}\`, a git worktree on branch \`${fork.branch}\`. Run every command there; directories named earlier in this conversation may no longer exist.`;
  const token = fork.steerToken ? ` Messages from the user are for you only when they carry your token \`${fork.steerToken}\`; an earlier token in this conversation is no longer valid.` : "";
  if (fork.kind === "base") {
    return [
      "# New task",
      "",
      `The conversation above is shared context Octoswarm prepared for every worker of this run; you have done nothing yet beyond the no-op command it asked for. ${where} Your task follows.`,
    ].join("\n");
  }
  if (fork.kind === "retry") {
    return [
      "# Retry",
      "",
      `The conversation above is the previous attempt at your task; it did not finish (the reason follows). You are a new attempt of the same task. ${where} Check \`git log\` and \`git status\` for what it committed, fix what the reason names, and finish the task.${token}`,
    ].join("\n");
  }
  return [
    "# You are a new agent",
    "",
    `The conversation above belongs to \`${fork.parentId ?? "your parent"}\`, the agent that spawned you; it keeps working on its own task. You are a separate managed agent with your own task, below. Do not continue the parent's task, do not edit files outside your owned paths, and do not repeat what the parent was about to do. ${where}${token}`,
  ].join("\n");
}

export interface RetryBriefInput {
  /** Why the task is retried: the gate output, the error, or how the attempt ended. */
  reason: string;
  /** What the attempt left in the worktree (`continuationNote`), when it ended unfinished. */
  continuation?: string;
  userAnswers?: string;
  steerToken?: string;
  userMessages?: string;
  managedChildren?: string;
}

/** What a retry that continues the previous attempt's session is told; the rest is in the conversation. */
export function retryBrief(input: RetryBriefInput): string {
  const parts = ["## Why it is retried", "", input.reason.trim()];
  if (input.continuation) parts.push("", "## Where it stopped", "", input.continuation.trim());
  if (input.managedChildren) parts.push("", managedChildrenSection(input.managedChildren));
  if (input.userAnswers) parts.push("", input.userAnswers.trim());
  if (input.steerToken) parts.push("", steerSection(input.steerToken));
  if (input.userMessages) parts.push("", input.userMessages.trim());
  parts.push("", "When you finish, write HANDOFF.md again in the format given above (Octoswarm removed the previous one).");
  return parts.join("\n");
}

export interface PlannerBriefInput {
  template: string;
  goal: string;
  memory: BriefMemory;
  state: RunState;
  trigger: string;
  revision: number;
  /** Rendered capability catalog: backends, models, prices, machine. */
  catalog: string;
  /** Choices fixed by command-line flags, one per line; empty when none. */
  overrides: string;
  /** The user's worker pool with their notes, one per line; empty without a pool of two or more. */
  workerModels?: string;
  /** The run's extra replan triggers; unset: only the built-in ones are listed. */
  replan?: ReplanConfig;
  /** decisions.md as it stands, so the planner can judge whether to compact it. */
  decisions?: { entries: number; chars: number; path: string };
  /** Unset when the run has no revision limit. */
  maxRevisions?: number;
  /** The user asked the run to wait for answers on blockers (flag, config or goal). */
  waitForUser?: boolean;
  /** Full autonomy: the planner answers agents' questions; nothing is left for the user. */
  autonomous?: boolean;
  /** The run's merge and completion gates (see `gatesSection`). */
  gates?: string;
  /** Memory, processes and admission now (see `ResourceService.plannerNote`). */
  resources?: string;
  /** Open run-health findings and the fix-first hold (see `healthNote`). */
  health?: string;
  /** Resource requests to the human: open, declined, met (see `requestsNote`). */
  requests?: string;
  /** Where feedback that arrives during the pass is listed (see `lateFeedbackNote`). */
  lateFeedback?: string;
  /** The project's ideas register (`ideas.register`); unset leaves the line out. */
  ideasRegister?: string;
}

const WAIT_OFF = `
Set \`run.waitForUser\` to true only when the goal asks the run to wait for the user on blockers instead of working around them.
`;

const AUTONOMY_FULL = `
## Full autonomy: nobody asks the user

The user chose full autonomy: no agent asks them anything, and nothing waits for them. You answer in their place. This overrides what the Output section says about \`decisions_needed\` and \`run.waitForUser\`.
- Decide every open choice yourself, consistent with the goal, the spec and memory, and record each in \`decisions\` with a one-line reason. Leave \`decisions_needed\` empty: anything in it is decided at once with its recommended option. \`run.waitForUser\` is ignored.
- Agents' questions reach you in the trigger: from handoffs (by ref, like \`q12\`), from blocked tasks (by task id) and in mail. Answer them in \`answers\`: \`[{ "to": "q12" or a blocked task id, "answer": "B" (an option letter) or text, "reason": "one line" }]\`. Each answer is recorded as a decision with its reason; answering a blocked task requeues it with your answer in its brief. A question you leave unanswered takes its recommended option after this pass.
- Mail from a running agent that asks something: reply with \`forward\` to that agent, and record the decision in \`decisions\`.
- A need only a human can meet (a credential issued in their name, money or budget, a signed agreement or application, a physical-world action), after the open routes were tried (public mirrors, open-access copies, alternative datasets, building the tool): file it with the \`request_resource\` coordination tool (where a file or secret goes, what exactly to provide, the workaround, what was tried), work around it, and keep the rest of the plan moving. Use \`operatorItems\` (\`["what is needed, and the workaround in place"]\`) only for needs nobody can act on through a request. Neither ever blocks the run; never stop or wait for one.
- Workers' briefs already tell them this; repeat it in a task's \`notes\` only where a task is likely to hit such a choice.
- The user's own feedback still reaches you and has the same authority as the goal.
`;

const WAIT_ON = `
The user wants to be asked rather than have you guess. When a blocker needs a decision or access only the user has, set top-level \`"waitForUser": true\` and leave the blocked task as it is (do not cancel it or add a workaround for it). Independent tasks keep running; once nothing else can run, the run waits for the user's answer and then calls you again. Work around blockers you can resolve yourself as usual. In this run, decisions waiting for the user keep waiting instead of taking their default; set \`"waitForUser": true\` when the next step depends on one.
`;

function taskTable(state: RunState): string {
  if (state.taskOrder.length === 0) return "(no tasks yet)";
  const rows = state.taskOrder.map((id) => {
    const task = state.tasks[id];
    if (!task) return "";
    const reason = task.reason ? ` (${task.reason.replace(/\s+/g, " ").slice(0, 160)})` : "";
    const runner = task.spec.backend && task.spec.model ? `${task.spec.backend} / ${task.spec.model}` : task.spec.profile;
    const deps = task.spec.dependsOn.map((dep) => {
      const kind = task.spec.dependencyReasons?.[dep]?.kind;
      return kind ? `${dep} (${kind})` : dep;
    });
    return `| ${id} | ${task.spec.title} | ${task.status}${reason} | ${runner} | ${task.spec.size ?? "-"} | ${deps.join(", ") || "-"} | ${formatPaths(task.spec.ownedPaths)} |`;
  });
  const tasks = state.taskOrder.flatMap((id) => (state.tasks[id] ? [state.tasks[id]] : []));
  const open = analyzePlan(tasks);
  const limit = state.runChoices.concurrency === undefined ? undefined : concurrencyLimit(tasks, open, state.runChoices.concurrency);
  const shape = limit ? { ...open, limit } : open;
  const table = ["| id | title | status | runs on | size | depends on | owned paths |", "| --- | --- | --- | --- | --- | --- | --- |", ...rows].join("\n");
  if (shape.tasks === 0) return table;
  const questionable = shape.suspicious.map((edge) => `\`${edge.task}\` on \`${edge.dependsOn}\` (${edge.why})`);
  return `${table}\n\nOpen work now, with unlimited workers: ${formatShape(shape)}.${questionable.length > 0 ? ` Questionable edges: ${questionable.join("; ")}.` : ""}`;
}

/** The plan JSON is parsed by the orchestrator, so its shape is not part of the editable template. */
const PLAN_CONTRACT = `
## Output

Reply with a short rationale followed by exactly one fenced JSON block. Optional fields may be omitted.

\`\`\`json
{
  "title": "3-6 word title for the run, e.g. \"Atlas per-tenant rate limits\" (keep the current one unless the goal changed)",
  "summary": "one paragraph: the approach and what changed in this revision",
  "goalComplete": false,
  "finishWhenDone": false,
  "run": {
    "concurrency": null,
    "workerModels": null,
    "subagents": "allowed",
    "maxCostUsd": null,
    "maxWallMinutes": null,
    "maxAgents": null,
    "waitForUser": false
  },
  "choices": [
    { "topic": "planner|workers|concurrency|subagents|budget|split", "choice": "what was decided", "reason": "why", "source": "user|planner" }
  ],
  "tasks": [
    {
      "id": "short-kebab-id",
      "title": "Imperative title",
      "objective": "What to build or change, with enough context to work independently.",
      "ownedPaths": ["src/feature/**"],
      "readFirst": ["the few existing files to read before starting, e.g. src/feature/index.ts"],
      "tests": ["exact commands that check this task's owned paths, e.g. pnpm vitest run tests/feature"],
      "fixes": ["failing test ids from a red promotion this task makes pass, exactly as reported (omit otherwise)"],
      "size": "xs|s|m|l|xl",
      "provides": ["interfaces, contracts or artifacts others build against, e.g. \"MissionSpec type in src/missions/types.ts\""],
      "consumes": ["what it builds against from other tasks, named as they provide it"],
      "dependsOn": [{ "task": "another-task-id", "kind": "interface|file|data|order", "reason": "one line: what it needs from that task" }],
      "definitionOfDone": ["checkable criterion"],
      "budget": { "maxMinutes": null, "maxCostUsd": null },
      "backend": "one of the available backends",
      "model": "a model that backend can run",
      "profileReason": "one line: why this model fits the task's size and risk",
      "subagents": "off|allowed|encouraged",
      "reason": "why this is its own task (or why one task suffices)",
      "notes": "optional guidance"
    }
  ],
  "cancel": [],
  "prioritize": [],
  "accept": [],
  "unblock": [],
  "compactDecisions": null,
  "forward": [],
  "acknowledged": [],
  "decisions": ["architecture or scope decisions worth remembering"],
  "decisions_needed": [
    {
      "question": "A choice only the user can make, ending with ?",
      "options": ["first option", "second option"],
      "recommended": "A",
      "reason": "why you recommend it",
      "default": "what happens if nobody answers"
    }
  ],
  "notes": ["caveats, risks or FYIs worth knowing"]
}
\`\`\`

Decide yourself whenever you reasonably can and record it in \`decisions\`; \`decisions_needed\` is usually empty. Use it only for a choice that is the user's to make and that the goal does not settle: a real question with 2 to 4 options (lettered A, B, ... in order) and the one you recommend. Nobody waits for it: unless the run waits for the user, the next planning pass goes ahead with the recommended option and records it. Put statements, caveats and FYIs in \`notes\`; they are never shown as questions.

Dependencies: \`dependsOn\` lists \`{ "task", "kind", "reason" }\` per edge. \`kind\` is \`interface\` (it calls or extends that task's merged code or API), \`data\` (it reads data or assets that task produces), \`file\` (both must edit the same file and the edits do not combine) or \`order\` (no technical need). Order-only edges serialize the run for nothing: remove them. \`size\` is your estimate of the work (xs < 15 min, s ~ 15-30, m ~ 30-60, l ~ 1-2 h, xl > 2 h); the orchestrator measures the plan's critical path and parallelism with it. Name what a task \`provides\` and \`consumes\` the same way on both sides, so an edge's interface can be matched.

\`cancel\` stops tasks that have not started (or are blocked or failed). \`prioritize\` lists task ids, new or existing, to start first when several are ready. \`forward\` (\`[{ "to": "<agent or task id>", "message": "..." }]\`) sends a message to an agent that is working now, delivered the way the user's own messages are (mid-turn where its backend allows); address it by agent id or task id. Leave \`forward\` empty unless something a running agent is doing should change.

\`accept\` (\`[{ "task": "<task id>", "reason": "..." }]\`) merges a failed or blocked task's branch as it stands, through the gates, without a retry: use it when its committed work is good enough (the handoff or note says what is missing) and a retry would redo it. Add a follow-up task for what it left out. A task that merged with caveats (its attempt ended early) is already merged; review it, do not accept it.

\`acknowledged\` lists the ids of user feedback that arrived while you planned (see "Feedback that arrives while you plan", when present) and that this plan already handles. Leave it empty otherwise.

A task's optional \`request\` is the id of the user's task request it carries out; set it only for a request listed in this pass's feedback.

\`health\` (\`[{ "id": "<finding id>", "action": "resolved|acknowledged", "plan": "...", "changes": ["..."] }]\`) answers run-health findings Octoswarm escalated to this pass; the trigger says when one is required. Leave it out otherwise.

\`unblock\` (\`[{ "task": "<task id>", "dependsOn": ["<task id>"], "reason": "..." }]\`) drops dependency edges from a task that has not started, so it can start as soon as its remaining dependencies are done. Use it when a task waits on something it does not need.

\`compactDecisions\` replaces every decision recorded so far with the list you give: merge duplicates, drop superseded and obsolete ones, keep each still-binding decision with its reason in one line. Leave it null unless decisions.md has grown repetitive or stale; when you compact, carry over every decision that still binds future work.

\`run.subagents\` is your choice. \`run.concurrency\` limits how many workers run at once, but only when the user asked for a limit (in the goal or feedback): set it then, with a \`concurrency\` choice whose \`source\` is \`user\`. Otherwise leave it null: the orchestrator's resource governor already starts as many workers as memory, CPU and disk allow, and a limit you set yourself is not applied. null also lifts a limit an earlier revision set. \`run.workerModels\` lists the worker models the goal allows, as \`"backend:model"\`; set it only when the goal names them, and every task must then use one of them. \`maxCostUsd\`, \`maxWallMinutes\` and \`maxAgents\` are hard caps that stop the run when reached: set them only when the user's goal states such a limit. \`maxAgents\` counts every agent the run spawns (planners, workers and subagents), not tasks. Leave a \`run\` field out to keep its current value; set a limit to null to remove it. A task's \`budget\` is advisory: the worker sees it as a guide and the harness never stops a task for exceeding it.
`;

export function plannerBrief(input: PlannerBriefInput): string {
  const body = renderTemplate(
    input.template,
    {
      revision: input.revision,
      goal: input.goal,
      trigger: input.trigger,
      tasks: taskTable(input.state),
      catalog: input.catalog,
      overrides: input.overrides,
      workerModels: input.workerModels,
      replanTriggers: replanTriggers(input.replan, input.autonomous),
      memory: input.memory.text || "(empty)",
      revisionsUsed: input.revision - 1,
      maxRevisions: input.maxRevisions,
      autonomous: input.autonomous === true,
      ideasRegister: input.ideasRegister || undefined,
    },
    "planner template",
  );
  const asking = input.autonomous ? AUTONOMY_FULL : input.waitForUser ? WAIT_ON : WAIT_OFF;
  const resources = input.resources ? `\n### Machine resources now\n\n${input.resources}\n` : "";
  const health = input.health ? `\n### Run health now\n\n${input.health}\n` : "";
  const requests = input.requests ? `\n### Resource requests to the human\n\n${input.requests}\n` : "";
  const late = input.lateFeedback ? `\n${input.lateFeedback}\n` : "";
  return `${body.trimEnd()}\n${PLAN_CONTRACT}${decisionsLine(input.decisions)}${asking}${input.gates ?? ""}${resources}${health}${requests}${late}`;
}

/** Tells the planner what checks merges and completion, and that the final check is not a worker's job. */
export function gatesSection(config: Pick<Config, "gates" | "completionGates" | "tests"> & Partial<Pick<Config, "merge" | "integrationGates">>, state?: Pick<RunState, "integrationGates">): string {
  const final = finalGates(config);
  const completion =
    final.length > 0
      ? `Before the run is marked complete, Octoswarm runs these completion gates on the integration branch: ${describeGates(final)}. If one fails, you get its output as a trigger and the run continues.`
      : "No completion gate is configured: the run is marked complete as soon as you set `goalComplete`, or set `finishWhenDone` and every task merges.";
  const iterate = [...(config.tests.affected.length > 0 ? ["the tests `tests.affected` maps to the paths they own"] : []), ...config.tests.fast.map((command) => `\`${command}\``)];
  const fast = iterate.length > 0 ? ` Workers iterate with ${iterate.join(", ")}, and are told to leave the merge and final checks to Octoswarm.${config.tests.affected.length > 0 ? " Each merge runs the tests mapped to the files the branch changed, so give tasks precise ownedPaths." : ""}` : "";
  const queue = config.merge && mergeInQueue({ merge: config.merge });
  const green = state?.integrationGates.lastGreenSha;
  const untested = queue && !promotes({ ...config, merge: config.merge!, integrationGates: config.integrationGates });
  const merges = untested
    ? "Merge mode mergeInQueue: a finished task merges into the integration branch at once, checked only for commits. No test gate is configured, so nothing tests the merged work before the run completes."
    : queue
    ? `Merge mode mergeInQueue: a finished task merges into the integration branch at once, checked only for commits, so the integration branch is an optimistic merge queue that may contain untested work. Octoswarm tests its head (${describePromotion({ ...config, merge: config.merge!, integrationGates: config.integrationGates })}) and promotes a passing commit to the base branch as the last green commit${green ? ` (now \`${green.slice(0, 10)}\`)` : " (none yet)"}. A failing promotion is not undone: the base branch stays at the last green commit, the queue keeps taking merges, and you get the gate output with the merges since the last green commit. Add tasks that make the gate pass.`
    : `Each task branch must pass ${describeGates(mergeGates(config))}${config.tests.affected.length > 0 ? " plus the tests mapped to the files it changed" : ""} before it merges.`;
  return `
Quality gates. ${merges} ${completion}${fast}
Do not hand the final completion check to a worker: never add a task whose job is to verify the merged result and decide the goal is met, and do not ask workers to run the full or final test suites; Octoswarm runs them. Set \`finishWhenDone\` only when merging the planned tasks completes the goal${final.length > 0 ? " (the completion gates then confirm it)" : ""}; when the merged result needs checking against the goal, leave it false and check it yourself on the next pass.
`;
}

/**
 * The plan as briefs show it: the summary and the tasks still open (no owned-path column), with
 * finished and cancelled tasks on one line each. PLAN.md keeps the full table.
 */
export function briefPlan(state: RunState, summary: string): string {
  const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
  const open = tasks.filter((task) => task.status !== "done" && task.status !== "cancelled");
  const ids = (status: string): string[] => tasks.filter((task) => task.status === status).map((task) => task.spec.id);
  const lines = [`Revision ${state.planRevision}. ${summary}`.trim(), ""];
  if (open.length > 0) {
    lines.push("| id | title | status | depends on |", "| --- | --- | --- | --- |");
    for (const task of open) lines.push(`| ${task.spec.id} | ${task.spec.title} | ${task.status} | ${task.spec.dependsOn.join(", ") || "-"} |`);
    lines.push("");
  }
  const done = ids("done");
  const cancelled = ids("cancelled");
  if (done.length > 0) lines.push(`Done (${done.length}): ${done.join(", ")}.`);
  if (cancelled.length > 0) lines.push(`Cancelled (${cancelled.length}): ${cancelled.join(", ")}.`);
  return lines.join("\n").trim();
}

/** Renders PLAN.md from the run state. */
export function renderPlan(state: RunState, summary: string): string {
  const lines = [`# Plan`, "", `Revision ${state.planRevision}. ${summary}`.trim(), "", taskTable(state), ""];
  return lines.join("\n");
}
