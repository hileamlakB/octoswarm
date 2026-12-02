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
async function waitFor(check: () => boolean, ms = 30_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function makeRepo(): string {
  const repo = tempDir("octo-bgplan-");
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

const at = (event: RunEvent) => Date.parse(event.ts);

describe("planner passes run in the background", () => {
  it("a worker that finishes during a slow pass gates and merges at once, ready work starts, and the log replays", async () => {
    let runDir = "";
    let releasePlan = false;
    let passStarted = 0;
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));
    const plan: PlanScript = async (revision) => {
      if (revision === 1) return { summary: "three tasks", tasks: [task("a"), task("b"), task("d", ["a"])] };
      if (revision === 2) {
        passStarted = Date.now();
        // A slow planner: it answers only once the test has seen everything it checks mid-pass.
        await waitFor(() => releasePlan, 100_000);
        return { summary: "one more", finishWhenDone: true, tasks: [task("c", ["b"])] };
      }
      return { summary: "nothing to add", finishWhenDone: true };
    };
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "b") await waitFor(() => passStarted > 0, 60_000);
      return defaultWork(taskId, request, onEvent);
    };
    const adapter = new FakeAdapter(plan, work);
    // Revision 2 starts after the first merge (a); b finishes while it runs.
    const orchestrator = await Orchestrator.create("Build a, b and d", setup(adapter, (config) => (config.replan.afterMerges = 1)));
    runDir = orchestrator.runDir;
    const running = orchestrator.execute();

    expect(await waitFor(() => state().tasks.b?.status === "done" && state().tasks.d?.status === "done", 90_000)).toBe(true);
    // Still mid-pass: revision 2 has not applied.
    expect(state().planRevision).toBe(1);
    releasePlan = true;
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call === "plan:2")).toHaveLength(1);
    expect(outcome.state.tasks.c?.status).toBe("done");

    const events = readEvents(join(runDir, "events.jsonl"));
    const revised = events.find((event) => event.type === "plan_revised" && event.revision === 2);
    const bFinished = events.find((event) => event.type === "agent_finished" && outcome.state.agents[event.agentId]?.taskId === "b");
    const bGating = events.find((event) => event.type === "task_status" && event.taskId === "b" && event.status === "gating");
    const bMerged = events.find((event) => event.type === "task_status" && event.taskId === "b" && event.status === "done");
    const dRunning = events.find((event) => event.type === "task_status" && event.taskId === "d" && event.status === "running");
    if (!revised || !bFinished || !bGating || !bMerged || !dRunning) throw new Error("missing events");
    // b finished, gated and merged, and d started, all before the pass that was running applied.
    expect(bFinished.seq).toBeLessThan(revised.seq);
    expect(bMerged.seq).toBeLessThan(revised.seq);
    expect(dRunning.seq).toBeLessThan(revised.seq);
    const gateWaitMs = at(bGating) - at(bFinished);
    const passMs = at(revised) - passStarted;
    console.log(JSON.stringify({ metric: "gate start after worker finished, during a planner pass", gateWaitMs, passMs }));
    expect(gateWaitMs).toBeLessThan(passMs);
    if (revised.type !== "plan_revised") throw new Error("not a plan");
    expect(revised.base?.sha).toMatch(/^[0-9a-f]{40}$/);
    // The planner read the table before b merged.
    expect(revised.base?.seq).toBeLessThan(bMerged.seq);

    // Replay: folding the log gives the state the run ended with.
    const replayed = foldEvents(events);
    const statuses = (s: typeof replayed) => Object.fromEntries(s.taskOrder.map((id) => [id, s.tasks[id]?.status]));
    expect(statuses(replayed)).toEqual(statuses(outcome.state));
    expect(replayed.plans.map((record) => record.revision)).toEqual(outcome.state.plans.map((record) => record.revision));
    expect(replayed.planRevision).toBe(outcome.state.planRevision);
  }, 180_000);

  it("feedback that arrives during a pass gets a follow-up pass right after it", async () => {
    let runDir = "";
    let releasePlan = false;
    let releaseWork = false;
    const prompts = new Map<number, string>();
    const plan: PlanScript = async (revision, prompt) => {
      prompts.set(revision, prompt);
      if (revision === 1) return { summary: "one long task", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) {
        await waitFor(() => releasePlan, 100_000);
        return { summary: "read the first feedback", finishWhenDone: true };
      }
      return { summary: "read the second feedback", finishWhenDone: true };
    };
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
    expect(await waitFor(() => prompts.has(2))).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Second feedback.", source: "cli" });
    await sleep(1500);
    // One pass at a time: the second feedback waits for the pass that is running.
    expect(adapter.calls.filter((call) => call === "plan:3")).toHaveLength(0);
    releasePlan = true;
    expect(await waitFor(() => state().planRevision === 3)).toBe(true);
    releaseWork = true;
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(prompts.get(2)).toContain("First feedback.");
    expect(prompts.get(2)).not.toContain("Second feedback.");
    expect(prompts.get(3)).toContain("Second feedback.");
    const feedback = outcome.state.steers.filter((steer) => steer.agentId === "planner");
    expect(feedback.map((steer) => [steer.text, steer.handled?.revision])).toEqual([
      ["First feedback.", 2],
      ["Second feedback.", 3],
    ]);
    // The follow-up started while a was still running, not after the run went idle.
    const events = readEvents(join(runDir, "events.jsonl"));
    const third = events.find((event) => event.type === "plan_revised" && event.revision === 3);
    const aDone = events.find((event) => event.type === "task_status" && event.taskId === "a" && event.status === "done");
    expect(third && aDone && third.seq < aDone.seq).toBe(true);
  }, 180_000);
});
