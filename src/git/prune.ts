/**
 * Removing abandoned attempts' worktrees while a run goes on (see `state/abandoned.ts` for what
 * counts as abandoned). The event log is never rewritten: each removal appends `attempt_pruned`,
 * and the branch stays for `prune.branchRetentionDays` so the worktree can be recreated from it.
 * Merged tasks' worktrees go the same way under `prune.merged` (or only lose their ignored files).
 *
 * Every removal is checked twice: once when the pass picks it, and again, against the latest
 * state, right before anything is deleted, since a task can be retried or accepted in between.
 */
import { execFile } from "node:child_process";
import { existsSync, lstatSync, realpathSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { MergedWorktreePolicy } from "../config/config.js";
import type { RunEventInput } from "../events/types.js";
import { classifyAttempts, taskBranchOf, type Classification, type TaskVerdict } from "../state/abandoned.js";
import type { RunState, TaskNode } from "../state/run-state.js";
import { GitError, git } from "./git.js";
import { snapshotWorktree, wipRef } from "./wip.js";

const execFileAsync = promisify(execFile);
const SAFE_TASK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PruneHost {
  repo: string;
  runId: string;
  /** The run's own worktree directory, `<worktreeRoot>/<runId>`; nothing outside it is removed. */
  worktreeRoot: string;
  /** The latest folded state; read again right before each removal. */
  state(): RunState;
  now?(): number;
  /** Reserves a task for the removal; false when the caller is working on it. */
  claim?(taskId: string): boolean;
  release?(taskId: string): void;
  /** Absent in a dry run. */
  append?(event: RunEventInput): void;
  by: "orchestrator" | "cli";
  retentionDays: number;
  /** Tasks settled more recently than this wait for a later pass, so the planner sees them first. */
  minSettledMs?: number;
  /** What happens to merged tasks' worktrees (`prune.merged`); default "keep". */
  merged?: MergedWorktreePolicy;
}

export type PruneStatus = "pruned" | "would prune" | "cleaned" | "would clean" | "kept" | "failed";

export interface PruneItem {
  /** `merged`: the task's branch merged (`prune.merged`); otherwise it is abandoned. */
  kind: "abandoned" | "merged";
  taskId: string;
  agentIds: string[];
  worktree: string;
  branch: string;
  bytes: number;
  status: PruneStatus;
  why?: string;
  wipSha?: string;
}

export interface BranchItem {
  kind: "abandoned" | "merged";
  taskId: string;
  branch: string;
  sha?: string;
  status: "deleted" | "would delete" | "kept";
  why?: string;
}

export interface PruneReport {
  worktreeRoot: string;
  attempts: number;
  abandonedAttempts: number;
  items: PruneItem[];
  branches: BranchItem[];
  /** Bytes freed, or that a dry run would free. */
  bytes: number;
}

/** `<root>/<taskId>`, or undefined when the id could name anything but a task directory under `root`. */
export function taskWorktreePath(root: string, taskId: string): string | undefined {
  if (!SAFE_TASK_ID.test(taskId) || taskId.includes("..")) return undefined;
  return join(resolve(root), taskId);
}

function real(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Why `path` must not be removed, or undefined when it is a registered, non-main worktree directly
 * under the run's worktree root (not a symlink out of it, not the repository itself).
 */
export async function unsafeWorktree(repo: string, root: string, path: string, recorded?: string): Promise<string | undefined> {
  const rootReal = real(root);
  if (!rootReal) return "the run's worktree root does not exist";
  if (lstatSync(path).isSymbolicLink()) return "its worktree path is a symlink";
  const pathReal = real(path);
  const name = pathReal?.startsWith(rootReal + sep) ? pathReal.slice(rootReal.length + 1) : "";
  if (!pathReal || !name || name.includes(sep) || !SAFE_TASK_ID.test(name)) return "its worktree is not a task directory directly under the run's worktree root";
  const repoReal = real(repo);
  if (!repoReal || repoReal === pathReal || (repoReal + sep).startsWith(pathReal + sep)) return "its worktree contains the repository";
  if (recorded && real(recorded) !== pathReal) return "the worktree its agents ran in is somewhere else";
  const listed = (await git(repo, ["worktree", "list", "--porcelain"]))
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => real(line.slice("worktree ".length)) ?? line.slice("worktree ".length));
  const index = listed.indexOf(pathReal);
  if (index === -1) return "it is not a registered git worktree";
  if (index === 0) return "it is the repository's main worktree";
  return undefined;
}

/** Disk use in bytes, not following symlinks (so seeded or linked caches are not counted). */
export async function diskUsage(path: string): Promise<number> {
  if (!existsSync(path)) return 0;
  try {
    const { stdout } = await execFileAsync("du", ["-sk", path], { maxBuffer: 1024 * 1024 });
    return (Number.parseInt(stdout.trim().split(/\s/)[0] ?? "0", 10) || 0) * 1024;
  } catch (error) {
    // du exits non-zero on unreadable entries but still prints a total.
    const stdout = (error as { stdout?: string }).stdout ?? "";
    return (Number.parseInt(stdout.trim().split(/\s/)[0] ?? "0", 10) || 0) * 1024;
  }
}

async function revParse(repo: string, ref: string): Promise<string | undefined> {
  try {
    return (await git(repo, ["rev-parse", "--verify", "-q", `${ref}^{commit}`])) || undefined;
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** Commits on a branch's first-parent line: commits it was built on, not work merged into it. */
class FirstParents {
  private readonly chains = new Map<string, Promise<Set<string>>>();
  constructor(private readonly repo: string) {}

  of(ref: string): Promise<Set<string>> {
    let chain = this.chains.get(ref);
    if (!chain) {
      chain = git(this.repo, ["rev-list", "--first-parent", ref]).then(
        (out) => new Set(out.split("\n").filter(Boolean)),
        () => new Set<string>(),
      );
      this.chains.set(ref, chain);
    }
    return chain;
  }
}

export interface BranchVerdict {
  unmerged: boolean;
  sha?: string;
  why?: string;
}

/**
 * Checks in git what the events say: the branch's tip is in no other branch (except other abandoned
 * branches), unless it is just a commit of its merge target it never built on; and no managed
 * child's commits were merged into it. Anything unclear counts as merged.
 */
export async function verifyUnmerged(
  repo: string,
  branch: string,
  target: string,
  options: { ignore?: ReadonlySet<string>; children?: readonly string[]; firstParents?: FirstParents } = {},
): Promise<BranchVerdict> {
  const firstParents = options.firstParents ?? new FirstParents(repo);
  const sha = await revParse(repo, `refs/heads/${branch}`);
  if (!sha) return { unmerged: false, why: `its branch ${branch} is missing` };
  const containing = (await git(repo, ["for-each-ref", "--contains", sha, "--format=%(refname)", "refs/heads"]))
    .split("\n")
    .map((ref) => ref.replace(/^refs\/heads\//, ""))
    .filter((name) => name && name !== branch && !options.ignore?.has(name));
  if (containing.length > 0 && !(await firstParents.of(`refs/heads/${target}`)).has(sha)) {
    return { unmerged: false, sha, why: `its commits are in ${containing[0]}` };
  }
  for (const child of options.children ?? []) {
    const childSha = await revParse(repo, `refs/heads/${child}`);
    if (!childSha || childSha === sha) continue;
    let merged: boolean;
    try {
      await git(repo, ["merge-base", "--is-ancestor", childSha, sha]);
      merged = true;
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      merged = false;
    }
    if (merged && !(await firstParents.of(sha)).has(childSha)) return { unmerged: false, sha, why: `managed child ${child}'s commits were merged into it` };
  }
  return { unmerged: true, sha };
}

interface Plan {
  verdict: TaskVerdict;
  target: string;
  children: string[];
}

function planFor(state: RunState, classification: Classification, taskId: string): Plan | undefined {
  const verdict = classification.tasks.get(taskId);
  const task = state.tasks[taskId];
  if (!verdict || !task) return undefined;
  const parent = task.spec.parent ? classification.tasks.get(task.spec.parent.taskId) : undefined;
  const target = parent?.branch ?? state.integrationBranch;
  const children = [...classification.tasks.values()].filter((other) => state.tasks[other.taskId]?.spec.parent?.taskId === taskId).map((other) => other.branch);
  return { verdict, target, children };
}

function abandonedBranches(classification: Classification): Set<string> {
  return new Set([...classification.tasks.values()].filter((task) => task.abandoned).map((task) => task.branch));
}

/** Classifies the latest state again; the reason a task is no longer prunable, if any. */
function recheck(host: PruneHost, taskId: string): string | undefined {
  const state = host.state();
  const verdict = classifyAttempts(state, { nowMs: host.now?.() ?? Date.now() }).tasks.get(taskId);
  if (!verdict?.abandoned) return `no longer abandoned (${verdict?.reason ?? "unknown task"})`;
  return undefined;
}

export async function prunePass(host: PruneHost, options: { dryRun?: boolean } = {}): Promise<PruneReport> {
  const dryRun = options.dryRun || !host.append;
  const now = host.now?.() ?? Date.now();
  const state = host.state();
  const classification = classifyAttempts(state, { nowMs: now });
  const ignore = abandonedBranches(classification);
  const firstParents = new FirstParents(host.repo);
  const report: PruneReport = { worktreeRoot: host.worktreeRoot, attempts: classification.attempts.size, abandonedAttempts: 0, items: [], branches: [], bytes: 0 };
  for (const attempt of classification.attempts.values()) if (attempt.abandoned) report.abandonedAttempts++;

  for (const verdict of classification.tasks.values()) {
    if (!verdict.abandoned || verdict.agentIds.length === 0) continue;
    const task = state.tasks[verdict.taskId];
    if (!task || task.pruned) continue;
    const path = taskWorktreePath(host.worktreeRoot, verdict.taskId);
    if (!path || !existsSync(path)) continue;
    const item: PruneItem = { kind: "abandoned", taskId: verdict.taskId, agentIds: verdict.agentIds, worktree: path, branch: verdict.branch, bytes: 0, status: "kept" };
    report.items.push(item);
    const settled = verdict.settledAt ? Date.parse(verdict.settledAt) : Number.NaN;
    if (host.minSettledMs && !(now - settled >= host.minSettledMs)) {
      item.why = "settled too recently; a later pass takes it";
      continue;
    }
    const unsafe = await unsafeWorktree(host.repo, host.worktreeRoot, path, verdict.worktree);
    if (unsafe) {
      item.why = unsafe;
      continue;
    }
    const plan = planFor(state, classification, verdict.taskId)!;
    const branch = await verifyUnmerged(host.repo, verdict.branch, plan.target, { ignore, children: plan.children, firstParents });
    if (!branch.unmerged) {
      item.why = branch.why;
      continue;
    }
    item.bytes = await diskUsage(path);
    if (dryRun) {
      item.status = "would prune";
      report.bytes += item.bytes;
      continue;
    }
    if (host.claim && !host.claim(verdict.taskId)) {
      item.why = "in use";
      continue;
    }
    try {
      await removeWorktree(host, item, plan, ignore);
      if (item.status === "pruned") report.bytes += item.bytes;
    } finally {
      host.release?.(verdict.taskId);
    }
  }

  await pruneMerged(host, report, dryRun);
  await pruneBranches(host, report, classification, ignore, firstParents, now, dryRun);
  await pruneMergedBranches(host, report, now, dryRun);
  return report;
}

/** Whether the events say the task's branch merged (or was already contained in its target). */
function mergedTask(state: RunState, task: TaskNode): boolean {
  if (task.status !== "done") return false;
  return task.mergeSha !== undefined || state.merges.some((merge) => merge.taskId === task.spec.id && (merge.status === "merged" || merge.status === "skipped"));
}

/** The branch a task merges into: its managed caller's, or the integration branch. */
function mergeTargetOf(state: RunState, task: TaskNode): string {
  const parent = task.spec.parent ? state.tasks[task.spec.parent.taskId] : undefined;
  return parent ? taskBranchOf(state, parent) : state.integrationBranch;
}

async function isAncestor(repo: string, ref: string, of: string): Promise<boolean> {
  try {
    await git(repo, ["merge-base", "--is-ancestor", ref, of]);
    return true;
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    return false;
  }
}

/**
 * Why a merged task's worktree must stay, checked in git and the latest state: it must be a safe
 * task worktree, every commit in it (its HEAD and its branch) must be in the branch it merged into,
 * and no managed child may still merge into it. `ignoredOnly` (cleaning) needs only the first and
 * last. `dirty`: something is uncommitted or untracked (ignored files aside), which a removal
 * snapshots to the task's WIP ref first.
 */
async function mergedUnsafe(host: PruneHost, taskId: string, path: string, ignoredOnly: boolean): Promise<{ why?: string; sha?: string; dirty?: boolean }> {
  const state = host.state();
  const task = state.tasks[taskId];
  if (!task || !mergedTask(state, task)) return { why: "no longer merged" };
  for (const id of state.taskOrder) {
    const child = state.tasks[id];
    if (child?.spec.parent?.taskId === taskId && child.status !== "done" && child.status !== "cancelled") return { why: `managed child ${id} may still merge into it` };
  }
  const worker = task.agentIds.map((id) => state.agents[id]).find((agent) => agent?.worktree);
  const unsafe = await unsafeWorktree(host.repo, host.worktreeRoot, path, worker?.worktree);
  if (unsafe) return { why: unsafe };
  if (ignoredOnly) return {};
  const target = mergeTargetOf(state, task);
  const branch = taskBranchOf(state, task);
  const sha = await revParse(host.repo, `refs/heads/${branch}`);
  if (!(await revParse(host.repo, `refs/heads/${target}`))) return { why: `the branch it merged into, ${target}, is missing` };
  if (sha && !(await isAncestor(host.repo, sha, `refs/heads/${target}`))) return { why: `its branch has commits that are not in ${target}`, sha };
  const head = await revParse(path, "HEAD");
  if (!head || !(await isAncestor(host.repo, head, `refs/heads/${target}`))) return { why: `its checkout has commits that are not in ${target}`, sha };
  if ((await git(path, ["status", "--porcelain", "--untracked-files=all"])).trim()) return { sha, dirty: true };
  return { sha };
}

/** Removes (or cleans) the worktrees of merged tasks, per `host.merged`. */
async function pruneMerged(host: PruneHost, report: PruneReport, dryRun: boolean): Promise<void> {
  const policy = host.merged ?? "keep";
  if (policy === "keep") return;
  const state = host.state();
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (!task || task.pruned || (policy === "clean" && task.worktreeCleaned) || !mergedTask(state, task)) continue;
    const agentIds = task.agentIds.filter((agentId) => state.agents[agentId]?.role === "worker");
    const path = taskWorktreePath(host.worktreeRoot, id);
    if (agentIds.length === 0 || !path || !existsSync(path)) continue;
    const item: PruneItem = { kind: "merged", taskId: id, agentIds, worktree: path, branch: taskBranchOf(state, task), bytes: 0, status: "kept" };
    report.items.push(item);
    const first = await mergedUnsafe(host, id, path, policy === "clean");
    if (first.why) {
      item.why = first.why;
      continue;
    }
    if (dryRun) {
      item.status = policy === "clean" ? "would clean" : "would prune";
      if (policy === "remove") {
        item.bytes = await diskUsage(path);
        report.bytes += item.bytes;
      }
      continue;
    }
    if (host.claim && !host.claim(id)) {
      item.why = "in use";
      continue;
    }
    try {
      // Checked again, last thing before deleting.
      const last = await mergedUnsafe(host, id, path, policy === "clean");
      if (last.why) {
        item.why = last.why;
        continue;
      }
      if (policy === "clean") await cleanIgnored(host, item);
      else await removeMergedWorktree(host, item, last.sha, last.dirty === true);
      report.bytes += item.bytes;
    } finally {
      host.release?.(id);
    }
  }
}

/** `git clean -fdX`: removes only gitignored files and directories, never tracked or untracked work. */
async function cleanIgnored(host: PruneHost, item: PruneItem): Promise<void> {
  const before = await diskUsage(item.worktree);
  try {
    await git(item.worktree, ["clean", "-fdX"]);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    item.status = "failed";
    item.why = `git clean failed: ${error.stderr.trim() || error.message}`;
    return;
  }
  item.bytes = Math.max(0, before - (await diskUsage(item.worktree)));
  item.status = "cleaned";
  host.append?.({ type: "worktree_cleaned", taskId: item.taskId, worktree: item.worktree, bytes: item.bytes, by: host.by });
}

/**
 * A clean worktree goes with plain `git worktree remove`, which refuses on its own if anything
 * changed meanwhile. A dirty one (tool side effects such as rewritten import files, or files the
 * worker never committed) is snapshotted to the task's WIP ref first, then removed with --force,
 * as abandoned attempts are; the ref lives as long as the branch.
 */
async function removeMergedWorktree(host: PruneHost, item: PruneItem, branchSha: string | undefined, dirty: boolean): Promise<void> {
  item.bytes = await diskUsage(item.worktree);
  if (dirty) {
    try {
      // No new snapshot: the files are already in HEAD or in the existing WIP ref.
      const wipSha = await snapshotWorktree(item.worktree, wipRef(host.runId, item.taskId), `octoswarm: uncommitted files of merged task ${item.taskId}, kept before its worktree was pruned`);
      item.wipSha = wipSha ?? (await revParse(host.repo, wipRef(host.runId, item.taskId)));
    } catch (error) {
      item.status = "failed";
      item.bytes = 0;
      item.why = `could not snapshot its uncommitted files: ${error instanceof Error ? error.message : String(error)}`;
      return;
    }
  }
  try {
    await git(host.repo, ["worktree", "remove", ...(dirty ? ["--force"] : []), item.worktree]);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    item.status = "failed";
    item.bytes = 0;
    item.why = `git would not remove it: ${error.stderr.trim() || error.message}`;
    return;
  }
  await git(host.repo, ["worktree", "prune"]).catch(() => undefined);
  item.status = "pruned";
  host.append?.({
    type: "attempt_pruned",
    taskId: item.taskId,
    agentIds: item.agentIds,
    worktree: item.worktree,
    branch: item.branch,
    ...(branchSha ? { branchSha } : {}),
    ...(item.wipSha ? { wipSha: item.wipSha } : {}),
    bytes: item.bytes,
    by: host.by,
    reason: "merged",
  });
}

/** Deletes branches of merged tasks pruned at least `retentionDays` ago, when git still finds them merged. */
async function pruneMergedBranches(host: PruneHost, report: PruneReport, now: number, dryRun: boolean): Promise<void> {
  const state = host.state();
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (task?.pruned?.reason !== "merged" || task.branchPruned) continue;
    if (now - Date.parse(task.pruned.ts) < host.retentionDays * DAY_MS) continue;
    const item: BranchItem = { kind: "merged", taskId: id, branch: task.pruned.branch, status: "kept" };
    report.branches.push(item);
    const path = taskWorktreePath(host.worktreeRoot, id);
    if (!path || existsSync(path)) {
      item.why = "its worktree exists again";
      continue;
    }
    const target = mergeTargetOf(state, task);
    const sha = await revParse(host.repo, `refs/heads/${item.branch}`);
    item.sha = sha;
    if (!sha) {
      item.why = "it is already gone";
      continue;
    }
    if (!(await isAncestor(host.repo, sha, `refs/heads/${target}`))) {
      item.why = `it has commits that are not in ${target}`;
      continue;
    }
    if (dryRun) {
      item.status = "would delete";
      continue;
    }
    if (host.claim && !host.claim(id)) {
      item.why = "in use";
      continue;
    }
    try {
      // Deletes only if the branch still points where it was checked.
      await git(host.repo, ["update-ref", "-d", `refs/heads/${item.branch}`, sha]);
      await git(host.repo, ["update-ref", "-d", wipRef(host.runId, id)]).catch(() => undefined);
      item.status = "deleted";
      host.append?.({ type: "branch_pruned", taskId: id, branch: item.branch, sha, reason: "merged" });
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      item.why = `could not delete it: ${error.stderr.trim() || error.message}`;
    } finally {
      host.release?.(id);
    }
  }
}

async function removeWorktree(host: PruneHost, item: PruneItem, plan: Plan, ignore: Set<string>): Promise<void> {
  const { repo } = host;
  try {
    const wipSha = await snapshotWorktree(item.worktree, wipRef(host.runId, item.taskId), `octoswarm: work in progress of ${item.taskId}, kept before its worktree was pruned`);
    if (wipSha) item.wipSha = wipSha;
  } catch (error) {
    item.status = "failed";
    item.why = `could not snapshot its uncommitted files: ${error instanceof Error ? error.message : String(error)}`;
    return;
  }
  // The state may have moved on while the snapshot ran: check everything again, last thing before deleting.
  const branch = await verifyUnmerged(repo, item.branch, plan.target, { ignore, children: plan.children, firstParents: new FirstParents(repo) });
  const changed = recheck(host, item.taskId) ?? (branch.unmerged ? await unsafeWorktree(repo, host.worktreeRoot, item.worktree, plan.verdict.worktree) : branch.why);
  if (changed) {
    item.why = changed;
    return;
  }
  try {
    await git(repo, ["worktree", "remove", "--force", item.worktree]);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    // rmSync removes symlinks themselves, never what they point to.
    if (existsSync(item.worktree) && !lstatSync(item.worktree).isSymbolicLink()) rmSync(item.worktree, { recursive: true, force: true });
  }
  await git(repo, ["worktree", "prune"]).catch(() => undefined);
  if (existsSync(item.worktree)) {
    item.status = "failed";
    item.why = "its worktree could not be removed";
    return;
  }
  item.status = "pruned";
  host.append?.({
    type: "attempt_pruned",
    taskId: item.taskId,
    agentIds: item.agentIds,
    worktree: item.worktree,
    branch: item.branch,
    ...(branch.sha ? { branchSha: branch.sha } : {}),
    ...(item.wipSha ? { wipSha: item.wipSha } : {}),
    bytes: item.bytes,
    by: host.by,
  });
}

/** Deletes branches of tasks pruned at least `retentionDays` ago that are still abandoned and unmerged. */
async function pruneBranches(host: PruneHost, report: PruneReport, classification: Classification, ignore: Set<string>, firstParents: FirstParents, now: number, dryRun: boolean): Promise<void> {
  const state = host.state();
  for (const verdict of classification.tasks.values()) {
    const task = state.tasks[verdict.taskId];
    if (!task?.pruned || task.branchPruned) continue;
    if (now - Date.parse(task.pruned.ts) < host.retentionDays * DAY_MS) continue;
    if (task.pruned.reason === "merged") continue;
    const item: BranchItem = { kind: "abandoned", taskId: verdict.taskId, branch: task.pruned.branch, status: "kept" };
    report.branches.push(item);
    if (!verdict.abandoned) {
      item.why = `no longer abandoned (${verdict.reason})`;
      continue;
    }
    const path = taskWorktreePath(host.worktreeRoot, verdict.taskId);
    if (!path || existsSync(path)) {
      item.why = "its worktree exists again";
      continue;
    }
    const plan = planFor(state, classification, verdict.taskId)!;
    const branch = await verifyUnmerged(host.repo, item.branch, plan.target, { ignore, children: plan.children, firstParents });
    item.sha = branch.sha;
    if (!branch.unmerged || !branch.sha) {
      item.why = branch.why;
      continue;
    }
    if (dryRun) {
      item.status = "would delete";
      continue;
    }
    if (host.claim && !host.claim(verdict.taskId)) {
      item.why = "in use";
      continue;
    }
    try {
      const changed = recheck(host, verdict.taskId);
      if (changed) {
        item.why = changed;
        continue;
      }
      // Deletes only if the branch still points where it was checked.
      await git(host.repo, ["update-ref", "-d", `refs/heads/${item.branch}`, branch.sha]);
      await git(host.repo, ["update-ref", "-d", wipRef(host.runId, verdict.taskId)]).catch(() => undefined);
      item.status = "deleted";
      host.append?.({ type: "branch_pruned", taskId: verdict.taskId, branch: item.branch, sha: branch.sha });
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      item.why = `could not delete it: ${error.stderr.trim() || error.message}`;
    } finally {
      host.release?.(verdict.taskId);
    }
  }
}
