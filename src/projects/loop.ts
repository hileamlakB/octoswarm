/**
 * Read-only view of a single-agent loop folder: a repository with a `.loop/` directory written by
 * a driver that runs one agent session after another.
 *
 *   .loop/progress.jsonl   one line per finished session: start, end, duration_s, exit_code,
 *                          cost_usd (or usage.cost_usd), new_commits, commit, declared_done,
 *                          last_commit ("<iso>\t<subject>") and tests_<group> pass/total maps
 *   .loop/driver.log       "[<iso>] <message>" lines ("session N start", "backing off Ns", ...)
 *   .loop/STOPPED          present once the driver stopped; its text says why ("done: ...")
 *   .loop/started_at       when the loop started
 *   .loop/transcripts/     agent output per session, used to tell the backend and model
 *   .loop/loop.json        optional { "backend": "...", "model": "..." } overriding detection
 *
 * Nothing here writes to the folder or runs code from it; `git log` is the only command.
 */
import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { checkGroups } from "./checks.js";
import type { CheckGroup, Checks, Commit, LoopDetail, LoopSession, LoopSummary, ProjectStatus } from "./types.js";

export const LOOP_DIR = ".loop";
const MARKERS = ["progress.jsonl", "driver.log", "STOPPED"];
/** A loop with no STOPPED file and no writes for this long is shown as idle. */
export const LOOP_STALE_MS = 30 * 60_000;
const TAIL_BYTES = 64 * 1024;
const HEAD_BYTES = 64 * 1024;
const LOG_TAIL_LINES = 200;

export function isLoopFolder(projectPath: string): boolean {
  const dir = join(projectPath, LOOP_DIR);
  return MARKERS.some((name) => existsSync(join(dir, name)));
}

export interface LoopState {
  sessions: LoopSession[];
  stopped?: string;
  stoppedAt?: string;
  startedAt?: string;
  logTail: string[];
  lastActivityMs?: number;
  summary: LoopSummary;
  costUsd: number;
  checks?: Checks;
}

function mtimeMs(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return undefined;
  }
}

function readText(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

function readSlice(file: string, fromEnd: boolean, bytes: number): string {
  try {
    const size = statSync(file).size;
    const length = Math.min(size, bytes);
    const start = fromEnd ? size - length : 0;
    const buffer = Buffer.alloc(length);
    const fd = openSync(file, "r");
    try {
      readSync(fd, buffer, 0, length, start);
    } finally {
      closeSync(fd);
    }
    const text = buffer.toString("utf8");
    // A tail that starts mid-file starts mid-line; drop the fragment.
    return fromEnd && start > 0 ? text.slice(text.indexOf("\n") + 1) : text;
  } catch {
    return "";
  }
}

const num = (value: unknown): number | undefined => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);

export function parseSession(line: Record<string, unknown>, index: number): LoopSession {
  const usage = line.usage as { cost_usd?: unknown } | undefined;
  const checks: CheckGroup[] = checkGroups(
    Object.fromEntries(
      Object.entries(line)
        .map(([key, value]) => [/^tests?_(.+)$/.exec(key)?.[1], value] as const)
        .filter((entry): entry is readonly [string, unknown] => entry[0] !== undefined),
    ),
  );
  return {
    session: num(line.session) ?? index + 1,
    start: str(line.start),
    end: str(line.end),
    durationS: num(line.duration_s),
    exitCode: num(line.exit_code),
    costUsd: num(line.cost_usd) ?? num(usage?.cost_usd),
    newCommits: num(line.new_commits),
    commit: str(line.commit),
    declaredDone: typeof line.declared_done === "boolean" ? line.declared_done : undefined,
    checks,
  };
}

export function parseProgress(text: string): { sessions: LoopSession[]; lastCommit?: string } {
  const sessions: LoopSession[] = [];
  let lastCommit: string | undefined;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let line: Record<string, unknown>;
    try {
      line = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      continue;
    }
    sessions.push(parseSession(line, sessions.length));
    const commit = str(line.last_commit);
    if (commit) lastCommit = commit.includes("\t") ? commit.slice(commit.indexOf("\t") + 1) : commit;
  }
  return { sessions, lastCommit };
}

