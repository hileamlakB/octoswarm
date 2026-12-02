import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentOutcome } from "./agent-runner.js";
import type { RunContext } from "./context.js";
import { changedFiles, commitCount, commitLeftovers, diffStat, git, GitError, headSha, isAncestor, isClean, mergeBranch, type MergeResult } from "../git/git.js";
import { gatePassKey, type RunState } from "../state/run-state.js";
import { nextEscalation, runnerText } from "./escalation.js";
import { checkGates, gateStage, mergeChecks, type CheckedGate } from "./gating.js";
import { mergeBatcher, type Verdict } from "./batching.js";
import { mergeInQueue, type GateConfig } from "../config/config.js";
import { logger } from "../log.js";
import { parseHandoff } from "../memory/memory.js";
import { derivedChangedOnBothSides, resolveDerivedConflicts } from "../git/merge-rules.js";
import { closeConflictRetry, mergeChainExhausted, regenerateDerived, startConflictRetry } from "./conflicts.js";

export const HANDOFF_FILE = "HANDOFF.md";
export const BLOCKED_FILE = "BLOCKED.md";

/** Result of one worker attempt, handed from the scheduler to the integration step. */
export interface TaskCompletion {
  taskId: string;
  attempt: number;
  agentId?: string;
  outcome?: AgentOutcome;
  /** Set when the attempt could not run at all (git or spawn failure). */
  error?: string;
  /** A handoff check still failed after every resume of the worker (see handoff.ts). */
  handoffFailure?: string;
}

/** Where a task's work merges: the integration branch, or a managed agent's caller's branch. */
export function mergeTarget(context: RunContext, taskId: string): { worktree: string; branch: string; managed: boolean } {
  const parent = context.state.tasks[taskId]?.spec.parent;
  if (!parent) return { worktree: context.integrationWorktree, branch: context.integrationBranch, managed: false };
  return { worktree: context.taskWorktree(parent.taskId), branch: context.taskBranch(parent.taskId), managed: true };
}

const MERGE_RETRIES = 3;

/**
 * The caller keeps working in its worktree while a managed agent's branch merges into it, so git
 * may refuse (its index is locked, or its uncommitted edits touch the same files): retry, then
 * report the files as conflicting so the caller merges the branch itself.
 */
async function mergeIntoCaller(worktree: string, branch: string, message: string): Promise<MergeResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mergeBranch(worktree, branch, message);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      if (attempt < MERGE_RETRIES) {
        await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
        continue;
      }
      const files = [...error.message.matchAll(/^\t(.+)$/gm)].map((match) => match[1]!.trim());
      logger.warn("Could not merge a managed agent's branch into its caller's", { branch, error: error.message.slice(0, 500) });
      return { status: "conflict", files: files.length > 0 ? files : ["(uncommitted changes in the caller's worktree)"] };
    }
  }
}

