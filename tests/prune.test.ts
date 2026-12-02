import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import { prunePass, taskWorktreePath, type PruneHost } from "../src/git/prune.js";
import { applyEvent, foldEvents, type RunState } from "../src/state/run-state.js";
import { loadConfig, DEFAULT_CONFIG } from "../src/config/config.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { submitPrune, waitForPruneResult } from "../src/steering/control.js";
import { FakeAdapter, commitFile } from "./fake-adapter.js";
import { removeTempDirs, tempDir } from "./helpers.js";

const RUN = "r1";
const INTEGRATION = `octoswarm/${RUN}/integration`;
const T0 = Date.parse("2026-10-18T10:00:00.000Z");

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

beforeAll(() => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" });
});
afterAll(removeTempDirs);

interface Fixture {
  repo: string;
  root: string;
  events: RunEvent[];
  worktree(taskId: string): string;
  /** Adds a task with one worker attempt in its own worktree; `commit` gives its branch a commit. */
  task(taskId: string, options?: { commit?: boolean; settle?: "failed" | "cancelled" | "queued" | "done" }): void;
  push(event: Record<string, unknown>): void;
  state(): RunState;
}

function fixture(): Fixture {
  const repo = tempDir("prune-repo");
  sh(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "hi\n");
  writeFileSync(join(repo, ".gitignore"), "node_modules\n");
  sh(repo, "add", ".");
  sh(repo, "commit", "-q", "-m", "init");
  sh(repo, "branch", INTEGRATION);
  const root = join(repo, ".octoswarm", "worktrees", RUN);
  mkdirSync(root, { recursive: true });
  const events: RunEvent[] = [];
  const push = (event: Record<string, unknown>): void => {
    const seq = events.length + 1;
    events.push({ seq, ts: new Date(T0 + seq * 1000).toISOString(), ...event } as RunEvent);
  };
  push({ type: "run_started", runId: RUN, goal: "g", repo, baseSha: sh(repo, "rev-parse", "HEAD"), integrationBranch: INTEGRATION, budget: {} });
  push({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "m", title: "Orchestrator" });
  return {
    repo,
    root,
    events,
    push,
    worktree: (taskId) => join(root, taskId),
    task(taskId, options = {}) {
      const path = join(root, taskId);
      const branch = `octoswarm/${RUN}/${taskId}`;
      sh(repo, "worktree", "add", "-q", "-b", branch, path, INTEGRATION);
      if (options.commit !== false) {
        writeFileSync(join(path, `${taskId}.txt`), `${taskId}\n`);
        sh(path, "add", ".");
        sh(path, "commit", "-q", "-m", taskId);
      }
      const spec = { id: taskId, title: taskId, objective: taskId, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 } as TaskSpec;
      push({ type: "plan_revised", revision: 1, trigger: "t", agentId: "planner-1", summary: "", added: [taskId], cancelled: [], goalComplete: false, tasks: [spec] });
      push({ type: "task_status", taskId, status: "running", agentId: `${taskId}-a1`, attempt: 1 });
      push({ type: "agent_spawned", agentId: `${taskId}-a1`, parentId: "orchestrator", role: "worker", backend: "b", model: "m", title: taskId, taskId, worktree: path, branch });
      push({ type: "agent_finished", agentId: `${taskId}-a1`, status: options.settle === "done" ? "done" : "failed" });
      push({ type: "task_status", taskId, status: options.settle ?? "failed" });
    },
    state: () => foldEvents(events),
  };
}

/** A host over the fixture's events: appends land in the log and the state, like the orchestrator's. */
function host(f: Fixture, overrides: Partial<PruneHost> = {}): PruneHost & { appended: RunEventInput[] } {
  const state = f.state();
  const appended: RunEventInput[] = [];
  return {
    repo: f.repo,
    runId: RUN,
    worktreeRoot: f.root,
    state: () => state,
    now: () => T0 + 3_600_000,
    append: (event) => {
      appended.push(event);
      const seq = state.lastSeq + 1;
      applyEvent(state, { ...event, seq, ts: new Date(T0 + 3_600_000).toISOString() } as RunEvent);
    },
    by: "cli",
    retentionDays: 3,
    appended,
    ...overrides,
  };
}

