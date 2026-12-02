/**
 * Seeds a new worktree's installed dependencies (`node_modules`) from a checkout that already has
 * them, so workers do not reinstall, or symlink, them in every worktree. Only when the copy is
 * known to match: same lockfile and package.json, an install newer than the lockfile, and git
 * ignoring the result. A copy-on-write clone costs no disk until either side changes a file.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type SeedMode = "clone" | "copy" | "off";
export const SEED_MODES: readonly SeedMode[] = ["clone", "copy", "off"];

export interface SeedResult {
  /** Repository-relative `node_modules` directories seeded. */
  dirs: string[];
  method?: "clone" | "copy";
  /** Why nothing (or not everything) was seeded. */
  skipped?: string;
  ms: number;
}

const LOCKFILES = ["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb"];
/** Written by the package manager on every install, inside node_modules. */
const INSTALL_MARKERS = [".package-lock.json", ".modules.yaml", ".yarn-integrity", ".yarn-state.yml"];
const SKIP = new Set([".git", "node_modules", ".octoswarm"]);
const MAX_DEPTH = 4;

/** Directories (repository-relative, "" for the root) holding a `node_modules`, outside other node_modules. */
export function dependencyDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (relative: string, depth: number) => {
    const dir = join(root, relative);
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    if (entries.some((entry) => entry.name === "node_modules" && entry.isDirectory())) found.push(relative);
    if (depth >= MAX_DEPTH) return;
    for (const entry of entries) {
      if (entry.isDirectory() && !SKIP.has(entry.name) && !entry.name.startsWith(".")) walk(relative ? `${relative}/${entry.name}` : entry.name, depth + 1);
    }
  };
  walk("", 0);
  return found;
}

function sameFile(a: string, b: string): boolean {
  const left = existsSync(a);
  if (left !== existsSync(b)) return false;
  return !left || readFileSync(a).equals(readFileSync(b));
}

function mtime(path: string): number | undefined {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return undefined;
  }
}

/** Why `source`'s install cannot stand in for `target`'s, or undefined when it can. */
function mismatch(source: string, target: string, dirs: readonly string[]): string | undefined {
  const lockfiles = LOCKFILES.filter((name) => existsSync(join(source, name)));
  if (lockfiles.length === 0) return "the repository has no lockfile";
  for (const name of LOCKFILES) if (!sameFile(join(source, name), join(target, name))) return `${name} differs from the source checkout`;
  for (const dir of dirs) {
    if (!sameFile(join(source, dir, "package.json"), join(target, dir, "package.json"))) return `${join(dir, "package.json")} differs from the source checkout`;
  }
  const locked = Math.max(...lockfiles.map((name) => mtime(join(source, name)) ?? 0));
  const installed = Math.max(0, ...INSTALL_MARKERS.map((name) => mtime(join(source, "node_modules", name)) ?? 0));
  if (installed === 0) return "the source's node_modules has no install record, so it may not match the lockfile";
  if (installed < locked) return "the source's lockfile changed after its last install";
  return undefined;
}

async function ignored(worktree: string, path: string): Promise<boolean> {
  try {
    await execFileAsync("git", ["check-ignore", "-q", `${path}/`], { cwd: worktree });
    return true;
  } catch {
    return false;
  }
}

/** Copies into the worktree's git dir first, so an interrupted copy is never mistaken for an install or committed. */
async function copyTree(from: string, to: string, method: "clone" | "copy", gitDir: string): Promise<boolean> {
  const staging = join(gitDir, "octoswarm-seed");
  rmSync(staging, { recursive: true, force: true });
  const args =
    method === "copy" ? ["-RP", from, staging] : process.platform === "darwin" ? ["-cRP", from, staging] : ["-RP", "--reflink=always", from, staging];
  try {
    await execFileAsync("cp", args, { maxBuffer: 1024 * 1024 });
    renameSync(staging, to);
    return true;
  } catch {
    rmSync(staging, { recursive: true, force: true });
    return false;
  }
}

/** Seeds `target`'s missing node_modules directories from `source`. Never overwrites existing ones. */
export async function seedDependencies(source: string, target: string, mode: SeedMode): Promise<SeedResult> {
  const started = Date.now();
  const done = (result: Omit<SeedResult, "ms">): SeedResult => ({ ...result, ms: Date.now() - started });
  if (mode === "off") return done({ dirs: [], skipped: "caches.nodeModules is off" });
  const dirs = dependencyDirs(source).filter((dir) => existsSync(join(target, dir)) && !existsSync(join(target, dir, "node_modules")));
  if (dirs.length === 0) return done({ dirs: [] });
  const wrong = mismatch(source, target, dirs);
  if (wrong) return done({ dirs: [], skipped: wrong });
  const gitDir = (await execFileAsync("git", ["rev-parse", "--absolute-git-dir"], { cwd: target })).stdout.trim();
  const seeded: string[] = [];
  for (const dir of dirs) {
    const relative = dir ? `${dir}/node_modules` : "node_modules";
    if (!(await ignored(target, relative))) return done({ dirs: seeded, skipped: `git does not ignore ${relative}, so a copy could be committed` });
    if (!existsSync(dirname(join(target, relative)))) continue;
    if (!(await copyTree(join(source, relative), join(target, relative), mode, gitDir))) {
      return done({
        dirs: seeded,
        method: mode,
        skipped: mode === "clone" ? `copy-on-write clones are not supported here; set caches.nodeModules to "copy" to copy instead` : `copying ${relative} failed`,
      });
    }
    seeded.push(relative);
  }
  return done({ dirs: seeded, method: mode });
}
