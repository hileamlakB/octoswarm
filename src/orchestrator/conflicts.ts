/**
 * Merge conflicts without the planner round trip: a conflicting task goes back to its own session
 * to rebase and resolve (`merge.conflictRetries`), generated files are regenerated rather than
 * merged (`merge.derived`), two tasks that keep conflicting on the same files stop racing, and the
 * planner sees the run's conflict hot files. See docs/merging.md.
 */
import type { MergeConfig } from "../config/config.js";
import type { ConflictRetryResultEvent, TaskSpec } from "../events/types.js";
import { CommandGate } from "../gates/gate.js";
import { git, headSha } from "../git/git.js";
import { derivedRulesFor } from "../git/merge-rules.js";
import { logger } from "../log.js";
import type { RunState } from "../state/run-state.js";
import type { RunContext } from "./context.js";
import type { IntegrationResult, TaskCompletion } from "./integration.js";

const SETTLED = new Set(["done", "failed", "cancelled", "blocked"]);
const REGENERATE_TIMEOUT_MS = 15 * 60_000;

/** Conflicting files per conflicted merge of a task, oldest first. */
function conflictsOf(state: RunState, taskId: string): string[][] {
  return state.merges.filter((merge) => merge.taskId === taskId && merge.status === "conflict" && !merge.into).map((merge) => merge.conflictFiles ?? merge.detail?.split(", ") ?? []);
}

/** Files conflicted across the run, most often first. */
export function conflictHotspots(state: RunState, limit = 8): { path: string; conflicts: number; tasks: number }[] {
  const counts = new Map<string, { conflicts: number; tasks: Set<string> }>();
  for (const merge of state.merges) {
    if (merge.status !== "conflict") continue;
    for (const path of merge.conflictFiles ?? merge.detail?.split(", ") ?? []) {
      const entry = counts.get(path) ?? { conflicts: 0, tasks: new Set<string>() };
      entry.conflicts++;
      entry.tasks.add(merge.taskId);
      counts.set(path, entry);
    }
  }
  return [...counts.entries()]
    .map(([path, entry]) => ({ path, conflicts: entry.conflicts, tasks: entry.tasks.size }))
    .sort((a, b) => b.conflicts - a.conflicts || a.path.localeCompare(b.path))
    .slice(0, limit);
}

/** The planner's note on conflict hot files, every pass once there are any; generated from the run's conflicts. */
export function hotspotsForPlanner(state: RunState, limit = 8): string | undefined {
  const hot = conflictHotspots(state, limit);
  if (hot.length === 0) return undefined;
  const lines = hot.map((item) => `- ${item.path}: ${item.conflicts} conflict${item.conflicts === 1 ? "" : "s"} across ${item.tasks} task${item.tasks === 1 ? "" : "s"}`);
  return [
    "Merge conflict hot files this run:",
    ...lines,
    "Do not schedule tasks that edit the same hot file at the same time: give each hot file one owner task (others depend on it), or shard it (one file per entry). Tell workers to `claim` a hot file before editing it. Generated files belong in merge.derived and append-only lists in merge.union.",
  ].join("\n");
}

/**
 * An unfinished task that keeps conflicting with `taskId` on the same files: together they have
 * conflicted `loopAfter` times on files both conflicted on. `taskId` then waits for it to land.
 * Never one that already waits for `taskId`.
 */
export function loopPartner(state: RunState, taskId: string, files: readonly string[], loopAfter: number): { taskId: string; files: string[]; conflicts: number } | undefined {
  const mine = conflictsOf(state, taskId);
  let best: { taskId: string; files: string[]; conflicts: number } | undefined;
  for (const other of Object.values(state.tasks)) {
    const id = other.spec.id;
    if (id === taskId || SETTLED.has(other.status) || other.conflictRetry?.waitsFor === taskId) continue;
    const theirs = conflictsOf(state, id);
    const shared = files.filter((path) => theirs.some((set) => set.includes(path)));
    if (shared.length === 0) continue;
    const touches = (sets: string[][]) => sets.filter((set) => set.some((path) => shared.includes(path))).length;
    const conflicts = touches(mine) + touches(theirs);
    if (conflicts >= loopAfter && (!best || conflicts > best.conflicts)) best = { taskId: id, files: shared, conflicts };
  }
  return best;
}