function readOptional(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

export interface IntegrationResult {
  replanTrigger?: string;
  /** Failure detail to show the next attempt of the same task. */
  retryReason?: string;
}

/** Merged work whose subagents were cut off and never redone: the planner should know it may be missing. */
function cutOffNote(outcome: AgentOutcome | undefined): string | undefined {
  const titles = [...new Set((outcome?.cutOff ?? []).filter((item) => item.direct).map((item) => `"${item.title}"`))];
  if (titles.length === 0) return undefined;
  return `${outcome?.agentId} finished while its subagent(s) ${titles.join(", ")} were still running; that work was stopped and may be missing.`;
}

/** Why an attempt that ran ended without succeeding: stopped by the watchdog, over budget, timed out or failed. */
function unsuccessfulEnd(completion: TaskCompletion): string | undefined {
  const outcome = completion.outcome;
  if (!outcome) return undefined;
  if (completion.error) return completion.error;
  if (outcome.overBudget) return "exceeded its cost budget";
  if (!outcome.result.ok) return outcome.result.error ?? (outcome.result.timedOut ? "timed out" : "agent failed");
  return undefined;
}

function salvageNote(agentId: string, reason: string | undefined, accepted: boolean): string {
  if (accepted) return `Merged as it was: the planner accepted ${agentId}'s branch without a retry (${reason ?? "no reason given"}). Check anything its handoff, if any, left unverified.`;
  return `Completed with caveats: ${agentId} ended early (${reason ?? "unknown"}), but its commits and handoff passed the gates and were merged without a retry. Its handoff says what was verified; check anything it left unverified.`;
}

function logGate(context: RunContext, taskId: string, checked: CheckedGate): void {
  const { gate, result, tree, reused, skipped, name } = checked;
  context.log.append({ type: "gate_result", taskId, gate, passed: result.passed, detail: result.detail, ...(tree ? { tree } : {}), ...(reused ? { reused } : {}), ...(skipped ? { skipped, reason: "paths" as const } : {}), ...(name ? { name } : {}) });
}

/** Moves the task's next attempt up the escalation ladder, if the failed attempt's model is on it. */
function escalate(context: RunContext, completion: TaskCompletion, reason: string): void {
  const task = context.state.tasks[completion.taskId];
  if (!task || context.config.escalation.length === 0) return;
  const current = context.taskProfile(task.spec);
  const next = nextEscalation(context.config.escalation, current);
  if (!next) return;
  const to = { backend: next.backend, model: next.model, ...(next.effort ? { effort: next.effort } : {}), ...(next.extraArgs ? { extraArgs: next.extraArgs } : {}) };
  logger.info("Escalating a failed task to a stronger model", { task: completion.taskId, from: runnerText(current), to: runnerText(next), attempt: completion.attempt + 1 });
  context.log.append({ type: "task_escalated", taskId: completion.taskId, from: runnerText(current), to, attempt: completion.attempt + 1, reason: reason.slice(0, 500) });
}

function failOrRetry(context: RunContext, completion: TaskCompletion, reason: string, options: { escalate?: boolean } = {}): IntegrationResult {
  const { taskId, attempt } = completion;
  closeConflictRetry(context, taskId, "failed", reason);
  if (attempt < context.config.maxAttempts) {
    if (options.escalate !== false) escalate(context, completion, reason);
    const { retryBaseSeconds, retryMaxSeconds } = context.config.recovery;
    const delaySeconds = Math.min(retryBaseSeconds * 2 ** (attempt - 1), retryMaxSeconds);
    const notBefore = delaySeconds > 0 ? new Date(Date.now() + delaySeconds * 1000).toISOString() : undefined;
    context.setTaskStatus(taskId, "queued", { reason: `retrying${delaySeconds > 0 ? ` in ${delaySeconds}s` : ""}: ${reason}`, notBefore });
    return { retryReason: reason };
  }
  context.setTaskStatus(taskId, "failed", { reason });
  return { replanTrigger: `Task ${taskId} failed after ${attempt} attempt(s): ${reason}` };
}

/**
 * Takes a finished worker attempt through blocker handling, gates and the merge into the
 * integration branch, then folds its handoff into project memory. Several tasks may be in here at
 * once: each runs its gates in its own worktree in parallel, while memory writes and merges go
 * through `context.serial`, one at a time.
 */
export async function integrate(context: RunContext, completion: TaskCompletion): Promise<IntegrationResult> {
  const { taskId } = completion;
  const task = context.state.tasks[taskId];
  if (!task) throw new Error(`Unknown task ${taskId}`);
  // The attempt never ran (git or spawn failure): the model is not at fault, so it is not escalated.
  if (completion.error && !completion.outcome) return failOrRetry(context, completion, completion.error, { escalate: false });

  const outcome = completion.outcome;
  const endedEarly = unsuccessfulEnd(completion);
  // A run stop interrupts the attempt; it resumes later. A watchdog stop sets `completion.error`.
  if (outcome?.result.aborted && !outcome.overBudget && !completion.error) {
    context.setTaskStatus(taskId, "queued", { reason: "stopped before finishing; will resume", attempt: completion.attempt - 1 });
    return {};
  }

  const worktree = context.taskWorktree(taskId);
  const branch = context.taskBranch(taskId);
  const into = mergeTarget(context, taskId);
  const agentId = completion.agentId ?? "orchestrator";
  const handoff = readOptional(join(worktree, HANDOFF_FILE));
  const blocked = readOptional(join(worktree, BLOCKED_FILE));

  if (!(await isClean(worktree))) {
    const leftovers = await tryCommitLeftovers(context, taskId, worktree);
    // The work stays in the worktree, where the next attempt continues; the run goes on.
    if (leftovers instanceof GitError) return failOrRetry(context, completion, `could not commit the work the worker left uncommitted: ${leftovers.message.slice(0, 500)}`, { escalate: false });
    if (leftovers.committed.length > 0 || leftovers.skipped.length > 0 || leftovers.truncated.length > 0) {
      logger.info("Committed uncommitted worker changes", { task: taskId, files: leftovers.committed.length, skippedSymlinks: leftovers.skipped.length, restoredTruncated: leftovers.truncated.length });
      context.log.append({ type: "leftovers_committed", taskId, agentId, files: leftovers.committed, skipped: leftovers.skipped, ...(leftovers.truncated.length > 0 ? { truncated: leftovers.truncated } : {}) });
    }
  }
  const files = await diffStat(worktree, into.branch);
  const commits = await commitCount(worktree, into.branch);
  context.log.append({ type: "files_changed", taskId, agentId, commits, files });

  if (blocked) {
    const parsed = parseHandoff(blocked);
    const reason = parsed.summary || blocked.slice(0, 300);
    context.log.append({ type: "handoff", agentId, taskId, kind: "blocked", content: blocked.slice(0, 20_000) });
    context.log.append({ type: "agent_status", agentId, status: "blocked", reason });
    context.log.append({ type: "blocked", taskId, agentId, reason });
    closeConflictRetry(context, taskId, "blocked", reason);
    context.setTaskStatus(taskId, "blocked", { reason });
    context.recordMemory(
      [
        context.memory.writeHandoff(taskId, blocked),
        ...parsed.decisionsNeeded.map((ask) => context.memory.appendDecisionNeeded(ask, taskId)),
        ...parsed.notes.map((note) => context.memory.append("note", note, taskId)),
        ...parsed.operatorItems.map((item) => context.memory.append("operator", item, taskId)),
        ...parsed.facts.map((fact) => context.memory.append("fact", fact, taskId)),
      ],
      agentId,
      taskId,
    );
    context.writePlan(agentId);
    await context.commitMemory(`${taskId} blocked`);
    return { replanTrigger: `Task ${taskId} is blocked: ${reason}\n\nFull note:\n${blocked.slice(0, 4000)}` };
  }

  // An attempt that ended early but committed work and wrote its handoff (the handoff file is
  // removed before every attempt, so it is this attempt's) goes through the gates, not a retry.
  const salvaged = endedEarly !== undefined && commits > 0 && handoff !== undefined && parseHandoff(handoff).summary.trim() !== "";
  if (endedEarly !== undefined && !salvaged) return failOrRetry(context, completion, endedEarly);
  if (outcome?.unfinished) {
    if (handoff) context.log.append({ type: "handoff", agentId, taskId, kind: "handoff", content: handoff.slice(0, 20_000) });
    return failOrRetry(context, completion, `the worker ended its turn saying its work is unfinished: ${outcome.unfinished}`);
  }
  if (handoff) context.log.append({ type: "handoff", agentId, taskId, kind: "handoff", content: handoff.slice(0, 20_000) });
  if (completion.handoffFailure && !endedEarly) return failOrRetry(context, completion, completion.handoffFailure);
  if (salvaged) {
    logger.warn("Attempt ended early but left commits and a handoff; gating it instead of retrying", { task: taskId, reason: endedEarly, commits });
    context.log.append({ type: "attempt_salvaged", taskId, agentId, reason: endedEarly, commits });
  }

  context.setTaskStatus(taskId, "gating");
  const checks = await mergeChecks(context, taskId, worktree, into.branch);
  const gate = (configs: GateConfig[]) => checkGates(context, configs, { taskId, worktree, baseRef: into.branch, env: context.gateEnv }, (checked) => logGate(context, taskId, checked));
  const ended = salvaged ? ` (the attempt had ended early: ${endedEarly})` : "";
  const branchSha = await headSha(worktree);
  // A branch already on the integration branch (a resume after its batch landed) only needs its merge recorded.
  const queue = !into.managed && !mergeInQueue(context.config) && mergeBatcher(context).enabled && !(await isAncestor(worktree, branchSha, await headSha(into.worktree))) ? mergeBatcher(context) : undefined;
  let verdict: Verdict = { kind: "alone" };
  if (queue) {
    const precheck = await gate(checks.filter((check) => gateStage(check) === "branch"));
    if (precheck) return failOrRetry(context, completion, `gate "${precheck.gate}" failed: ${precheck.result.detail}${ended}`);
    verdict = await queue.submit({ taskId, dependsOn: task.spec.dependsOn, paths: await changedFiles(worktree, into.branch, "HEAD"), agentId: completion.agentId, branch, branchSha, commits, message: mergeMessage(taskId, task.spec.title) });
  }
  if (verdict.kind === "failed") return failOrRetry(context, completion, `gate "${verdict.failed.gate}" failed on merge batch ${verdict.batch}: ${verdict.failed.result.detail}${ended}`);
  let passed = false;
  try {
    if (verdict.kind === "alone") {
      const failed = await gate(queue ? checks.filter((check) => gateStage(check) === "batch") : checks);
      if (failed) return failOrRetry(context, completion, `gate "${failed.gate}" failed: ${failed.result.detail}${ended}`);
    }
    passed = true;
    if (!into.managed) await context.mergeHold?.waitToMerge(taskId);
    return await context.serial.run(() => mergeTask(context, completion, { handoff, commits, into, endedEarly: salvaged ? endedEarly : undefined, landed: verdict.kind === "landed" ? verdict.batch : undefined }));
  } finally {
    // The next batch is built on the integration branch this merge leaves.
    if (verdict.kind === "alone") queue?.release(passed);
  }
}

/** Commits what a worker left uncommitted; a git failure is returned (and logged as a warning), not thrown. */
async function tryCommitLeftovers(context: RunContext, taskId: string, worktree: string): Promise<Awaited<ReturnType<typeof commitLeftovers>> | GitError> {
  try {
    return await commitLeftovers(worktree, `octoswarm: commit uncommitted work from ${taskId}`);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    logger.warn("Could not commit the work a worker left uncommitted; the run continues", { task: taskId, error: error.message.slice(0, 500) });
    context.log.append({ type: "bookkeeping_failed", what: "leftovers_commit", taskId, error: error.message.slice(0, 2000) });
    return error;
  }
}

function mergeMessage(taskId: string, title: string): string {
  return `octoswarm: merge ${taskId} - ${title}`;
}

/**
 * Gates and merges a failed or blocked task's branch as it stands, because the planner accepted it
 * (`accept` in its plan). No retry, and no handoff is required.
 */
export async function acceptAsIs(context: RunContext, taskId: string, agentId: string | undefined, reason: string): Promise<IntegrationResult> {
  const task = context.state.tasks[taskId];
  if (!task || (task.status !== "failed" && task.status !== "blocked")) return {};
  const worktree = context.taskWorktree(taskId);
  if (!existsSync(worktree) && task.pruned) await context.recreateWorktree?.(taskId, "accepted by the planner");
  if (!existsSync(worktree)) {
    const why = task.branchPruned ? "its worktree and branch were pruned as abandoned" : "its worktree is gone";
    return { replanTrigger: `You accepted ${taskId} as it is, but ${why}; nothing was merged.` };
  }
  const into = mergeTarget(context, taskId);
  const author = agentId ?? "orchestrator";
  const restored = await restoreGateEdits(context.state, worktree);
  if (restored) logger.info("Restored tracked files the gates modified before accepting the branch", { task: taskId, files: restored.length });
  else if (!(await isClean(worktree))) {
    const leftovers = await tryCommitLeftovers(context, taskId, worktree);
    if (leftovers instanceof GitError) return { replanTrigger: `You accepted ${taskId} as it is, but committing the work it left uncommitted failed (${leftovers.message.slice(0, 300)}); nothing was merged.` };
    if (leftovers.committed.length > 0 || leftovers.skipped.length > 0 || leftovers.truncated.length > 0) {
      context.log.append({ type: "leftovers_committed", taskId, agentId: author, files: leftovers.committed, skipped: leftovers.skipped, ...(leftovers.truncated.length > 0 ? { truncated: leftovers.truncated } : {}) });
    }
  }
  const commits = await commitCount(worktree, into.branch);
  if (commits === 0) return { replanTrigger: `You accepted ${taskId} as it is, but its branch has no commits beyond ${into.branch}; nothing was merged.` };
  const accepted = `accepted by the planner: ${reason}`;
  context.log.append({ type: "attempt_salvaged", taskId, agentId: author, reason: accepted, commits, accepted: true });
  context.setTaskStatus(taskId, "gating");
  const failed = await checkGates(context, await mergeChecks(context, taskId, worktree, into.branch), { taskId, worktree, baseRef: into.branch, env: context.gateEnv }, (checked) => logGate(context, taskId, checked));
  if (failed) {
    context.setTaskStatus(taskId, "failed", { reason: `accepted as is, but gate "${failed.gate}" failed: ${failed.result.detail}` });
    return { replanTrigger: `You accepted ${taskId} as it is, but gate "${failed.gate}" failed on its branch: ${failed.result.detail}` };
  }
  const handoff = readOptional(join(worktree, HANDOFF_FILE));
  const completion: TaskCompletion = { taskId, attempt: task.attempt, agentId };
  if (!into.managed) await context.mergeHold?.waitToMerge(taskId);
  return context.serial.run(() => mergeTask(context, completion, { handoff, commits, into, endedEarly: reason, accepted: true }));
}

/**
 * Restores tracked files modified since a gate passed on the worktree's HEAD tree, and returns them;
 * undefined when no gate passed on that tree or nothing was modified. A finished attempt's leftovers
 * are committed before its gates run, so these edits are the gates' side effects (an engine
 * re-importing assets). Committing them would change the tree and void the passes recorded on it.
 */
export async function restoreGateEdits(state: Pick<RunState, "gatePasses">, worktree: string): Promise<string[] | undefined> {
  const suffix = gatePassKey("", await git(worktree, ["rev-parse", "HEAD^{tree}"]));
  if (!Object.keys(state.gatePasses).some((key) => key.endsWith(suffix))) return undefined;
  const modified = (await git(worktree, ["diff", "--name-only", "HEAD"])).split("\n").filter(Boolean);
  if (modified.length === 0) return undefined;
  await git(worktree, ["checkout", "HEAD", "--", "."]);
  return modified;
}

/**
 * After a merge into the integration branch: generated files (`merge.derived`) the merge settled,
 * or that both sides changed, are rebuilt with their regenerate commands. A failed command undoes
 * the merge and reports those files as conflicting.
 */
async function settleDerived(
  context: RunContext,
  taskId: string,
  target: string,
  baseRef: string,
  ids: { baseSha: string; branchSha: string },
  merge: Extract<MergeResult, { status: "merged" }>,
): Promise<MergeResult> {
  const rules = context.config.merge.derived;
  const files = [...new Set([...(merge.resolved ?? []), ...(await derivedChangedOnBothSides(target, ids.baseSha, ids.branchSha, rules))])];
  if (files.length === 0) return merge;
  const result = await regenerateDerived(context, taskId, target, baseRef, files);
  context.log.append({ type: "derived_resolved", taskId, files, commands: result.commands, ok: result.ok, ...(result.sha ? { sha: result.sha } : {}), ...(result.detail ? { detail: result.detail.slice(0, 2000) } : {}) });
  if (result.ok) return { ...merge, sha: result.sha ?? merge.sha };
  logger.warn("A derived file's regenerate command failed; undoing the merge", { task: taskId, detail: result.detail?.slice(0, 300) });
  await git(target, ["reset", "-q", "--hard", ids.baseSha]);
  return { status: "conflict", files };
}

/** The serialized part: merge the gated branch into its target (the integration branch or the caller's) and record its handoff. */
async function mergeTask(
  context: RunContext,
  completion: TaskCompletion,
  gated: { handoff?: string; commits: number; into: ReturnType<typeof mergeTarget>; endedEarly?: string; accepted?: boolean; landed?: string },
): Promise<IntegrationResult> {
  const { taskId, outcome } = completion;
  const { handoff, commits, into, endedEarly, accepted = false, landed } = gated;
  const salvaged = endedEarly !== undefined;
  const task = context.state.tasks[taskId];
  if (!task) throw new Error(`Unknown task ${taskId}`);
  const worktree = context.taskWorktree(taskId);
  const branch = context.taskBranch(taskId);
  const agentId = completion.agentId ?? "orchestrator";
  context.setTaskStatus(taskId, "merging");
  context.activity(`merging ${taskId}`);
  const target = into.worktree;
  const ids = { taskId, agentId: completion.agentId, branch, branchSha: await headSha(worktree), baseSha: await headSha(target), ...(into.managed ? { into: into.branch } : {}) };
  const derived = context.config.merge.derived;
  if (landed) {
    // Its merge batch fast-forwarded the integration branch and logged this branch's merge.
    closeConflictRetry(context, taskId, "merged");
  } else if (await isAncestor(target, ids.branchSha, ids.baseSha)) {
    context.log.append({ type: "merge_skipped", ...ids, reason: `branch is already contained in ${into.managed ? into.branch : "the integration branch"}` });
    closeConflictRetry(context, taskId, "merged");
  } else {
    context.log.append({ type: "merge_started", ...ids, files: await changedFiles(target, ids.baseSha, ids.branchSha) });
    const message = mergeMessage(taskId, task.spec.title);
    const resolve = derived.length > 0 ? (files: string[]) => resolveDerivedConflicts(target, files, derived) : undefined;
    let merge = into.managed ? await mergeIntoCaller(target, branch, message) : await mergeBranch(target, branch, message, resolve);
    if (merge.status === "merged" && derived.length > 0) merge = await settleDerived(context, taskId, target, into.branch, ids, merge);
    if (merge.status === "conflict") {
      context.log.append({ type: "merge_conflict", ...ids, conflictFiles: merge.files });
      if (merge.resolved?.length) context.log.append({ type: "derived_resolved", taskId, files: merge.resolved, commands: [], ok: true, detail: "resolved, but other files conflicted, so the merge went back" });
      closeConflictRetry(context, taskId, "conflict", merge.files.join(", "));
      if (into.managed) {
        // The work itself is done; the caller merges the branch (its brief and the report say so).
        context.setTaskStatus(taskId, "done", { reason: `merge into ${into.branch} conflicted in ${merge.files.join(", ")}; branch ${branch} is intact` });
        return { replanTrigger: `Managed agent ${taskId} finished, but merging ${branch} into ${into.branch} conflicted in ${merge.files.join(", ")}. Merge it yourself: git merge ${branch}` };
      }
      const retry = accepted ? undefined : startConflictRetry(context, completion, merge.files, into.branch);
      if (retry) return retry;
      const exhausted = mergeChainExhausted(context, taskId, merge.files);
      context.setTaskStatus(taskId, "failed", { reason: `merge conflict in ${merge.files.join(", ")}${exhausted ? "; needs your attention" : ""}` });
      if (exhausted) return exhausted;
      return {
        replanTrigger: `Merging ${taskId} into the integration branch conflicted in: ${merge.files.join(", ")}. Branch \`${branch}\` is intact; add a task that merges it into the current integration branch and resolves the conflict.`,
      };
    }
    const mergedFiles = await changedFiles(target, ids.baseSha, merge.sha);
    context.log.append({ type: "merge_succeeded", ...ids, sha: merge.sha, files: mergedFiles, commits: commits });
    closeConflictRetry(context, taskId, "merged");
  }

  const parsed = parseHandoff(handoff ?? "");
  const summary = parsed.summary || outcome?.result.finalText.slice(0, 300) || "finished";
  const cutOff = cutOffNote(outcome);
  context.recordMemory(
    [
      handoff ? context.memory.writeHandoff(taskId, handoff) : undefined,
      ...parsed.decisions.map((decision) => context.memory.append("decision", decision, taskId)),
      ...parsed.facts.map((fact) => context.memory.append("fact", fact, taskId)),
      ...parsed.notes.map((note) => context.memory.append("note", note, taskId)),
      ...parsed.decisionsNeeded.map((ask) => context.memory.appendDecisionNeeded(ask, taskId)),
      ...parsed.operatorItems.map((item) => context.memory.append("operator", item, taskId)),
      cutOff ? context.memory.append("note", cutOff, taskId) : undefined,
      salvaged ? context.memory.append("note", salvageNote(agentId, endedEarly, accepted), taskId) : undefined,
      context.memory.append("progress", `${task.spec.title}: ${summary.split("\n")[0]}`, taskId),
    ],
    agentId,
    taskId,
  );
  const caveat = accepted ? `merged as it was: accepted by the planner (${endedEarly})` : `merged with caveats: the attempt ended early (${endedEarly})`;
  context.setTaskStatus(taskId, "done", salvaged ? { reason: caveat } : {});
  context.writePlan(agentId);
  await context.commitMemory(`${taskId} merged`);
  if (salvaged && !accepted && !into.managed) {
    return {
      replanTrigger: `Task ${taskId} merged with caveats: its attempt ended early (${endedEarly}), but its commits and handoff passed the gates. Read its handoff in memory and add a follow-up task for anything it left unfinished or unverified; leave it if nothing is missing.`,
    };
  }
  return {};
}
