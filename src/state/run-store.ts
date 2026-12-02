import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { writeFileAtomic } from "./durable.js";
import { join } from "node:path";
import type { RoleProfile } from "../config/config.js";
import { EventLogUnreadableError, readEvents } from "../events/log.js";
import { logger } from "../log.js";
import type { RunStatus } from "../events/types.js";
import { STATE_DIR } from "../name.js";
import { foldEvents, runSummaryOf, runTitleOf, settleAbandonedRun, type RunState } from "./run-state.js";
import { runFolds } from "./run-fold.js";

export interface RunPaths {
  dir: string;
  events: string;
  manifest: string;
  lock: string;
  raw: string;
  /** Private launch credentials, MCP settings and recoverable hook metadata. */
  coordination: string;
}

export function runsDir(repo: string): string {
  return join(repo, STATE_DIR, "runs");
}

export function runPaths(runDir: string): RunPaths {
  return {
    dir: runDir,
    events: join(runDir, "events.jsonl"),
    manifest: join(runDir, "manifest.json"),
    lock: join(runDir, "run.lock"),
    raw: join(runDir, "raw"),
    coordination: join(runDir, "coordination"),
  };
}

export function createRunDir(repo: string, runId: string): RunPaths {
  const paths = runPaths(join(runsDir(repo), runId));
  mkdirSync(paths.raw, { recursive: true });
  return paths;
}

export interface ManifestSession {
  startedAt: string;
  version: string;
  backends: Record<string, string | undefined>;
}

/** Everything needed to reproduce or audit a run. Never contains secret values. */
export interface RunManifest {
  runId: string;
  product: string;
  goal: string;
  title?: string;
  createdAt: string;
  repo: string;
  baseSha: string;
  integrationBranch: string;
  configPath?: string;
  node: string;
  git: string;
  roles: Record<string, RoleProfile>;
  promptHashes: Record<string, string>;
  envKeysPresent: string[];
  sessions: ManifestSession[];
  /** True for generated demo runs that never called a model; the UI labels them as simulated. */
  simulated?: boolean;
}

