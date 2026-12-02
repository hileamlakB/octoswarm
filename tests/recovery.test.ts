import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { claudeCommand } from "../src/agents/claude-code.js";
import { codexCommand } from "../src/agents/codex.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { restoreSnapshot, snapshotWorktree } from "../src/git/wip.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { stopOrphans } from "../src/orchestrator/recovery.js";
import type { AgentNode } from "../src/state/run-state.js";
import { FakeAdapter, defaultWork, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-recover-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function config(recovery: Partial<Config["recovery"]>): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  base.roles.planner = { backend: "fake", model: "fake-planner" };
  base.roles.worker = { backend: "fake", model: "fake-worker" };
  base.preflight = false;
  base.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  base.explicit = ["planner", "worker"];
  base.maxAttempts = 3;
  base.recovery = { ...base.recovery, ...recovery };
  return base;
}

function start(work: WorkScript, recovery: Partial<Config["recovery"]>) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(() => ({ summary: "one task", finishWhenDone: true, tasks: [{ id: "only", title: "Only", objective: "Do it", ownedPaths: [], definitionOfDone: ["done"] }] }), work));
  return { repo, options: { repo, config: config(recovery), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("recovery", () => {
  it("stops an orphaned agent process group, and leaves unrelated pids alone", async () => {
    const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    child.unref();
    const pid = child.pid!;
    const agent = { id: "w1", pid, processCommand: "sleep" } as AgentNode;
    const mismatched = { id: "w2", pid, processCommand: "claude" } as AgentNode;

    expect(await stopOrphans([mismatched])).toEqual([]);
    expect(alive(pid)).toBe(true);
    expect(await stopOrphans([agent])).toEqual([{ agentId: "w1", pid }]);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(alive(pid)).toBe(false);
  });

  it("snapshots uncommitted and untracked files without touching the index, and restores them", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "README.md"), "# changed\n");
    writeFileSync(join(repo, "new.txt"), "new file\n");
    const ref = "refs/octoswarm/wip/test/only";

    const sha = await snapshotWorktree(repo, ref, "wip");
    expect(sha).toBeDefined();
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toContain("?? new.txt");
    expect(await snapshotWorktree(repo, ref, "wip")).toBeUndefined();

    execFileSync("git", ["checkout", "--", "."], { cwd: repo });
    rmSync(join(repo, "new.txt"));
    await restoreSnapshot(repo, sha!, false);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# changed\n");
    expect(existsSync(join(repo, "new.txt"))).toBe(true);
    expect(execFileSync("git", ["log", "--oneline"], { cwd: repo, encoding: "utf8" }).trim().split("\n")).toHaveLength(1);
  });

  it("stops an agent that goes quiet and retries its task with a brief on what it left", async () => {
    const prompts: string[] = [];
    const work: WorkScript = async (taskId, request: AgentRunRequest, onEvent) => {
      prompts.push(request.prompt);
      if (prompts.length > 1) return defaultWork(taskId, request, onEvent);
      writeFileSync(join(request.cwd, "partial.txt"), "half done\n");
      await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      return "abort";
    };
    const { options } = start(work, { heartbeatSeconds: 1, hungMinutes: 4 / 60, retryBaseSeconds: 0 });
    const orchestrator = await Orchestrator.create("Do it", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(Object.values(outcome.state.agents).some((agent) => agent.hung)).toBe(true);
    expect(outcome.state.tasks.only?.attempt).toBe(2);
    expect(prompts[1]).toContain("no output for");
    expect(prompts[1]).toContain("partial.txt");
  });

  it("backs off before retrying a failed attempt", async () => {
    const started: number[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      started.push(Date.now());
      return started.length === 1 ? "fail" : defaultWork(taskId, request, onEvent);
    };
    const { options } = start(work, { retryBaseSeconds: 1 });
    const outcome = await (await Orchestrator.create("Do it", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(started[1]! - started[0]!).toBeGreaterThanOrEqual(1000);
  });

  it("continues a backend session with each CLI's resume syntax", () => {
    const base: AgentRunRequest = {
      agentId: "t-a2",
      prompt: "brief",
      cwd: "/tmp/wt",
      model: "m",
      extraArgs: [],
      readOnly: false,
      allowSubagents: false,
      writableDirs: ["/repo/.git"],
      env: {},
      timeoutMs: 1000,
      rawLogPath: "/tmp/raw.jsonl",
      signal: new AbortController().signal,
      resumeSessionId: "sess-1",
    };
    expect(claudeCommand(base, {}).args).toEqual(expect.arrayContaining(["--resume", "sess-1"]));
    const codex = codexCommand(base, {}).args;
    expect(codex.slice(0, 3)).toEqual(["exec", "resume", "sess-1"]);
    expect(codex).not.toContain("-C");
    expect(codex).toEqual(expect.arrayContaining(["-c", 'sandbox_mode="workspace-write"', "-c", 'sandbox_workspace_write.writable_roots=["/repo/.git"]']));
  });
});