/** A queued conflict retry waits while its loop partner is unfinished. */
export function heldByConflictLoop(state: RunState, taskId: string): boolean {
  const retry = state.tasks[taskId]?.conflictRetry;
  if (!retry?.open || !retry.waitsFor) return false;
  const partner = state.tasks[retry.waitsFor];
  return partner !== undefined && !SETTLED.has(partner.status);
}

/** What the task's session is told to do on a conflict retry. */
export function conflictRetryInstruction(files: readonly string[], integrationBranch: string, merge: Pick<MergeConfig, "derived" | "union">, hot: readonly string[] = []): string {
  const parts = [
    `Your work passed its checks, but merging your branch into \`${integrationBranch}\` conflicted in: ${files.join(", ")}. Other tasks landed changes there meanwhile. Do not redo the task. In this worktree:`,
    `1. Bring your branch up to date: \`git rebase ${integrationBranch}\` (if the rebase gets tangled, \`git rebase --abort\` and \`git merge ${integrationBranch}\` instead).`,
    "2. Resolve every conflict keeping both sides' intent: the integration branch's changes are other tasks' finished work, so keep them and re-apply yours on top.",
    "3. Rerun your task's checks, commit, and end your turn as before (keep HANDOFF.md up to date).",
  ];
  const derived = derivedRulesFor(files, merge.derived);
  if (merge.derived.length > 0) {
    const commands = merge.derived.filter((rule) => rule.regenerate).map((rule) => `\`${rule.regenerate}\` (${rule.paths.join(", ")})`);
    parts.push(`Generated files (${merge.derived.flatMap((rule) => rule.paths).join(", ")}) take the integration branch's side on their own; do not hand-merge them.${commands.length > 0 ? ` Regenerate them after rebasing: ${commands.join("; ")}.` : ""}`);
  }
  if (derived.length === 0 && merge.union.length > 0) parts.push(`Append-only files (${merge.union.join(", ")}) keep both sides' lines on their own.`);
  if (hot.length > 0) parts.push(`These files conflict often this run: ${hot.join(", ")}. \`claim\` one before editing it again.`);
  return parts.join("\n");
}

/** Records how an open conflict retry ended, if one is open. */
export function closeConflictRetry(context: RunContext, taskId: string, outcome: ConflictRetryResultEvent["outcome"], detail?: string): void {
  const task = context.state.tasks[taskId];
  const retry = task?.conflictRetry;
  if (!retry?.open) return;
  const agentId = task?.agentIds.at(-1);
  context.log.append({ type: "conflict_retry_result", taskId, ...(agentId ? { agentId } : {}), retry: retry.count, outcome, ...(detail ? { detail: detail.slice(0, 500) } : {}) });
}

/**
 * Sends a task whose merge into the integration branch conflicted back to its own session, in the
 * same attempt, while it has conflict retries left. Undefined: none left, the planner takes it.
 */
export function startConflictRetry(context: RunContext, completion: TaskCompletion, files: string[], integrationBranch: string): IntegrationResult | undefined {
  const { taskId } = completion;
  const task = context.state.tasks[taskId];
  const merge = context.config.merge;
  const used = task?.conflictRetry?.count ?? 0;
  if (!task || used >= merge.conflictRetries) return undefined;
  const loop = loopPartner(context.state, taskId, files, merge.loopAfter);
  if (loop) {
    logger.warn("Two tasks keep conflicting on the same files; the later one waits for the other to land", { task: taskId, waitsFor: loop.taskId, files: loop.files.join(", ") });
    context.log.append({ type: "conflict_loop", taskId, waitsFor: loop.taskId, files: loop.files, conflicts: loop.conflicts });
  }
  const retry = used + 1;
  context.log.append({
    type: "conflict_retry_started",
    taskId,
    ...(completion.agentId ? { agentId: completion.agentId } : {}),
    attempt: completion.attempt,
    retry,
    max: merge.conflictRetries,
    conflictFiles: files,
    ...(loop ? { waitsFor: loop.taskId } : {}),
  });
  const waiting = loop ? `; waits for ${loop.taskId} to land first` : "";
  context.setTaskStatus(taskId, "queued", { reason: `merge conflict in ${files.join(", ")}: resolving it in its own session (conflict retry ${retry} of ${merge.conflictRetries})${waiting}`, attempt: completion.attempt - 1 });
  const hot = conflictHotspots(context.state).filter((item) => item.conflicts > 1).map((item) => item.path);
  return {
    retryReason: conflictRetryInstruction(files, integrationBranch, merge, hot),
    ...(loop
      ? { replanTrigger: `Tasks ${taskId} and ${loop.taskId} keep conflicting on ${loop.files.join(", ")} (${loop.conflicts} conflicts). ${taskId} now waits for ${loop.taskId} to land, then rebases once. Do not schedule more concurrent work on these files; give them one owner task or shard them.` }
      : {}),
  };
}

