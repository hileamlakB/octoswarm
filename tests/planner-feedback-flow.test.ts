import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, loadConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { lateFeedbackPath } from "../src/orchestrator/late-feedback.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { tasksNamedIn } from "../src/orchestrator/planning.js";
import { foldEvents, queuedSteers } from "../src/state/run-state.js";
import { submitSteer } from "../src/steering/inbox.js";
import { FakeAdapter, defaultWork, type PlanScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, ms = 30_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function makeRepo(): string {
  const repo = tempDir("octo-feedflow-");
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

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

describe("planning config", () => {
  it("defaults to a 30-minute planner timeout and holding only named tasks, and parses both", () => {
    expect(DEFAULT_CONFIG.planning).toMatchObject({ timeoutMinutes: 30, feedbackHold: "named" });
    const dir = mkdtempSync(join(tmpdir(), "octo-planning-"));
    writeFileSync(join(dir, "good.json"), JSON.stringify({ planning: { timeoutMinutes: 45, feedbackHold: "all" } }));
    expect(loadConfig(dir, join(dir, "good.json")).config.planning).toMatchObject({ critic: "auto", timeoutMinutes: 45, feedbackHold: "all" });
    writeFileSync(join(dir, "zero.json"), JSON.stringify({ planning: { timeoutMinutes: 0 } }));
    expect(() => loadConfig(dir, join(dir, "zero.json"))).toThrow(/planning.timeoutMinutes/);
    writeFileSync(join(dir, "hold.json"), JSON.stringify({ planning: { feedbackHold: "some" } }));
    expect(() => loadConfig(dir, join(dir, "hold.json"))).toThrow(/planning.feedbackHold/);
  });

  it("gives planner agents the configured timeout", async () => {
    const adapter = new FakeAdapter(() => ({ summary: "done", goalComplete: true }));
    const outcome = await (await Orchestrator.create("Nothing to do", setup(adapter, (config) => (config.planning.timeoutMinutes = 45)))).execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.plannerRequests[0]?.timeoutMs).toBe(45 * 60_000);
  });
});

describe("tasksNamedIn", () => {
  it("finds ids of tasks that have not started as whole words only", () => {
    const state = foldEvents([]);
    for (const [id, status] of [["lit-q1", "pending"], ["lit-q12", "queued"], ["paper", "running"], ["fig", "blocked"]] as const) {
      state.taskOrder.push(id);
      state.tasks[id] = { status, spec: task(id) } as never;
    }
    expect([...tasksNamedIn(state, ["Cancel `lit-q1` and redo fig; paper is fine."])].sort()).toEqual(["fig", "lit-q1"]);
    expect([...tasksNamedIn(state, ["lit-q12 should go first", "nothing else"])]).toEqual(["lit-q12"]);
    expect([...tasksNamedIn(state, ["lit-q1x", ""])]).toEqual([]);
  });
});

describe("feedback while tasks are ready", () => {
  /** a runs first (concurrency 1); feedback naming c arrives; b and c become ready during the feedback pass. */
  async function scenario(hold: "named" | "all") {
    let runDir = "";
    let releasePlan = false;
    let releaseA = false;
    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "three tasks", finishWhenDone: true, tasks: [task("a"), task("b"), task("c")] };
      await waitFor(() => releasePlan, 100_000);
      return { summary: "read the feedback", finishWhenDone: true };
    };
    const adapter = new FakeAdapter(plan, async (taskId, request, onEvent) => {
      if (taskId === "a") await waitFor(() => releaseA, 100_000);
      return defaultWork(taskId, request, onEvent);
    });
    const orchestrator = await Orchestrator.create(
      "Build a, b and c",
      setup(adapter, (config) => {
        config.concurrency = 1;
        config.explicit.push("concurrency");
        config.planning.feedbackHold = hold;
      }),
    );
    runDir = orchestrator.runDir;
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));
    const running = orchestrator.execute();
    expect(await waitFor(() => state().tasks.a?.status === "running")).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Task c should use the new schema.", source: "cli" });
    expect(await waitFor(() => adapter.calls.includes("plan:2"))).toBe(true);
    releaseA = true;
    if (hold === "named") expect(await waitFor(() => state().tasks.b?.status === "done")).toBe(true);
    else await sleep(2000);
    const mid = state();
    releasePlan = true;
    const outcome = await running;
    return { mid, outcome, events: readEvents(join(runDir, "events.jsonl")) };
  }

  it("keeps starting ready tasks during a feedback pass and holds only the ones it names", async () => {
    const { mid, outcome, events } = await scenario("named");
    expect(outcome.status).toBe("completed");
    // Mid-pass: b ran and merged, c (named in the feedback) waited.
    expect(mid.planRevision).toBe(1);
    expect(mid.tasks.c?.status).not.toBe("running");
    expect(mid.tasks.c?.status).not.toBe("done");
    const revised = ofType(events, "plan_revised").find((event) => event.revision === 2)!;
    const cRunning = ofType(events, "task_status").find((event) => event.taskId === "c" && event.status === "running")!;
    expect(cRunning.seq).toBeGreaterThan(revised.seq);
  }, 180_000);

  it("holds every ready task with planning.feedbackHold all", async () => {
    const { mid, outcome } = await scenario("all");
    expect(outcome.status).toBe("completed");
    expect(mid.planRevision).toBe(1);
    expect(mid.tasks.b?.status).not.toBe("running");
    expect(mid.tasks.b?.status).not.toBe("done");
  }, 180_000);
});

