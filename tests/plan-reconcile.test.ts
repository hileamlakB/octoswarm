import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { foldEvents } from "../src/state/run-state.js";
import { submitSteer } from "../src/steering/inbox.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, ms = 60_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function makeRepo(): string {
  const repo = tempDir("octo-planrecon-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(adapter: AgentAdapter, configure: (config: Config) => void = () => {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  config.planning = { ...config.planning, critic: "off" };
  configure(config);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { repo: makeRepo(), config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
}

const task = (id: string, dependsOn: string[] = []) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn,
  definitionOfDone: [`${id}.txt exists`],
});

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

describe("applyPlan reconciles against the live task table", () => {
  it("a task that merges during the pass keeps done; the plan's cancel of it is skipped and recorded", async () => {
    let runDir = "";
    let releaseB = false;
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));

    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "two tasks", finishWhenDone: true, tasks: [task("a"), task("b")] };
      if (revision === 2) {
        if (!(await waitFor(() => state().tasks.b?.status === "done", 45_000))) throw new Error("timed out waiting for b to finish");
        return { summary: "cancel b after it finished", cancel: ["b"], finishWhenDone: true, goalComplete: true };
      }
      return { summary: "done", goalComplete: true };
    };

    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "b") {
        if (!(await waitFor(() => releaseB, 55_000))) throw new Error("timed out waiting to release b");
      }
      return defaultWork(taskId, request, onEvent);
    };

    const adapter = new FakeAdapter(plan, work);
    const orchestrator = await Orchestrator.create("Build ab", setup(adapter, (config) => {
      config.replan = { ...config.replan, onUnderutilized: false };
    }));
    runDir = orchestrator.runDir;
    const running = orchestrator.execute();
    expect(await waitFor(() => state().tasks.b?.status === "running")).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Revise while b is still running.", source: "cli" });
    void (async () => {
      if (await waitFor(() => adapter.calls.includes("plan:2") && state().tasks.b?.status === "running", 45_000)) releaseB = true;
    })();

    const outcome = await running;
    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.b?.status).toBe("done");

    const revised = ofType(readEvents(join(runDir, "events.jsonl")), "plan_revised").find((event) => event.revision === 2);
    expect(revised?.cancelled).not.toContain("b");
    expect(revised?.reconciled).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: "b", edit: "cancel", outcome: "skipped", now: "done" })]),
    );
    expect(revised?.base?.seq).toEqual(expect.any(Number));
    expect(revised?.base?.sha).toMatch(/^[0-9a-f]{40}$/);
  }, 150_000);

  it("a new task that depends on a task merged during the pass is ready at once", async () => {
    let runDir = "";
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));

    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "one task", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) {
        if (!(await waitFor(() => state().tasks.a?.status === "done", 45_000))) throw new Error("timed out waiting for a to finish");
        return { summary: "follow-up", finishWhenDone: true, goalComplete: true, tasks: [task("c", ["a"])] };
      }
      return { summary: "done", goalComplete: true };
    };

    const adapter = new FakeAdapter(plan, defaultWork);
    const orchestrator = await Orchestrator.create("Build ac", setup(adapter, (config) => {
      config.replan = { ...config.replan, afterMerges: 1, onUnderutilized: false };
    }));
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.a?.status).toBe("done");
    expect(outcome.state.tasks.c?.status).toBe("done");
    expect(adapter.calls.filter((call) => call === "work:c")).toEqual(["work:c"]);
  }, 150_000);

  it("cancelling a task that started during the pass stops it", async () => {
    let runDir = "";
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));

    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "chain", finishWhenDone: true, tasks: [task("a"), task("x", ["a"])] };
      if (revision === 2) {
        if (!(await waitFor(() => state().tasks.x?.status === "running", 60_000))) throw new Error("timed out waiting for x to run");
        return { summary: "drop x", cancel: ["x"], finishWhenDone: true, goalComplete: true };
      }
      return { summary: "done", goalComplete: true };
    };

    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "x") {
        await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
        return "abort";
      }
      return defaultWork(taskId, request, onEvent);
    };

    const adapter = new FakeAdapter(plan, work);
    const orchestrator = await Orchestrator.create("Build ax", setup(adapter, (config) => {
      config.replan = { ...config.replan, afterMerges: 1, onUnderutilized: false };
    }));
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.a?.status).toBe("done");
    expect(outcome.state.tasks.x?.status).toBe("cancelled");

    const revised = ofType(readEvents(join(runDir, "events.jsonl")), "plan_revised").find((event) => event.revision === 2);
    expect(revised?.stopping).toEqual(["x"]);
    expect(revised?.reconciled).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: "x", edit: "cancel", outcome: "stopped", now: "running" })]),
    );
  }, 150_000);

  it("an accept of a task no longer failed is skipped", async () => {
    let runDir = "";
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));

    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "parallel", finishWhenDone: true, tasks: [task("a"), task("f")] };
      if (revision === 2) {
        if (!(await waitFor(() => state().tasks.f?.status === "done", 60_000))) throw new Error("timed out waiting for f to finish");
        return { summary: "accept anyway", finishWhenDone: true, goalComplete: true, accept: [{ task: "f", reason: "good enough" }] };
      }
      return { summary: "done", goalComplete: true };
    };

    let fAttempts = 0;
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "f") {
        fAttempts++;
        if (fAttempts === 1) return "fail";
      }
      return defaultWork(taskId, request, onEvent);
    };

    const adapter = new FakeAdapter(plan, work);
    const orchestrator = await Orchestrator.create("Build f", setup(adapter, (config) => {
      config.maxAttempts = 3;
      config.replan = { ...config.replan, afterMerges: 1, onUnderutilized: false };
    }));
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.f?.status).toBe("done");

    const revised = ofType(readEvents(join(runDir, "events.jsonl")), "plan_revised").find((event) => event.revision === 2);
    expect(revised?.accepted).toBeUndefined();
    expect(revised?.reconciled).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: "f", edit: "accept", outcome: "skipped", now: "done" })]),
    );
  }, 150_000);
});