describe("pruning abandoned worktrees", () => {
  it("lists an abandoned worktree with its size in a dry run, then removes it and keeps the branch", async () => {
    const f = fixture();
    f.task("t1");
    const dry = await prunePass(host(f), { dryRun: true });
    expect(dry.items).toEqual([expect.objectContaining({ taskId: "t1", status: "would prune", agentIds: ["t1-a1"] })]);
    expect(dry.items[0]!.bytes).toBeGreaterThan(0);
    expect(existsSync(f.worktree("t1"))).toBe(true);

    const h = host(f);
    const report = await prunePass(h);
    expect(report.items[0]).toMatchObject({ status: "pruned" });
    expect(existsSync(f.worktree("t1"))).toBe(false);
    expect(sh(f.repo, "worktree", "list")).not.toContain("t1");
    expect(sh(f.repo, "rev-parse", "--verify", `octoswarm/${RUN}/t1`)).toMatch(/^[0-9a-f]{40}$/);
    expect(h.appended).toEqual([expect.objectContaining({ type: "attempt_pruned", taskId: "t1", agentIds: ["t1-a1"], branch: `octoswarm/${RUN}/t1`, by: "cli" })]);
    expect(h.state().tasks["t1"]?.pruned).toBeDefined();
    // Already pruned: a second pass has nothing to do.
    expect((await prunePass(h)).items).toEqual([]);
  });

  it("never prunes a task a later attempt continues, or that is queued to resume", async () => {
    const f = fixture();
    f.task("t1", { settle: "queued" });
    f.task("t2", { settle: "done" });
    const report = await prunePass(host(f));
    expect(report.items).toEqual([]);
    expect(existsSync(f.worktree("t1"))).toBe(true);
    expect(existsSync(f.worktree("t2"))).toBe(true);
  });

  it("checks again right before deleting: a task retried meanwhile keeps its worktree", async () => {
    const f = fixture();
    f.task("t1");
    const before = f.state();
    f.push({ type: "task_status", taskId: "t1", status: "queued" });
    const after = f.state();
    let reads = 0;
    const h = host(f, { state: () => (reads++ === 0 ? before : after) });
    const report = await prunePass(h);
    expect(report.items[0]).toMatchObject({ status: "kept", why: expect.stringContaining("no longer abandoned") });
    expect(existsSync(f.worktree("t1"))).toBe(true);
    expect(h.appended).toEqual([]);
  });

  it("skips a task its caller is using", async () => {
    const f = fixture();
    f.task("t1");
    const report = await prunePass(host(f, { claim: () => false }));
    expect(report.items[0]).toMatchObject({ status: "kept", why: "in use" });
    expect(existsSync(f.worktree("t1"))).toBe(true);
  });

  it("keeps a branch whose commits git finds elsewhere, even when the events say nothing merged", async () => {
    const f = fixture();
    f.task("t1");
    const integration = join(f.root, "_integration");
    sh(f.repo, "worktree", "add", "-q", integration, INTEGRATION);
    sh(integration, "merge", "-q", "--no-ff", "-m", "merge t1", `octoswarm/${RUN}/t1`);
    const report = await prunePass(host(f));
    expect(report.items[0]).toMatchObject({ status: "kept", why: expect.stringContaining(INTEGRATION) });
    expect(existsSync(f.worktree("t1"))).toBe(true);
  });

  it("prunes a branch that never got a commit of its own", async () => {
    const f = fixture();
    f.task("t1", { commit: false });
    sh(f.repo, "branch", "other", INTEGRATION);
    const report = await prunePass(host(f));
    expect(report.items[0]).toMatchObject({ status: "pruned" });
  });

  it("snapshots uncommitted files to the task's WIP ref before removing the worktree", async () => {
    const f = fixture();
    f.task("t1");
    writeFileSync(join(f.worktree("t1"), "draft.txt"), "unfinished\n");
    const h = host(f);
    const report = await prunePass(h);
    const wip = report.items[0]?.wipSha;
    expect(wip).toMatch(/^[0-9a-f]{40}$/);
    expect(sh(f.repo, "rev-parse", `refs/octoswarm/wip/${RUN}/t1`)).toBe(wip);
    expect(sh(f.repo, "show", `${wip}:draft.txt`)).toBe("unfinished");
    expect(h.appended[0]).toMatchObject({ wipSha: wip });
  });

  it("removes a symlinked node_modules without touching the shared directory it points to", async () => {
    const f = fixture();
    f.task("t1");
    const shared = tempDir("prune-shared-cache");
    writeFileSync(join(shared, "keep.txt"), "shared\n");
    symlinkSync(shared, join(f.worktree("t1"), "node_modules"));
    await prunePass(host(f));
    expect(existsSync(f.worktree("t1"))).toBe(false);
    expect(readFileSync(join(shared, "keep.txt"), "utf8")).toBe("shared\n");
  });

  it("refuses paths outside the run's worktree root, symlinked task directories and unregistered directories", async () => {
    expect(taskWorktreePath("/wt/r1", "../escape")).toBeUndefined();
    expect(taskWorktreePath("/wt/r1", "a/b")).toBeUndefined();
    expect(taskWorktreePath("/wt/r1", "_integration")).toBeUndefined();
    expect(taskWorktreePath("/wt/r1", ".")).toBeUndefined();
    expect(taskWorktreePath("/wt/r1", "t-1.x")).toBe("/wt/r1/t-1.x");

    const f = fixture();
    f.task("t1");
    // t1's directory is replaced by a symlink to a directory elsewhere.
    const elsewhere = tempDir("prune-elsewhere");
    writeFileSync(join(elsewhere, "precious.txt"), "x\n");
    sh(f.repo, "worktree", "remove", "--force", f.worktree("t1"));
    symlinkSync(elsewhere, f.worktree("t1"));
    // t2's directory exists but is no git worktree.
    f.task("t2");
    sh(f.repo, "worktree", "remove", "--force", f.worktree("t2"));
    mkdirSync(f.worktree("t2"));
    writeFileSync(join(f.worktree("t2"), "notes.txt"), "x\n");
    const report = await prunePass(host(f));
    expect(report.items.find((item) => item.taskId === "t1")).toMatchObject({ status: "kept", why: expect.stringContaining("symlink") });
    expect(report.items.find((item) => item.taskId === "t2")).toMatchObject({ status: "kept", why: expect.stringContaining("not a registered git worktree") });
    expect(existsSync(join(elsewhere, "precious.txt"))).toBe(true);
    expect(existsSync(join(f.worktree("t2"), "notes.txt"))).toBe(true);
  });

  it("deletes the branch and WIP ref once the retention period has passed, and only then", async () => {
    const f = fixture();
    f.task("t1");
    writeFileSync(join(f.worktree("t1"), "draft.txt"), "x\n");
    const h = host(f);
    await prunePass(h);
    expect((await prunePass(h)).branches).toEqual([]);
    const later = { ...h, now: () => T0 + 3_600_000 + 3 * 24 * 3_600_000 + 1 };
    const dry = await prunePass(later, { dryRun: true });
    expect(dry.branches).toEqual([expect.objectContaining({ taskId: "t1", status: "would delete" })]);
    const report = await prunePass(later);
    expect(report.branches).toEqual([expect.objectContaining({ taskId: "t1", status: "deleted" })]);
    expect(() => sh(f.repo, "rev-parse", "--verify", "-q", `refs/heads/octoswarm/${RUN}/t1`)).toThrow();
    expect(() => sh(f.repo, "rev-parse", "--verify", "-q", `refs/octoswarm/wip/${RUN}/t1`)).toThrow();
    expect(h.appended.at(-1)).toMatchObject({ type: "branch_pruned", taskId: "t1" });
  });

  it("waits a pass before pruning a task that just settled, when asked to", async () => {
    const f = fixture();
    f.task("t1");
    const report = await prunePass(host(f, { minSettledMs: 2 * 3_600_000 }));
    expect(report.items[0]).toMatchObject({ status: "kept", why: expect.stringContaining("settled too recently") });
  });
});

