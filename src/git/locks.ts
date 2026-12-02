/**
 * Git lock files (`index.lock`, `HEAD.lock`, `refs/**\/*.lock`) left by a killed git process.
 * Git never removes another process's lock, so one left by a SIGKILL blocks every later command in
 * that checkout. A lock is stale when no running git process could own it: none runs in (or names)
 * the checkout the lock belongs to. Where the platform cannot say where git processes run, a lock
 * older than `lockTiming.staleAfterMs` is taken as stale.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const lockTiming = {
  /** Without process information, a lock older than this is stale. */
  staleAfterMs: 10 * 60_000,
  /** Waits between tries of a git command that found its lock taken: 5 retries over about 10 s. */
  retryDelaysMs: [500, 1000, 2000, 3000, 3500],
};

const CONTENDED = /Unable to create '([^']+\.lock)': File exists/;

/** The lock a failed git command could not take, from its stderr; undefined for any other failure. */
export function contendedLock(stderr: string, cwd: string): string | undefined {
  const path = CONTENDED.exec(stderr)?.[1];
  if (!path) return undefined;
  return isAbsolute(path) ? path : resolve(cwd, path);
}

interface GitProcess {
  pid: number;
  /** Undefined when it cannot be read (another user's process, no lsof). */
  cwd?: string;
  args: string[];
}

function isGitCommand(argv0: string | undefined): boolean {
  const name = basename(argv0 ?? "");
  return name === "git" || name.startsWith("git-");
}

function procProcesses(): GitProcess[] {
  const found: GitProcess[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let args: string[];
    try {
      args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0").filter(Boolean);
    } catch {
      continue;
    }
    if (!isGitCommand(args[0])) continue;
    let cwd: string | undefined;
    try {
      cwd = readlinkSync(`/proc/${entry}/cwd`);
    } catch (error) {
      // Gone since it was listed; another user's process stays, with its cwd unknown.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      cwd = undefined;
    }
    found.push({ pid: Number(entry), cwd, args });
  }
  return found;
}

async function psProcesses(): Promise<GitProcess[]> {
  const { stdout } = await execFileAsync("ps", ["-axww", "-o", "pid=,args="], { maxBuffer: 16 * 1024 * 1024 });
  const found: GitProcess[] = [];
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const args = (match[2] as string).split(/\s+/).filter(Boolean);
    if (isGitCommand(args[0]) && Number(match[1]) !== process.pid) found.push({ pid: Number(match[1]), args });
  }
  if (found.length === 0) return found;
  let listing: string;
  try {
    listing = (await execFileAsync("lsof", ["-a", "-d", "cwd", "-Fn", "-p", found.map((item) => item.pid).join(",")])).stdout;
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stdout?: string };
    // No lsof: where these processes run is unknown.
    if (failure.code === "ENOENT" || failure.stdout === undefined) return found;
    // lsof exits 1 when a listed process has gone; what it printed still holds.
    listing = failure.stdout;
  }
  let pid: number | undefined;
  for (const line of listing.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== undefined) {
      const item = found.find((candidate) => candidate.pid === pid);
      if (item) item.cwd = line.slice(1);
    }
  }
  // lsof lists every process it can see; one it did not list has exited.
  return found.filter((item) => item.cwd !== undefined);
}

/** Running git processes; undefined when this platform cannot list them. */
async function gitProcesses(): Promise<GitProcess[] | undefined> {
  try {
    return existsSync("/proc/self/cmdline") ? procProcesses() : await psProcesses();
  } catch {
    return undefined;
  }
}

/** Directories whose git processes could own a lock, minus subdirectories that are other checkouts. */
interface LockScope {
  dirs: string[];
  except: string[];
  /** A ref lock: every worktree's processes could hold it, but git holds one only for an instant. */
  shared?: boolean;
}

function realVariants(paths: (string | undefined)[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    if (!path) continue;
    out.add(resolve(path));
    try {
      out.add(realpathSync(path));
    } catch {
      // A checkout that is gone has no real path.
    }
  }
  return [...out];
}

function within(path: string, dir: string): boolean {
  const rel = relative(dir, path);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isGitDir(dir: string): boolean {
  return existsSync(join(dir, "HEAD")) && (existsSync(join(dir, "commondir")) || existsSync(join(dir, "objects")));
}

/** The checkout of a linked worktree's git dir (`.git/worktrees/<name>`), from its `gitdir` file. */
function linkedCheckout(gitDir: string): string | undefined {
  try {
    const pointer = readFileSync(join(gitDir, "gitdir"), "utf8").trim();
    return pointer ? dirname(isAbsolute(pointer) ? pointer : resolve(gitDir, pointer)) : undefined;
  } catch {
    return undefined;
  }
}

function linkedWorktrees(commonDir: string): { gitDir: string; checkout?: string }[] {
  const dir = join(commonDir, "worktrees");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).map((name) => ({ gitDir: join(dir, name), checkout: linkedCheckout(join(dir, name)) }));
}

