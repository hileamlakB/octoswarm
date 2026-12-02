/**
 * Removing a run's worktrees and branches once their work is safe elsewhere: landed on the
 * user's branch, or kept on the integration and memory branches.
 */
import { existsSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { GitError, git } from "./git.js";

export const CLEANUP_POLICIES = ["on-success", "always", "never"] as const;
export type CleanupPolicy = (typeof CLEANUP_POLICIES)[number];

export interface CleanupResult {
  worktrees: string[];
  branches: string[];
}

/** Removes every worktree under `runRoot` except the named ones, then the directory if empty. */
export async function removeRunWorktrees(repo: string, runRoot: string, keep: string[] = []): Promise<string[]> {
  if (!existsSync(runRoot)) return [];
  const removed: string[] = [];
  for (const name of readdirSync(runRoot)) {
    if (keep.includes(name)) continue;
    const path = join(runRoot, name);
    try {
      await git(repo, ["worktree", "remove", "--force", path]);
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      if (existsSync(join(path, ".git"))) throw error;
    }
    removed.push(name);
  }
  await git(repo, ["worktree", "prune"]);
  if (existsSync(runRoot) && readdirSync(runRoot).length === 0) rmdirSync(runRoot);
  return removed;
}

/** Deletes `octoswarm/<run>/*` branches except the named ones. */
export async function deleteRunBranches(repo: string, runId: string, keep: string[]): Promise<string[]> {
  const listed = await git(repo, ["for-each-ref", "--format=%(refname:short)", `refs/heads/octoswarm/${runId}/`]);
  const branches = listed.split("\n").filter((branch) => branch && !keep.includes(branch));
  if (branches.length > 0) await git(repo, ["branch", "-D", ...branches]);
  return branches;
}
