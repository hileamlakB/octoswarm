import { execFileSync, spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvents } from "../src/events/log.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths, runsDir } from "../src/state/run-store.js";
import { tempDir } from "./helpers.js";

const ROOT = resolve(import.meta.dirname, "..");
const SCRIPT = join(ROOT, "tests", "chaos", "chaos-run.ts");
const TASKS = ["alpha", "beta", "gamma", "delta", "epsilon"];
/** Sessions after this many run to the end, so the run always finishes. */
const KILLED_SESSIONS = 15;

function makeRepo(): string {
  const repo = tempDir("octo-chaos-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# chaos\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

interface Session {
  code: number | null;
  killed: boolean;
  runId?: string;
  stderr: string;
}

/** Runs one session; once it prints its run id, kill -9 it after `killAfterMs` (if set). */
function session(repo: string, args: string[], killAfterMs: number | undefined): Promise<Session> {
  return new Promise((resolveSession) => {
    // node --import tsx (not the tsx wrapper) so the killed process is the orchestrator itself.
    const child = spawn(process.execPath, ["--import", "tsx", SCRIPT, repo, ...args], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    let runId: string | undefined;
    let killed = false;
    child.stdout.on("data", (chunk: Buffer) => {
      const match = /^RUN (\S+)$/m.exec(chunk.toString("utf8"));
      if (!match || runId) return;
      runId = match[1];
      if (killAfterMs !== undefined) {
        setTimeout(() => {
          killed = child.kill("SIGKILL");
        }, killAfterMs);
      }
    });
    child.on("exit", (code) => resolveSession({ code, killed, runId, stderr }));
  });
}

describe("chaos: the orchestrator is killed at random points and resumed", () => {
  it("completes with every task merged exactly once and a readable log", { timeout: 240_000 }, async () => {
    const repo = makeRepo();
    let seed = Number(process.env.CHAOS_SEED ?? 7);
    const random = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    let runId: string | undefined;
    let kills = 0;
    let finished: Session | undefined;
    for (let round = 0; round < 40 && !finished; round++) {
      const killAfter = round < KILLED_SESSIONS ? Math.round(20 + random() * 400) : undefined;
      const args = runId ? ["resume", String(round + 1), runId] : ["new", String(round + 1)];
      const result = await session(repo, args, killAfter);
      runId ??= result.runId;
      if (result.killed) kills++;
      else finished = result;
    }

    expect(runId).toBeDefined();
    expect(finished?.code, finished?.stderr).toBe(0);
    expect(kills).toBeGreaterThan(5);

    const events = readEvents(runPaths(join(runsDir(repo), runId!)).events);
    const state = foldEvents(events);
    expect(state.status).toBe("completed");
    expect(events.map((event) => event.seq)).toEqual(events.map((_, index) => index + 1));
    for (const id of TASKS) {
      expect(state.tasks[id]?.status).toBe("done");
      expect(events.filter((event) => event.type === "merge_succeeded" && event.taskId === id).length).toBeLessThanOrEqual(1);
    }
    const integration = `octoswarm/${runId}/integration`;
    const files = execFileSync("git", ["ls-tree", "--name-only", integration], { cwd: repo, encoding: "utf8" });
    for (const id of TASKS) expect(files).toContain(`${id}.txt`);
    const merges = execFileSync("git", ["log", "--merges", "--format=%s", integration], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
    for (const id of TASKS) expect(merges.filter((subject) => subject.includes(` ${id} `) || subject.endsWith(` ${id}`)).length).toBeLessThanOrEqual(1);
    // A kill during a resume's startup (before it logs run_resumed) adds no resume, and the first kill hits a new run.
    expect(state.resumes.length).toBeGreaterThan(0);
    expect(state.resumes.length).toBeLessThanOrEqual(kills);

    process.stdout.write(`chaos: ${kills} kills, ${state.resumes.length} resumes, ${events.length} events, ${state.totals.spawned} agents\n`);
  });
});