/**
 * Where a git process that could hold `lock` runs. A linked worktree's own locks: that checkout.
 * The main checkout's index and HEAD: the main checkout (its linked worktrees excepted, even when
 * they sit inside it). Refs are shared, so a ref lock: the repository and every worktree.
 */
export function lockScope(lock: string): LockScope {
  let gitDir = dirname(lock);
  while (!isGitDir(gitDir) && dirname(gitDir) !== gitDir) gitDir = dirname(gitDir);
  if (!isGitDir(gitDir)) return { dirs: realVariants([dirname(lock)]), except: [] };
  if (existsSync(join(gitDir, "commondir"))) return { dirs: realVariants([gitDir, linkedCheckout(gitDir)]), except: [] };
  const rel = relative(gitDir, lock);
  const main = basename(gitDir) === ".git" ? dirname(gitDir) : undefined;
  const linked = linkedWorktrees(gitDir);
  if (rel.startsWith(`refs${sep}`) || rel === "packed-refs.lock") {
    return { dirs: realVariants([gitDir, main, ...linked.flatMap((worktree) => [worktree.gitDir, worktree.checkout])]), except: [], shared: true };
  }
  return { dirs: realVariants([gitDir, main]), except: realVariants(linked.map((worktree) => worktree.checkout)) };
}

function inScope(path: string, scope: LockScope): boolean {
  return scope.dirs.some((dir) => within(path, dir)) && !scope.except.some((dir) => within(path, dir));
}

type Owner = "live" | "none" | "unknown";

function owner(processes: GitProcess[] | undefined, scope: LockScope): Owner {
  if (!processes) return "unknown";
  let unknown = false;
  for (const item of processes) {
    if (item.cwd !== undefined && inScope(item.cwd, scope)) return "live";
    const paths = item.args.slice(1).map((arg) => arg.slice(arg.indexOf("=") + 1)).filter((arg) => isAbsolute(arg));
    if (paths.some((path) => inScope(path, scope))) return "live";
    if (item.cwd === undefined) unknown = true;
  }
  return unknown ? "unknown" : "none";
}

/**
 * No git process could own the lock; or it is older than `staleAfterMs` and either nothing tells
 * where git processes run or it is a ref lock (in a busy repository some git process always runs).
 */
function stale(lock: string, info: { mtimeMs: number }, processes: GitProcess[] | undefined, now: number): boolean {
  const scope = lockScope(lock);
  const who = owner(processes, scope);
  if (who === "none") return true;
  return (who === "unknown" || scope.shared === true) && now - info.mtimeMs > lockTiming.staleAfterMs;
}

/** Removes `lock` if it is the same file that was judged stale. */
function removeLock(lock: string, judged: { ino: number; mtimeMs: number }): boolean {
  const now = statSync(lock, { throwIfNoEntry: false });
  if (!now || now.ino !== judged.ino || now.mtimeMs !== judged.mtimeMs) return false;
  rmSync(lock, { force: true });
  return true;
}

/** Removes `lock` when no live git process could own it. Returns whether it did. */
export async function removeIfStale(lock: string, now = Date.now()): Promise<boolean> {
  const info = statSync(lock, { throwIfNoEntry: false });
  if (!info?.isFile()) return false;
  if (!stale(lock, info, await gitProcesses(), now)) return false;
  return removeLock(lock, info);
}

function refLocks(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return (readdirSync(dir, { recursive: true }) as string[]).filter((name) => name.endsWith(".lock")).map((name) => join(dir, name));
}

/**
 * Removes stale locks in the repository's git dir (`index.lock`, `HEAD.lock`, ref locks) and in
 * the git dirs of the linked worktrees checked out under `worktreeRoot`. Returns the locks removed
 * and the ones kept because a live git process may hold them.
 */
export async function removeStaleLocks(commonDir: string, worktreeRoot: string, now = Date.now()): Promise<{ removed: string[]; held: string[] }> {
  const roots = realVariants([worktreeRoot]);
  const ours = linkedWorktrees(commonDir).filter((worktree) => worktree.checkout && realVariants([worktree.checkout]).some((path) => roots.some((root) => within(path, root))));
  const candidates = [
    join(commonDir, "index.lock"),
    join(commonDir, "HEAD.lock"),
    join(commonDir, "packed-refs.lock"),
    ...refLocks(join(commonDir, "refs")),
    ...ours.flatMap((worktree) => [join(worktree.gitDir, "index.lock"), join(worktree.gitDir, "HEAD.lock"), ...refLocks(join(worktree.gitDir, "refs"))]),
  ].filter((path) => existsSync(path));
  const removed: string[] = [];
  const held: string[] = [];
  if (candidates.length === 0) return { removed, held };
  const processes = await gitProcesses();
  for (const lock of candidates) {
    const info = statSync(lock, { throwIfNoEntry: false });
    if (!info?.isFile()) continue;
    if (stale(lock, info, processes, now) && removeLock(lock, info)) removed.push(lock);
    else if (existsSync(lock)) held.push(lock);
  }
  return { removed, held };
}