/** Merges the task's branch into the integration branch in git, and records it. */
function merge(f: Fixture, taskId: string): void {
  const integration = join(f.root, "_integration");
  if (!existsSync(integration)) sh(f.repo, "worktree", "add", "-q", integration, INTEGRATION);
  sh(integration, "merge", "-q", "--no-ff", "-m", `merge ${taskId}`, `octoswarm/${RUN}/${taskId}`);
  f.push({ type: "merge", taskId, branch: `octoswarm/${RUN}/${taskId}`, status: "merged", sha: sh(integration, "rev-parse", "HEAD") });
}

describe("worktrees of merged tasks", () => {
  it("removes a merged task's worktree once git agrees, ignored files and all, and keeps the branch", async () => {
    const f = fixture();
    f.task("t1", { settle: "done" });
    merge(f, "t1");
    mkdirSync(join(f.worktree("t1"), "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(f.worktree("t1"), "node_modules", "pkg", "index.js"), "x\n");

    expect((await prunePass(host(f))).items).toEqual([]);
    const dry = await prunePass(host(f, { merged: "remove" }), { dryRun: true });
    expect(dry.items).toEqual([expect.objectContaining({ kind: "merged", taskId: "t1", status: "would prune" })]);
    expect(existsSync(f.worktree("t1"))).toBe(true);

    const h = host(f, { merged: "remove" });
    const report = await prunePass(h);
    expect(report.items).toEqual([expect.objectContaining({ kind: "merged", status: "pruned" })]);
    expect(existsSync(f.worktree("t1"))).toBe(false);
    expect(sh(f.repo, "rev-parse", "--verify", `octoswarm/${RUN}/t1`)).toMatch(/^[0-9a-f]{40}$/);
    expect(h.appended).toEqual([expect.objectContaining({ type: "attempt_pruned", taskId: "t1", reason: "merged", by: "cli" })]);
    expect(h.state().tasks["t1"]?.pruned?.reason).toBe("merged");
    expect((await prunePass(h)).items).toEqual([]);
  });

  it("snapshots a merged worktree's uncommitted and untracked files to its WIP ref, then removes it", async () => {
    const f = fixture();
    f.task("dirty", { settle: "done" });
    merge(f, "dirty");
    writeFileSync(join(f.worktree("dirty"), "notes.txt"), "mine\n");
    writeFileSync(join(f.worktree("dirty"), "README.md"), "rewritten by a tool\n");

    const dry = await prunePass(host(f, { merged: "remove" }), { dryRun: true });
    expect(dry.items).toEqual([expect.objectContaining({ taskId: "dirty", status: "would prune" })]);
    expect(existsSync(f.worktree("dirty"))).toBe(true);

    const h = host(f, { merged: "remove" });
    const report = await prunePass(h);
    expect(report.items).toEqual([expect.objectContaining({ kind: "merged", taskId: "dirty", status: "pruned" })]);
    expect(existsSync(f.worktree("dirty"))).toBe(false);
    const ref = `refs/octoswarm/wip/${RUN}/dirty`;
    expect(sh(f.repo, "show", `${ref}:notes.txt`)).toBe("mine");
    expect(sh(f.repo, "show", `${ref}:README.md`)).toBe("rewritten by a tool");
    expect(h.appended).toEqual([expect.objectContaining({ type: "attempt_pruned", taskId: "dirty", reason: "merged", wipSha: sh(f.repo, "rev-parse", ref) })]);
    expect(h.state().tasks["dirty"]?.pruned?.wipSha).toBe(sh(f.repo, "rev-parse", ref));
  });

  it("never removes commits not in the target, or a caller a child may still merge into", async () => {
    const f = fixture();
    f.task("ahead", { settle: "done" });
    merge(f, "ahead");
    writeFileSync(join(f.worktree("ahead"), "later.txt"), "later\n");
    sh(f.worktree("ahead"), "add", ".");
    sh(f.worktree("ahead"), "commit", "-q", "-m", "after the merge");
    f.task("unmerged", { settle: "done" });
    f.push({ type: "merge", taskId: "unmerged", branch: `octoswarm/${RUN}/unmerged`, status: "merged", sha: "0".repeat(40) });
    f.task("caller", { settle: "done" });
    merge(f, "caller");
    const child = { id: "child", title: "child", objective: "c", ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1, parent: { taskId: "caller", agentId: "caller-a1" } } as unknown as TaskSpec;
    f.push({ type: "plan_revised", revision: 2, trigger: "t", agentId: "planner-1", summary: "", added: ["child"], cancelled: [], goalComplete: false, tasks: [child] });
    f.push({ type: "task_status", taskId: "child", status: "blocked" });

    const h = host(f, { merged: "remove" });
    const report = await prunePass(h);
    const why = (taskId: string) => report.items.find((item) => item.taskId === taskId);
    expect(why("ahead")).toMatchObject({ status: "kept", why: expect.stringContaining("not in") });
    expect(why("unmerged")).toMatchObject({ status: "kept", why: `its branch has commits that are not in ${INTEGRATION}` });
    expect(why("caller")).toMatchObject({ status: "kept", why: "managed child child may still merge into it" });
    for (const taskId of ["ahead", "unmerged", "caller"]) expect(existsSync(f.worktree(taskId))).toBe(true);
    expect(h.appended).toEqual([]);
  });

  it("with prune.merged clean, keeps the worktree and removes only its ignored files, once", async () => {
    const f = fixture();
    f.task("t1", { settle: "done" });
    merge(f, "t1");
    mkdirSync(join(f.worktree("t1"), "node_modules"));
    writeFileSync(join(f.worktree("t1"), "node_modules", "big.bin"), Buffer.alloc(64 * 1024));
    writeFileSync(join(f.worktree("t1"), "draft.txt"), "keep me\n");

    const h = host(f, { merged: "clean" });
    const report = await prunePass(h);
    expect(report.items).toEqual([expect.objectContaining({ kind: "merged", status: "cleaned" })]);
    expect(existsSync(join(f.worktree("t1"), "node_modules"))).toBe(false);
    expect(readFileSync(join(f.worktree("t1"), "draft.txt"), "utf8")).toBe("keep me\n");
    expect(readFileSync(join(f.worktree("t1"), "t1.txt"), "utf8")).toBe("t1\n");
    expect(h.appended).toEqual([expect.objectContaining({ type: "worktree_cleaned", taskId: "t1", by: "cli" })]);
    expect(h.state().tasks["t1"]?.worktreeCleaned).toBeDefined();
    expect((await prunePass(h)).items).toEqual([]);
  });

  it("deletes a merged task's branch after the retention period, while git still finds it merged", async () => {
    const f = fixture();
    f.task("t1", { settle: "done" });
    merge(f, "t1");
    const h = host(f, { merged: "remove" });
    await prunePass(h);
    expect((await prunePass(h)).branches).toEqual([]);
    const later = { ...h, now: () => T0 + 3_600_000 + 3 * 24 * 3_600_000 + 1 };
    expect((await prunePass(later, { dryRun: true })).branches).toEqual([expect.objectContaining({ kind: "merged", taskId: "t1", status: "would delete" })]);
    const report = await prunePass(later);
    expect(report.branches).toEqual([expect.objectContaining({ kind: "merged", status: "deleted" })]);
    expect(() => sh(f.repo, "rev-parse", "--verify", "-q", `refs/heads/octoswarm/${RUN}/t1`)).toThrow();
    expect(h.appended.at(-1)).toMatchObject({ type: "branch_pruned", taskId: "t1", reason: "merged" });
  });
});

describe("pruning in a live run", () => {
  it("serves a prune request mid-run, then recreates the worktree from its branch when the planner accepts the task", async () => {
    const repo = tempDir("prune-live");
    sh(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# test\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-q", "-m", "init");
    const config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker"];
    config.maxAttempts = 1;
    config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
    let runDir = "";
    let pruneAnswer: { taken: boolean; result?: unknown } | undefined;
    const registry = new AdapterRegistry();
    registry.register(
      new FakeAdapter(
        async (revision) => {
          if (revision === 1) return { summary: "one task", tasks: [{ id: "m5", title: "Missions", objective: "Build missions", ownedPaths: [], definitionOfDone: ["missions exist"] }] };
          if (revision === 2) {
            const request = submitPrune(runDir);
            pruneAnswer = await waitForPruneResult(runDir, request.id, { takenMs: 5_000, resultMs: 20_000 });
            return { summary: "the commit is enough", accept: [{ task: "m5", reason: "its commit is what we need" }] };
          }
          return { summary: "done", goalComplete: true };
        },
        async (_taskId, request) => {
          await commitFile(request.cwd, "missions.json", "[1]\n");
          return "fail";
        },
      ),
    );
    const orchestrator = await Orchestrator.create("Build missions", { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();
    const events = readEvents(join(runDir, "events.jsonl"));

    expect(pruneAnswer?.taken).toBe(true);
    expect((pruneAnswer?.result as { report: { items: { taskId: string; status: string }[] } }).report.items).toEqual([expect.objectContaining({ taskId: "m5", status: "pruned" })]);
    const types = events.filter((event) => ["attempt_pruned", "worktree_restored", "merge_succeeded"].includes(event.type)).map((event) => event.type);
    expect(types).toEqual(["attempt_pruned", "worktree_restored", "merge_succeeded"]);
    expect(events.find((event) => event.type === "attempt_pruned")).toMatchObject({ taskId: "m5", agentIds: ["m5-a1"], by: "cli" });
    expect(events.find((event) => event.type === "worktree_restored")).toMatchObject({ taskId: "m5", reason: "accepted by the planner" });
    expect(outcome.state.tasks.m5?.status).toBe("done");
    expect(outcome.state.tasks.m5?.pruned).toBeUndefined();
    expect(outcome.status).toBe("completed");
  });
});

describe("prune config", () => {
  it("is on by default and validates its settings", () => {
    expect(DEFAULT_CONFIG.prune).toEqual({ enabled: true, worktrees: "auto", branchRetentionDays: 3, intervalMinutes: 10, merged: "remove" });
    const dir = tempDir("prune-config");
    const write = (prune: unknown): string => {
      const path = join(dir, `c${Math.random()}.json`);
      writeFileSync(path, JSON.stringify({ prune }));
      return path;
    };
    expect(loadConfig(dir, write({ worktrees: "manual", branchRetentionDays: 0 })).config.prune).toMatchObject({ enabled: true, worktrees: "manual", branchRetentionDays: 0 });
    expect(loadConfig(dir, write(false)).config.prune.enabled).toBe(false);
    expect(() => loadConfig(dir, write({ worktrees: "always" }))).toThrow(/prune.worktrees/);
    expect(loadConfig(dir, write({ merged: "clean" })).config.prune.merged).toBe("clean");
    expect(() => loadConfig(dir, write({ merged: "never" }))).toThrow(/prune.merged must be one of remove, clean, keep/);
    expect(() => loadConfig(dir, write({ interval: 5 }))).toThrow(/prune.interval is not a setting/);
  });
});