/** `[2026-10-18T05:03:03Z] session 1 start` -> its timestamp and message. */
export function parseLogLine(line: string): { ts?: string; text: string } {
  const match = /^\[([^\]]+)\]\s*(.*)$/.exec(line);
  return match ? { ts: match[1], text: match[2] ?? "" } : { text: line };
}

function latestFile(dir: string, filter: (name: string) => boolean): string | undefined {
  try {
    return readdirSync(dir)
      .filter(filter)
      .map((name) => ({ file: join(dir, name), mtime: mtimeMs(join(dir, name)) ?? 0 }))
      .sort((a, b) => b.mtime - a.mtime)[0]?.file;
  } catch {
    return undefined;
  }
}

function latestSessionDir(loopDir: string): string | undefined {
  try {
    const name = readdirSync(join(loopDir, "checks"))
      .filter((entry) => /^session-\d+$/.test(entry))
      .sort((a, b) => Number(b.slice(8)) - Number(a.slice(8)))[0];
    return name ? join(loopDir, "checks", name) : undefined;
  } catch {
    return undefined;
  }
}

/** Backend and model from `.loop/loop.json`, else from the head of the latest transcript. */
function detectBackend(loopDir: string, transcript: string | undefined): { backend?: string; model?: string } {
  const configured = readText(join(loopDir, "loop.json"));
  if (configured) {
    try {
      const parsed = JSON.parse(configured) as { backend?: unknown; model?: unknown };
      if (typeof parsed.backend === "string") return { backend: parsed.backend, model: str(parsed.model) };
    } catch {
      // Fall through to detection.
    }
  }
  if (!transcript) return {};
  const head = readSlice(transcript, false, HEAD_BYTES);
  const model = /"model"\s*:\s*"([^"]+)"/.exec(head)?.[1];
  if (/"type"\s*:\s*"thread\.started"/.test(head)) return { backend: "codex", model };
  // Cursor's init carries apiKeySource (and a display-name model); Claude Code's does not.
  if (/"subtype"\s*:\s*"init"/.test(head) && /"apiKeySource"\s*:/.test(head)) return { backend: "cursor", model };
  if (/"subtype"\s*:\s*"init"/.test(head)) return { backend: "claude-code", model };
  if (!model) return {};
  if (model.startsWith("claude")) return { backend: "claude-code", model };
  if (model.startsWith("gemini")) return { backend: "gemini-cli", model };
  if (/^(gpt|o\d|codex)/.test(model)) return { backend: "codex", model };
  return { model };
}

