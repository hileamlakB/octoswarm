import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { GitError, commitAll } from "../src/git/git.js";
import { lockTiming, removeStaleLocks } from "../src/git/locks.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type PlanScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function makeRepo(): string {
  const repo = tempDir("octo-locks-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# test project\n");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  return repo;
}

function gitPath(cwd: string, name: string): string {
  const path = git(cwd, "rev-parse", "--git-path", name);
  return isAbsolute(path) ? path : resolve(cwd, path);
}

/** Real paths, sorted: macOS temp dirs are reached through a symlink. */
function real(paths: string[]): string[] {
  return paths.map((path) => join(realpathSync(dirname(path)), path.slice(dirname(path).length + 1))).sort();
}

/** A lock file a killed process left an hour ago. */
function plantLock(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  const anHourAgo = new Date(Date.now() - 60 * 60_000);
  utimesSync(path, anHourAgo, anHourAgo);
}

const holders: ChildProcess[] = [];
afterEach(() => {
  for (const holder of holders.splice(0)) holder.kill("SIGKILL");
});

/** A real `git commit -a` holding the index lock in `cwd` while its editor runs for `seconds`. */
async function holdIndexLock(cwd: string, seconds: number): Promise<ChildProcess> {
  writeFileSync(join(cwd, "README.md"), `# held ${Date.now()}\n`);
  const holder = spawn("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-a", "-e", "-m", "held"], {
    cwd,
    env: { ...process.env, GIT_EDITOR: `sleep ${seconds}; true` },
    stdio: "ignore",
  });
  holders.push(holder);
  const lock = gitPath(cwd, "index.lock");
  const deadline = Date.now() + 5000;
  while (!existsSync(lock)) {
    if (Date.now() > deadline) throw new Error("the holder never took the index lock");
    await new Promise((done) => setTimeout(done, 20));
  }
  return holder;
}

function exited(child: ChildProcess): Promise<void> {
  return new Promise((done) => (child.exitCode !== null ? done() : child.once("exit", () => done())));
}

describe("stale git locks", () => {
  it("removes locks a killed git process left in the repo and its worktrees, and keeps one a live git process holds", async () => {
    const repo = makeRepo();
    const worktrees = join(repo, ".octoswarm", "worktrees", "run-1");
    git(repo, "worktree", "add", "-q", "-b", "octoswarm/run-1/memory", join(worktrees, "_memory"));
    git(repo, "worktree", "add", "-q", "-b", "octoswarm/run-1/task", join(worktrees, "task"));
    const memory = join(worktrees, "_memory");
    const stale = [gitPath(memory, "index.lock"), gitPath(memory, "HEAD.lock"), join(repo, ".git", "refs", "heads", "octoswarm", "run-1", "memory.lock"), join(repo, ".git", "HEAD.lock")];
    for (const lock of stale) plantLock(lock);
    const holder = await holdIndexLock(join(worktrees, "task"), 3);

    const { removed, held } = await removeStaleLocks(join(repo, ".git"), worktrees);

    const kept = gitPath(join(worktrees, "task"), "index.lock");
    expect(real(removed)).toEqual(real(stale));
    for (const lock of stale) expect(existsSync(lock)).toBe(false);
    expect(real(held)).toEqual(real([kept]));
    expect(existsSync(kept)).toBe(true);
    holder.kill("SIGKILL");
    await exited(holder);
  });

  it("retries a git command while a live git process holds its lock, and goes on once it is released", async () => {
    const repo = makeRepo();
    const holder = await holdIndexLock(repo, 1);
    writeFileSync(join(repo, "mine.txt"), "mine\n");
    const started = Date.now();

    expect(await commitAll(repo, "mine")).toBe(true);

    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    await exited(holder);
    expect(git(repo, "log", "--format=%s")).toBe(["mine", "held", "init"].join("\n"));
  });

  it("removes a lock no live git process holds and runs the command at once", async () => {
    const repo = makeRepo();
    const lock = gitPath(repo, "index.lock");
    writeFileSync(lock, "");
    writeFileSync(join(repo, "mine.txt"), "mine\n");

    expect(await commitAll(repo, "mine")).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });

  it("gives up with the lock error once its retries are spent", async () => {
    const repo = makeRepo();
    const delays = lockTiming.retryDelaysMs;
    lockTiming.retryDelaysMs = [50, 50];
    try {
      await holdIndexLock(repo, 3);
      writeFileSync(join(repo, "mine.txt"), "mine\n");
      const error = await commitAll(repo, "mine").catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GitError);
      expect((error as GitError).stderr).toMatch(/index\.lock': File exists/);
    } finally {
      lockTiming.retryDelaysMs = delays;
    }
  });
});

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 2;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.cleanup = "never";
  return { ...config, ...overrides };
}

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

