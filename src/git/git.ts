import { execFile } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DiffStatFile } from "../events/types.js";
import { logger } from "../log.js";
import { contendedLock, lockTiming, removeIfStale } from "./locks.js";

const execFileAsync = promisify(execFile);
const MAX_BUFFER = 32 * 1024 * 1024;

export class GitError extends Error {
  constructor(
    readonly args: string[],
    readonly stderr: string,
    readonly code: number | string | undefined,
  ) {
    super(`git ${args.join(" ")} failed (${code}): ${stderr.trim()}`);
    this.name = "GitError";
  }
}

async function gitOnce(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, { cwd, maxBuffer: MAX_BUFFER, env });
    return stdout.trim();
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: string; code?: number | string };
    if (failure.stderr === undefined) throw error;
    throw new GitError(args, failure.stderr, failure.code);
  }
}

/**
 * Runs git in `cwd`. A command that finds its lock file taken is tried again (see `lockTiming`):
 * right away after removing the lock when no live git process could own it, otherwise after a wait.
 * A command that cannot take a lock stops without updating what that lock guards.
 */
export async function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await gitOnce(cwd, args, env);
    } catch (error) {
      const lock = error instanceof GitError ? contendedLock(error.stderr, cwd) : undefined;
      const delayMs = lockTiming.retryDelaysMs[attempt];
      if (!lock || delayMs === undefined) throw error;
      if (await removeIfStale(lock)) {
        logger.warn("Removed a stale git lock no running git process holds", { lock, command: `git ${args[0] ?? ""}` });
        continue;
      }
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

export async function repoRoot(cwd: string): Promise<string> {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

export async function headSha(cwd: string, ref = "HEAD"): Promise<string> {
  return git(cwd, ["rev-parse", ref]);
}

export async function branchExists(repo: string, branch: string): Promise<boolean> {
  try {
    await git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/** Absolute path of the shared .git directory (the same for all worktrees). */
export async function commonDir(repo: string): Promise<string> {
  const dir = await git(repo, ["rev-parse", "--git-common-dir"]);
  return isAbsolute(dir) ? dir : resolve(repo, dir);
}

/** Creates (or reuses) a worktree at `path` on `branch`, branching from `base` if new. */
export async function ensureWorktree(repo: string, path: string, branch: string, base: string): Promise<void> {
  if (existsSync(join(path, ".git"))) return;
  mkdirSync(dirname(path), { recursive: true });
  if (await branchExists(repo, branch)) await git(repo, ["worktree", "add", path, branch]);
  else await git(repo, ["worktree", "add", "-b", branch, path, base]);
}

/**
 * Creates (or reuses) a worktree on `branch` with history unrelated to the product: a new
 * branch starts from an empty commit, so nothing on it can be merged into the product by accident.
 */
export async function ensureOrphanWorktree(repo: string, path: string, branch: string, message: string): Promise<void> {
  if (existsSync(join(path, ".git"))) return;
  mkdirSync(dirname(path), { recursive: true });
  if (!(await branchExists(repo, branch))) {
    const emptyTree = await git(repo, ["hash-object", "-t", "tree", "/dev/null"]);
    const root = await git(repo, ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost", "commit-tree", emptyTree, "-m", message]);
    await git(repo, ["branch", branch, root]);
  }
  await git(repo, ["worktree", "add", path, branch]);
}

export async function commitCount(cwd: string, base: string, head = "HEAD"): Promise<number> {
  return Number(await git(cwd, ["rev-list", "--count", `${base}..${head}`]));
}

export async function diffStat(cwd: string, base: string, head = "HEAD"): Promise<DiffStatFile[]> {
  const output = await git(cwd, ["diff", "--numstat", `${base}...${head}`]);
  if (!output) return [];
  return output.split("\n").map((line) => {
    const [added, removed, ...pathParts] = line.split("\t");
    return {
      path: pathParts.join("\t"),
      added: added === "-" ? 0 : Number(added),
      removed: removed === "-" ? 0 : Number(removed),
    };
  });
}

/** True when `ancestor` is reachable from `descendant` (an already-merged branch, or a fast-forward). */
export async function isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

export async function changedFiles(cwd: string, base: string, head: string): Promise<string[]> {
  const output = await git(cwd, ["diff", "--name-only", `${base}...${head}`]);
  return output ? output.split("\n") : [];
}

export async function currentBranch(cwd: string): Promise<string | undefined> {
  const name = await git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  return name === "HEAD" ? undefined : name;
}

export async function isClean(cwd: string): Promise<boolean> {
  return (await git(cwd, ["status", "--porcelain"])) === "";
}

export async function commitAll(cwd: string, message: string, paths: string[] = ["-A"]): Promise<boolean> {
  await git(cwd, ["add", ...paths]);
  if ((await git(cwd, ["diff", "--cached", "--name-only"])) === "") return false;
  await git(cwd, ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost", "commit", "-q", "-m", message]);
  return true;
}

/**
 * Commits what a worker left uncommitted: tracked edits and deletions, and new files. New symlinks
 * stay out: a link such as `node_modules -> ../../node_modules` is a file, so it slips past a
 * `node_modules/` ignore pattern, and it points outside the worktree.
 */
export async function commitLeftovers(cwd: string, message: string): Promise<{ committed: string[]; skipped: string[]; truncated: string[] }> {
  const untracked = (await git(cwd, ["ls-files", "--others", "--exclude-standard", "-z"])).split("\0").filter(Boolean);
  const skipped = untracked.filter((path) => lstatSync(join(cwd, path)).isSymbolicLink());
  const added = untracked.filter((path) => !skipped.includes(path));
  await git(cwd, ["add", "-u"]);
  const modified = (await git(cwd, ["diff", "--cached", "--name-only", "-z", "--diff-filter=M"])).split("\0").filter(Boolean);
  const truncated = await truncatedFiles(cwd, modified);
  for (let i = 0; i < truncated.length; i += 200) await git(cwd, ["checkout", "HEAD", "--", ...truncated.slice(i, i + 200)]);
  for (let i = 0; i < added.length; i += 200) await git(cwd, ["add", "--", ...added.slice(i, i + 200)]);
  const committed = (await git(cwd, ["diff", "--cached", "--name-only", "-z"])).split("\0").filter(Boolean);
  if (committed.length > 0) await git(cwd, ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost", "commit", "-q", "-m", message]);
  return { committed, skipped, truncated };
}

/** Tracked files that are empty now but not in HEAD: a write cut short by a full disk or a kill, not an edit. */
async function truncatedFiles(cwd: string, paths: string[]): Promise<string[]> {
  const truncated: string[] = [];
  for (const path of paths) {
    const info = lstatSync(join(cwd, path), { throwIfNoEntry: false });
    if (!info?.isFile() || info.size !== 0) continue;
    const before = Number(await git(cwd, ["cat-file", "-s", `HEAD:${path}`]).catch(() => "0"));
    if (before > 0) truncated.push(path);
  }
  return truncated;
}

/** `resolved`: conflicted files the merge's resolver settled without an agent. */
export type MergeResult = { status: "merged"; sha: string; resolved?: string[] } | { status: "conflict"; files: string[]; resolved?: string[] };

/**
 * Settles what it can of a conflicted merge in progress and returns the files still conflicted;
 * the merge commits when none are left.
 */
export type ConflictResolver = (files: string[]) => Promise<{ resolved: string[]; remaining: string[] }>;

const COMMIT_IDENTITY = ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost"];

/** Merges `branch` into the checkout at `cwd`. On conflict the merge is aborted and the files reported. */
export async function mergeBranch(cwd: string, branch: string, message: string, resolve?: ConflictResolver): Promise<MergeResult> {
  try {
    await git(cwd, [...COMMIT_IDENTITY, "merge", "--no-ff", "-m", message, branch]);
    return { status: "merged", sha: await headSha(cwd) };
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    const files = (await git(cwd, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
    if (files.length === 0) throw error;
    const settled = resolve ? await resolve(files) : { resolved: [], remaining: files };
    if (settled.remaining.length === 0) {
      await git(cwd, [...COMMIT_IDENTITY, "commit", "-q", "--no-edit", "-m", message]);
      return { status: "merged", sha: await headSha(cwd), resolved: settled.resolved };
    }
    await git(cwd, ["merge", "--abort"]);
    return { status: "conflict", files: settled.remaining, ...(settled.resolved.length > 0 ? { resolved: settled.resolved } : {}) };
  }
}

/** Adds patterns to the shared info/exclude so worker scratch files never get committed. */
export async function excludePatterns(repo: string, patterns: string[]): Promise<void> {
  const path = join(await commonDir(repo), "info", "exclude");
  mkdirSync(dirname(path), { recursive: true });
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const missing = patterns.filter((pattern) => !current.split("\n").includes(pattern));
  if (missing.length > 0) appendFileSync(path, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
}

export const OCTOSWARM_IDENTITY = { name: "Octoswarm", email: "octoswarm@localhost" } as const;

const IDENTITY_KEYS = [
  { key: "user.name", env: ["GIT_AUTHOR_NAME", "GIT_COMMITTER_NAME"], value: OCTOSWARM_IDENTITY.name },
  { key: "user.email", env: ["GIT_AUTHOR_EMAIL", "GIT_COMMITTER_EMAIL"], value: OCTOSWARM_IDENTITY.email },
] as const;

async function configValue(cwd: string, key: string): Promise<string | undefined> {
  try {
    return (await git(cwd, ["config", "--get", key])) || undefined;
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

export interface GitIdentity {
  /** "Name <email>" commits in `cwd` would use; unset when git refuses to commit. */
  ident?: string;
  /** Git's refusal, when it refuses. */
  error?: string;
  /** Keys set neither in config nor in the GIT_AUTHOR_* / GIT_COMMITTER_* environment (git may still guess them). */
  missing: string[];
}

export async function gitIdentity(cwd: string): Promise<GitIdentity> {
  const missing: string[] = [];
  for (const { key, env } of IDENTITY_KEYS) {
    if ((await configValue(cwd, key)) === undefined && !env.every((name) => process.env[name])) missing.push(key);
  }
  try {
    await git(cwd, ["var", "GIT_AUTHOR_IDENT"]);
    const ident = (await git(cwd, ["var", "GIT_COMMITTER_IDENT"])).replace(/\s+\d+\s+[+-]\d{4}$/, "");
    return { ident, missing };
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    const reason = error.stderr.trim().split("\n").filter(Boolean).at(-1) ?? error.message;
    return { error: reason, missing };
  }
}

/**
 * Makes sure git can commit in `repo`: the run's setup commits (the memory branch) and its agents'
 * commits in worktrees, which share the repo config. When git has no usable identity (no
 * user.name / user.email and a host name it cannot guess an address from), sets a repo-local
 * Octoswarm one and returns the keys it set. An identity git already has, guessed or not, is left
 * alone so the user's own commits in the repository keep their author.
 */
export async function ensureGitIdentity(repo: string): Promise<string[]> {
  const before = await gitIdentity(repo);
  if (before.ident) return [];
  for (const { key, value } of IDENTITY_KEYS) if (before.missing.includes(key)) await git(repo, ["config", "--local", key, value]);
  const after = before.missing.length > 0 ? await gitIdentity(repo) : before;
  if (!after.ident) {
    throw new Error(`git cannot commit in ${repo}: ${after.error ?? "no usable identity"}. Set user.name and user.email (git config user.name "..."; git config user.email "...") and run again.`);
  }
  return before.missing;
}

export async function gitVersion(): Promise<string> {
  const { stdout } = await execFileAsync("git", ["--version"]);
  return stdout.trim();
}

/** Locks older than this are left by a killed git process, not held by a live one. */
const STALE_LOCK_MS = 30_000;

/**
 * Puts a worktree back in a usable state after a crash: removes stale index locks, aborts a
 * merge in progress and, with `discardChanges`, drops uncommitted changes. Returns what it did.
 */
export async function reconcileWorktree(cwd: string, options: { discardChanges: boolean }): Promise<string[]> {
  if (!existsSync(join(cwd, ".git"))) return [];
  const done: string[] = [];
  const lock = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "index.lock"]));
  if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > STALE_LOCK_MS) {
    rmSync(lock, { force: true });
    done.push("removed a stale index.lock");
  }
  const mergeHead = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "MERGE_HEAD"]));
  if (existsSync(mergeHead)) {
    await git(cwd, ["merge", "--abort"]);
    done.push("aborted an unfinished merge");
  }
  if (options.discardChanges && (await git(cwd, ["status", "--porcelain"])) !== "") {
    await git(cwd, ["reset", "-q", "--hard", "HEAD"]);
    await git(cwd, ["clean", "-fdq"]);
    done.push("discarded uncommitted changes");
  }
  return done;
}