export function readLoop(projectPath: string): LoopState {
  const dir = join(projectPath, LOOP_DIR);
  const { sessions, lastCommit } = parseProgress(readText(join(dir, "progress.jsonl")) ?? "");
  const stoppedText = readText(join(dir, "STOPPED"))?.trim();
  const logTail = readSlice(join(dir, "driver.log"), true, TAIL_BYTES).split("\n").filter((line) => line.trim()).slice(-LOG_TAIL_LINES);
  const transcript = latestFile(join(dir, "transcripts"), (name) => name.endsWith(".jsonl"));
  const sessionDir = latestSessionDir(dir);
  const sessionFiles = sessionDir ? readdirSafe(sessionDir).map((name) => join(sessionDir, name)) : [];
  const activity = [
    ...MARKERS.map((name) => join(dir, name)),
    ...(transcript ? [transcript, transcript.replace(/\.jsonl$/, ".stderr")] : []),
    ...sessionFiles,
  ]
    .map(mtimeMs)
    .filter((value): value is number => value !== undefined);

  let current: LoopSummary["current"];
  for (let index = logTail.length - 1; index >= 0; index--) {
    const { ts, text } = parseLogLine(logTail[index] as string);
    const started = /\bsession (\d+) start\b/.exec(text);
    if (!started) continue;
    const session = Number(started[1]);
    if (!sessions.some((item) => item.session === session) && ts) current = { session, startedAt: ts };
    break;
  }

  const latestChecks = [...sessions].reverse().find((session) => session.checks.length > 0);
  const stoppedMs = mtimeMs(join(dir, "STOPPED"));
  return {
    sessions,
    stopped: stoppedText || (stoppedText === "" ? "stopped" : undefined),
    stoppedAt: stoppedMs === undefined ? undefined : new Date(stoppedMs).toISOString(),
    startedAt: readText(join(dir, "started_at"))?.trim() || sessions[0]?.start || parseLogLine(logTail[0] ?? "").ts,
    logTail,
    lastActivityMs: activity.length > 0 ? Math.max(...activity) : undefined,
    costUsd: sessions.reduce((sum, session) => sum + (session.costUsd ?? 0), 0),
    checks: latestChecks ? { source: `${LOOP_DIR}/progress.jsonl`, updatedAt: latestChecks.end, groups: latestChecks.checks } : undefined,
    summary: { sessions: sessions.length, current, lastCommit, ...detectBackend(dir, transcript) },
  };
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Running, or stopped and why: from STOPPED, the driver's last words and how recently anything was written. */
export function loopStatus(loop: LoopState, nowMs: number): { status: ProjectStatus; detail?: string } {
  if (loop.stopped !== undefined) {
    const reason = loop.stopped;
    if (/^done\b/i.test(reason)) return { status: "done", detail: reason };
    if (/^(stuck|fail|error|broken)/i.test(reason)) return { status: "failed", detail: reason };
    return { status: "stopped", detail: reason };
  }
  const last = parseLogLine(loop.logTail.at(-1) ?? "");
  if (/\bdriver (interrupted|stopped)\b/.test(last.text)) return { status: "stopped", detail: last.text };
  const backoff = /backing off (\d+)s/.exec(last.text);
  if (backoff && last.ts && nowMs < Date.parse(last.ts) + Number(backoff[1]) * 1000 + LOOP_STALE_MS) return { status: "running", detail: "Backing off" };
  if (loop.lastActivityMs !== undefined && nowMs - loop.lastActivityMs < LOOP_STALE_MS) {
    return { status: "running", detail: loop.summary.current ? `Session ${loop.summary.current.session}` : undefined };
  }
  return { status: "idle", detail: loop.sessions.length > 0 || loop.logTail.length > 0 ? "No recent activity" : "Not started" };
}

/** Wall time from the loop's start to now (running) or its last write. */
export function loopWallMs(loop: LoopState, status: ProjectStatus, nowMs: number): number | undefined {
  if (!loop.startedAt) return undefined;
  const start = Date.parse(loop.startedAt);
  const lastEnd = loop.sessions.at(-1)?.end;
  const end = status === "running" ? nowMs : Math.max(loop.stoppedAt ? Date.parse(loop.stoppedAt) : 0, lastEnd ? Date.parse(lastEnd) : 0, start);
  return Number.isFinite(start) && Number.isFinite(end) ? Math.max(0, end - start) : undefined;
}

/**
 * Recent commits. Plain `git log` with hooks, fsmonitor, pagers, external diff and textconv off;
 * a repository owned by another user (git's safe.directory check) simply shows no commits.
 */
export function gitLog(projectPath: string, limit = 15): Promise<Commit[]> {
  return new Promise((resolveLog) => {
    execFile(
      "git",
      ["--no-pager", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-C", projectPath, "log", "--no-color", "--no-ext-diff", "--no-textconv", `-n${limit}`, "--format=%H%x09%cI%x09%an%x09%s"],
      { timeout: 5_000, maxBuffer: 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" } },
      (error, stdout) => {
        if (error) return resolveLog([]);
        resolveLog(
          stdout
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => {
              const [sha = "", date = "", author = "", ...subject] = line.split("\t");
              return { sha, date, author, subject: subject.join("\t") };
            }),
        );
      },
    );
  });
}

export async function loopDetail(projectPath: string, loop: LoopState): Promise<LoopDetail> {
  return { sessions: loop.sessions, commits: await gitLog(projectPath), logTail: loop.logTail, stopped: loop.stopped };
}