function setup(plan: PlanScript) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, defaultWork));
  return { repo, options: { repo, config: testConfig(), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

describe("crash-safe bookkeeping", () => {
  it("resumes a killed run whose memory worktree was left with stale index and ref locks", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "two", tasks: [task("first"), task("second", ["first"])] } : { summary: "done", goalComplete: true, tasks: [] });
    const { repo, options } = setup(plan);
    const original = await Orchestrator.create("Crash test", options);
    await original.execute();

    // SIGKILL while the second task ran, in the middle of a memory commit.
    const eventsPath = runPaths(original.runDir).events;
    const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
    const crashAt = lines.findIndex((line) => line.includes('"type":"agent_spawned"') && line.includes('"agentId":"second-a1"'));
    expect(crashAt).toBeGreaterThan(0);
    writeFileSync(eventsPath, `${lines.slice(0, crashAt + 1).join("\n")}\n`);
    writeFileSync(runPaths(original.runDir).lock, "999999");
    const memory = join(repo, ".octoswarm", "worktrees", original.runId, "_memory");
    const indexLock = gitPath(memory, "index.lock");
    const refLock = join(repo, ".git", "refs", "heads", "octoswarm", original.runId, "memory.lock");
    plantLock(indexLock);
    plantLock(refLock);
    const memoryCommits = Number(git(repo, "rev-list", "--count", `octoswarm/${original.runId}/memory`));

    const outcome = await (await Orchestrator.open(original.runId, options)).execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.second?.status).toBe("done");
    const events = readEvents(eventsPath);
    const removed = events.find((event) => event.type === "git_locks_removed");
    expect(removed?.type === "git_locks_removed" && removed.phase).toBe("startup");
    expect(removed?.type === "git_locks_removed" && real(removed.locks)).toEqual(real([indexLock, refLock]));
    expect(events.some((event) => event.type === "bookkeeping_failed")).toBe(false);
    expect(Number(git(repo, "rev-list", "--count", `octoswarm/${original.runId}/memory`))).toBeGreaterThan(memoryCommits);
  });

  it("keeps the run going when every memory commit fails, with a warning event per failure", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "two", tasks: [task("alpha"), task("beta")] } : { summary: "done", goalComplete: true, tasks: [] });
    const { repo, options } = setup(plan);
    const hook = join(repo, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\ncase "$(git rev-parse --abbrev-ref HEAD)" in */memory) echo "memory commits refused" >&2; exit 1;; esac\n');
    chmodSync(hook, 0o755);

    const run = await Orchestrator.create("Do it", options);
    const outcome = await run.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.alpha?.status).toBe("done");
    expect(outcome.state.tasks.beta?.status).toBe("done");
    const events = readEvents(runPaths(run.runDir).events);
    const failures = events.filter((event) => event.type === "bookkeeping_failed");
    expect(failures.length).toBeGreaterThanOrEqual(3);
    expect(failures.every((event) => event.type === "bookkeeping_failed" && event.what === "memory_commit" && event.error.includes("memory commits refused"))).toBe(true);
    expect(events.some((event) => event.type === "checkpoint")).toBe(false);
    expect(events.some((event) => event.type === "agent_finished" && event.agentId === "orchestrator" && event.status === "failed")).toBe(false);
    expect(git(repo, "show", `${outcome.integrationBranch}:alpha.txt`)).toBeTruthy();
    expect(git(repo, "show", `${outcome.integrationBranch}:beta.txt`)).toBeTruthy();
  });
});