describe("feedback that arrives during a pass", () => {
  it("is acknowledged by the running pass when its plan handles it, and starts no extra pass", async () => {
    let runDir = "";
    let releasePlan = false;
    let lateFile = "";
    const plan: PlanScript = async (revision, prompt) => {
      if (revision === 1) return { summary: "one long task", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) {
        expect(prompt).toContain(lateFeedbackPath(runDir));
        await waitFor(() => releasePlan, 100_000);
        lateFile = readFileSync(lateFeedbackPath(runDir), "utf8");
        const id = /^## (\S+) \(sent/m.exec(lateFile)?.[1];
        return { summary: "read both", finishWhenDone: true, acknowledged: id ? [id, "made-up-id"] : [] };
      }
      return { summary: "should not run", finishWhenDone: true };
    };
    let releaseWork = false;
    const adapter = new FakeAdapter(plan, async (taskId, request, onEvent) => {
      await waitFor(() => releaseWork, 100_000);
      return defaultWork(taskId, request, onEvent);
    });
    const orchestrator = await Orchestrator.create("Build a", setup(adapter));
    runDir = orchestrator.runDir;
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));
    const running = orchestrator.execute();
    expect(await waitFor(() => state().tasks.a?.status === "running")).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "First feedback.", source: "cli" });
    expect(await waitFor(() => adapter.calls.includes("plan:2"))).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Second feedback, already covered.", source: "cli" });
    expect(await waitFor(() => existsSync(lateFeedbackPath(runDir)) && readFileSync(lateFeedbackPath(runDir), "utf8").includes("already covered"))).toBe(true);
    releasePlan = true;
    expect(await waitFor(() => state().planRevision === 2)).toBe(true);
    await sleep(1500);
    releaseWork = true;
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(lateFile).toContain("Second feedback, already covered.");
    expect(lateFile).not.toContain("First feedback.");
    expect(adapter.calls.filter((call) => call === "plan:3")).toHaveLength(0);
    const feedback = outcome.state.steers.filter((steer) => steer.agentId === "planner");
    expect(feedback.map((steer) => [steer.text, steer.status, steer.handled?.revision])).toEqual([
      ["First feedback.", "acknowledged", 2],
      ["Second feedback, already covered.", "acknowledged", 2],
    ]);
    const revised = ofType(readEvents(join(runDir, "events.jsonl")), "plan_revised").find((event) => event.revision === 2)!;
    expect(revised.lateFeedback).toEqual([feedback[1]!.steerId]);
    expect(existsSync(lateFeedbackPath(runDir))).toBe(false);
    expect(queuedSteers(outcome.state, "planner")).toEqual([]);
  }, 180_000);

  it("coalesces several messages into one follow-up pass", async () => {
    let runDir = "";
    let releasePlan = false;
    const prompts = new Map<number, string>();
    const plan: PlanScript = async (revision, prompt) => {
      prompts.set(revision, prompt);
      if (revision === 1) return { summary: "one long task", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) await waitFor(() => releasePlan, 100_000);
      return { summary: `pass ${revision}`, finishWhenDone: true };
    };
    let releaseWork = false;
    const adapter = new FakeAdapter(plan, async (taskId, request, onEvent) => {
      await waitFor(() => releaseWork, 100_000);
      return defaultWork(taskId, request, onEvent);
    });
    const orchestrator = await Orchestrator.create("Build a", setup(adapter));
    runDir = orchestrator.runDir;
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));
    const running = orchestrator.execute();
    expect(await waitFor(() => state().tasks.a?.status === "running")).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Message one.", source: "cli" });
    expect(await waitFor(() => prompts.has(2))).toBe(true);
    for (const text of ["Message two.", "Message three.", "Message four."]) {
      submitSteer(runDir, { agentId: "planner", text, source: "cli" });
      await sleep(400);
    }
    releasePlan = true;
    expect(await waitFor(() => state().planRevision === 3)).toBe(true);
    await sleep(1500);
    releaseWork = true;
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1", "plan:2", "plan:3"]);
    for (const text of ["Message two.", "Message three.", "Message four."]) expect(prompts.get(3)).toContain(text);
    expect(outcome.state.steers.filter((steer) => steer.agentId === "planner").map((steer) => steer.handled?.revision)).toEqual([2, 3, 3, 3]);
  }, 180_000);
});