function specText(spec: TaskSpec): string {
  return [spec.title, spec.objective, spec.notes ?? "", ...spec.definitionOfDone].join("\n");
}

/** The task whose conflict a merge task resolves: one whose branch its brief names, followed back to the first. */
export function mergeOrigin(context: RunContext, taskId: string): string {
  const seen = new Set<string>([taskId]);
  let current = taskId;
  for (;;) {
    const spec = context.state.tasks[current]?.spec;
    if (!spec) return current;
    const text = specText(spec);
    const named = context.state.taskOrder.find((id) => !seen.has(id) && text.includes(context.taskBranch(id)));
    if (!named) return current;
    seen.add(named);
    current = named;
  }
}

/**
 * Once the planner has made `merge.maxMergeTasks` merge tasks for one original task's conflicts,
 * the next conflict in that chain needs a person: returns the trigger that says so, and records it.
 */
export function mergeChainExhausted(context: RunContext, taskId: string, files: string[]): IntegrationResult | undefined {
  const origin = mergeOrigin(context, taskId);
  const chain = context.state.taskOrder.filter((id) => id === origin || mergeOrigin(context, id) === origin);
  const mergeTasks = chain.filter((id) => id !== origin).length;
  if (mergeTasks < context.config.merge.maxMergeTasks) return undefined;
  const history = chain.map((id) => ({ taskId: id, files: [...new Set(conflictsOf(context.state, id).flat())] })).filter((item) => item.files.length > 0);
  context.log.append({ type: "merge_needs_attention", taskId, origin, history });
  const lines = history.map((item) => `- ${item.taskId}: ${item.files.join(", ")}`).join("\n");
  context.recordMemory([context.memory.append("operator", `Merging ${origin}'s work keeps conflicting after ${mergeTasks} merge task(s); resolve it by hand (branch ${context.taskBranch(taskId)}). History:\n${lines}`, taskId)], "orchestrator", taskId);
  return {
    replanTrigger: `Merging ${taskId} (work from ${origin}) conflicted again in ${files.join(", ")}, after ${mergeTasks} merge task(s) for ${origin}. Do not add another merge task for it: it needs the user's attention. Conflict history:\n${lines}\nKeep other work off these files until it is resolved.`,
  };
}

/**
 * Runs the regenerate commands of the derived rules covering `files` in the merge worktree (with a
 * heavy-command slot when the resources governor runs) and commits what they changed. Returns the
 * failure detail, if one failed.
 */
export async function regenerateDerived(context: RunContext, taskId: string, worktree: string, baseRef: string, files: string[]): Promise<{ ok: boolean; commands: string[]; sha?: string; detail?: string }> {
  const commands = derivedRulesFor(files, context.config.merge.derived).flatMap((rule) => (rule.regenerate ? [rule.regenerate] : []));
  for (const command of [...new Set(commands)]) {
    const gate = new CommandGate(command, REGENERATE_TIMEOUT_MS);
    const check = { taskId, worktree, baseRef, env: context.gateEnv, processes: context.gateProcesses(taskId) };
    const run = () => gate.check(check);
    const result = context.resources ? await context.resources.hold("regenerate derived files", run, context.stopController.signal) : await run();
    if (!result.passed) return { ok: false, commands, detail: `${command}: ${result.detail}` };
  }
  if (commands.length === 0) return { ok: true, commands };
  await git(worktree, ["add", "-A"]);
  if ((await git(worktree, ["diff", "--cached", "--name-only"])) === "") return { ok: true, commands };
  await git(worktree, ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost", "commit", "-q", "-m", `octoswarm: regenerate derived files after merging ${taskId}`]);
  return { ok: true, commands, sha: await headSha(worktree) };
}
