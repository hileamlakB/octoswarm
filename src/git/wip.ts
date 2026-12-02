/**
 * Snapshots of a worker's uncommitted files on refs outside every branch, so a lost worktree
 * (reboot, cleaned /tmp) does not lose work, and nothing unfinished enters the task's history.
 */
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GitError, commitAll, git } from "./git.js";

export function wipRef(runId: string, taskId: string): string {
  return `refs/octoswarm/wip/${runId}/${taskId}`;
}

async function treeOf(cwd: string, ref: string): Promise<string | undefined> {
  try {
    return await git(cwd, ["rev-parse", "--verify", "-q", `${ref}^{tree}`]);
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/**
 * Commits the worktree's files (tracked and untracked, minus ignored) through a throwaway index,
 * leaving the real index and branch alone. Returns the new sha, or undefined when nothing changed
 * since HEAD or since the previous snapshot.
 */
export async function snapshotWorktree(cwd: string, ref: string, message: string): Promise<string | undefined> {
  const index = join(tmpdir(), `octoswarm-wip-${process.pid}-${Date.now()}.index`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  try {
    await git(cwd, ["read-tree", "HEAD"], env);
    await git(cwd, ["add", "-A"], env);
    const tree = await git(cwd, ["write-tree"], env);
    if (tree === (await treeOf(cwd, "HEAD")) || tree === (await treeOf(cwd, ref))) return undefined;
    const sha = await git(cwd, ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost", "commit-tree", tree, "-p", "HEAD", "-m", message]);
    await git(cwd, ["update-ref", ref, sha]);
    return sha;
  } finally {
    rmSync(index, { force: true });
  }
}

/** Puts a snapshot's files back into a worktree on top of its branch; `keep` commits them. */
export async function restoreSnapshot(cwd: string, sha: string, keep: boolean): Promise<void> {
  await git(cwd, ["checkout", sha, "--", "."]);
  if (keep) await commitAll(cwd, "octoswarm: restore work in progress");
  else await git(cwd, ["reset", "-q"]);
}

/** Best-effort push of refs to origin; returns false (and the reason) when it cannot. */
export async function pushRefs(repo: string, refs: string[]): Promise<{ ok: boolean; error?: string }> {
  try {
    const remotes = await git(repo, ["remote"]);
    if (!remotes.split("\n").includes("origin")) return { ok: false, error: "no origin remote" };
    await git(repo, ["push", "-q", "origin", ...refs.map((ref) => `+${ref}:${ref}`)]);
    return { ok: true };
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    return { ok: false, error: error.message };
  }
}