export function writeManifest(paths: RunPaths, manifest: RunManifest): void {
  writeFileAtomic(paths.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
}

export function readManifest(paths: RunPaths): RunManifest {
  return JSON.parse(readFileSync(paths.manifest, "utf8")) as RunManifest;
}

export class RunLockedError extends Error {
  constructor(readonly pid: number) {
    super(`Run is locked by a live process (pid ${pid}). Stop it first or wait for it to finish.`);
    this.name = "RunLockedError";
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}

/** Takes the run lock. A lock held by a dead process (crash) is taken over. */
export function acquireLock(paths: RunPaths): void {
  if (existsSync(paths.lock)) {
    const pid = Number(readFileSync(paths.lock, "utf8").trim());
    // A kill between truncating and writing leaves an empty lock; pid 0 would probe our own process group.
    if (Number.isInteger(pid) && pid > 0 && pid !== process.pid && processAlive(pid)) throw new RunLockedError(pid);
  }
  writeFileSync(paths.lock, String(process.pid));
}

export function releaseLock(paths: RunPaths): void {
  rmSync(paths.lock, { force: true });
}

export interface RunSummary {
  runId: string;
  dir: string;
  goal: string;
  /** Short display title (see `runTitle`). */
  title: string;
  /** One line on what the run is about; may be empty. */
  summary: string;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  agents: number;
  costUsd: number;
  simulated: boolean;
  /** The log ended without `run_finished` and no process holds the run; `status` was inferred. */
  statusInferred: boolean;
}

function isSimulated(paths: RunPaths): boolean {
  if (!existsSync(paths.manifest)) return false;
  try {
    return readManifest(paths).simulated === true;
  } catch {
    return false;
  }
}

/** True while a live process holds the run lock (including this one). */
export function runIsLive(paths: RunPaths): boolean {
  if (!existsSync(paths.lock)) return false;
  const pid = Number(readFileSync(paths.lock, "utf8").trim());
  return Number.isInteger(pid) && pid > 0 && processAlive(pid);
}

/**
 * A run whose events.jsonl exists but cannot be read. This is an error state of that run, never
 * "no run": callers must not start a fresh run or fall back to an older one because of it.
 */
export class RunStateUnreadableError extends Error {
  constructor(readonly run: UnreadableRun) {
    super(`The state of run ${run.runId} cannot be read (${run.error}). This is not a missing run: do not start a new one. Fix or restore ${join(run.dir, "events.jsonl")} (backups sit beside it), then resume it.`);
    this.name = "RunStateUnreadableError";
  }
}

export interface UnreadableRun {
  runId: string;
  dir: string;
  /** From the run id's timestamp, else the directory's modification time; for ordering. */
  startedAt: string;
  error: string;
}

/** "20261019-013916-..." -> "2026-10-19T01:39:16.000Z"; undefined for other names. */
function stampOf(runId: string): string | undefined {
  const match = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/.exec(runId);
  return match ? `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}.000Z` : undefined;
}

/**
 * The run's status as the tracker should show it. A log can end without `run_finished` when
 * the process was killed; once no live process holds the lock, the status is inferred. Undefined
 * when the run has no events yet; throws `EventLogUnreadableError` when its log cannot be read.
 */
export function summarizeRun(runDir: string): RunSummary | undefined {
  const paths = runPaths(runDir);
  const events = readEvents(paths.events);
  if (events.length === 0) return undefined;
  return summaryOf(runDir, foldEvents(events), runIsLive(paths), false);
}

/** A shared `folded` state is cloned before an abandoned run is settled. */
function summaryOf(runDir: string, folded: RunState, live: boolean, shared: boolean): RunSummary {
  const paths = runPaths(runDir);
  const statusInferred = folded.status === "running" && !live;
  const state = statusInferred && shared ? structuredClone(folded) : folded;
  if (statusInferred) settleAbandonedRun(state);
  return {
    statusInferred,
    simulated: isSimulated(paths),
    runId: state.runId,
    dir: runDir,
    goal: state.goal,
    title: runTitleOf(state),
    summary: runSummaryOf(state),
    status: state.status,
    startedAt: state.startedAt,
    endedAt: state.endedAt,
    agents: state.totals.spawned,
    costUsd: state.totals.costUsd,
  };
}

const summaries = new Map<string, { key: string; summary: RunSummary | undefined }>();

/**
 * `summarizeRun` for listings asked for again and again (the tracker): an unchanged log is not read
 * again, and a live run's log is folded incrementally in the shared `runFolds`.
 */
export function cachedRunSummary(runDir: string): RunSummary | undefined {
  const paths = runPaths(runDir);
  if (!existsSync(paths.events)) {
    summaries.delete(runDir);
    return undefined;
  }
  const stat = statSync(paths.events);
  const live = runIsLive(paths);
  const key = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${live}`;
  const hit = summaries.get(runDir);
  if (hit?.key === key) return hit.summary;
  const fold = runFolds.read(paths.events, live);
  // An empty fold of a non-empty log is unreadable or torn; summarizeRun says which.
  const summary = fold.count === 0 ? summarizeRun(runDir) : summaryOf(runDir, fold.state, live, runFolds.peek(paths.events) === fold);
  summaries.set(runDir, { key, summary });
  return summary;
}

/** Every run with events, newest first, and separately those whose state cannot be read. */
export function scanRuns(repo: string, options: { cached?: boolean } = {}): { runs: RunSummary[]; unreadable: UnreadableRun[] } {
  const dir = runsDir(repo);
  if (!existsSync(dir)) return { runs: [], unreadable: [] };
  const runs: RunSummary[] = [];
  const unreadable: UnreadableRun[] = [];
  for (const name of readdirSync(dir)) {
    const runDir = join(dir, name);
    try {
      const summary = options.cached ? cachedRunSummary(runDir) : summarizeRun(runDir);
      if (summary) runs.push(summary);
    } catch (error) {
      if (!(error instanceof EventLogUnreadableError)) throw error;
      let startedAt = stampOf(name);
      if (!startedAt) {
        try {
          startedAt = statSync(runDir).mtime.toISOString();
        } catch {
          startedAt = new Date(0).toISOString();
        }
      }
      unreadable.push({ runId: name, dir: runDir, startedAt, error: error.message });
    }
  }
  runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  unreadable.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
  return { runs, unreadable };
}

/**
 * Runs with events, newest first. Throws `RunStateUnreadableError` when the newest run's state
 * cannot be read, so "the latest run" is never silently an older one, or none; older unreadable
 * runs are left out with a warning. `skipUnreadable` leaves them all out (listings that only show).
 */
export function listRuns(repo: string, options: { skipUnreadable?: boolean; cached?: boolean } = {}): RunSummary[] {
  const { runs, unreadable } = scanRuns(repo, { cached: options.cached });
  const newest = unreadable[0];
  if (options.skipUnreadable) return runs;
  if (newest && (runs.length === 0 || newest.startedAt >= runs[0]!.startedAt)) throw new RunStateUnreadableError(newest);
  for (const run of unreadable) logger.warn("Leaving out a run whose state cannot be read", { run: run.runId, error: run.error });
  return runs;
}

/** The run `runId` (or, without one, the newest); throws `RunStateUnreadableError` when it is unreadable. */
export function findRunSummary(repo: string, runId?: string): RunSummary | undefined {
  if (!runId) return listRuns(repo)[0];
  const { runs, unreadable } = scanRuns(repo);
  const broken = unreadable.find((run) => run.runId === runId);
  if (broken) throw new RunStateUnreadableError(broken);
  return runs.find((run) => run.runId === runId);
}

export function newRunId(goal: string, now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
  const slug = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 24)
    .replace(/-$/, "");
  return `${stamp}-${slug || "run"}`;
}
