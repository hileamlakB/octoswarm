import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { ResourceHost } from "../src/resources/sample.js";
import { ResourceService } from "../src/resources/service.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const GB = 1024 ** 3;
const MEMORY = "/sys/fs/cgroup/octo.slice/memory.current";
const EVENTS = "/sys/fs/cgroup/octo.slice/memory.events";

function makeRepo(): string {
  const repo = tempDir("octo-admit-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function testConfig(): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  config.resources = { ...config.resources, enabled: true, sampleSeconds: 1, heavy: { ...config.resources.heavy, enabled: false }, disk: { ...config.resources.disk, minFreeGB: 20 } };
  return config;
}

/** A 57 GB slice whose usage the test moves. */
function sliceHost(files: Record<string, string>): ResourceHost {
  return { platform: "linux", read: (path) => files[path], list: () => [], cores: () => 8, load1: () => 1, totalmem: () => 64 * GB, freemem: () => 8 * GB };
}

function sliceFiles(usedGb: number): Record<string, string> {
  return {
    "/sys/fs/cgroup/cgroup.controllers": "memory pids",
    "/proc/self/cgroup": "0::/octo.slice/run.scope\n",
    "/sys/fs/cgroup/octo.slice/memory.max": `${57 * GB}\n`,
    [MEMORY]: `${usedGb * GB}\n`,
    [EVENTS]: "oom_kill 0\n",
  };
}

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(plan: PlanScript, work: WorkScript, files: Record<string, string>, host: Partial<ResourceHost> = {}) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  const config = testConfig();
  const orchestrator = await Orchestrator.create("Build things", { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
  // The run's own resource service, reading a fake cgroup instead of this machine.
  const context = (orchestrator as unknown as { context: { resources?: ResourceService } }).context;
  context.resources = new ResourceService(config.resources, orchestrator.log, join(orchestrator.runDir, "heavy"), { ...sliceHost(files), ...host });
  context.resources.diskPaths = [repo, orchestrator.runDir];
  return orchestrator;
}

describe("resource admission", () => {
  it("holds workers at the hard mark without failing them, and starts them when memory recovers", async () => {
    const files = sliceFiles(55);
    let started = 0;
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two tasks", finishWhenDone: true, tasks: [task("a"), task("b")] } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      started++;
      return defaultWork(taskId, request, onEvent);
    };
    const orchestrator = await start(plan, work, files);
    const running = orchestrator.execute();
    await sleep(1_500);
    expect(started).toBe(0);
    files[MEMORY] = `${20 * GB}\n`;
    const outcome = await running;
    expect(outcome.status).toBe("completed");
    expect(started).toBe(2);
    const events = readEvents(runPaths(orchestrator.runDir).events);
    const resumed = events.find((event) => event.type === "resource_admission" && event.level === "ok");
    const firstWorker = events.find((event) => event.type === "agent_spawned" && event.role === "worker");
    expect(resumed && firstWorker && resumed.seq < firstWorker.seq).toBe(true);
    expect(events.some((event) => event.type === "task_status" && event.status === "failed")).toBe(false);
  }, 30_000);

  it("holds workers while the disk is nearly full, with memory fine, and starts them once space is freed", async () => {
    let free = 5 * GB;
    let started = 0;
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two tasks", finishWhenDone: true, tasks: [task("a"), task("b")] } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      started++;
      return defaultWork(taskId, request, onEvent);
    };
    const orchestrator = await start(plan, work, sliceFiles(10), { disk: () => ({ device: 1, freeBytes: free, totalBytes: 200 * GB }) });
    const running = orchestrator.execute();
    await sleep(1_500);
    expect(started).toBe(0);
    free = 120 * GB;
    const outcome = await running;
    expect(outcome.status).toBe("completed");
    expect(started).toBe(2);
    const events = readEvents(runPaths(orchestrator.runDir).events);
    const paused = events.find((event) => event.type === "resource_admission" && event.level === "hard");
    expect(paused?.type === "resource_admission" && paused.reason).toMatch(/^disk 5\.0 GB free of 200 GB on .+ \(floor 20 GB\)$/);
    expect(events.some((event) => event.type === "resource_status" && event.disk?.[0]?.freeBytes === 120 * GB)).toBe(true);
  }, 30_000);

  it("near the limit, starts one agent at a time instead of none", async () => {
    const files = sliceFiles(48);
    let running = 0;
    let peak = 0;
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Three tasks", finishWhenDone: true, tasks: [task("a"), task("b"), task("c")] } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      running++;
      peak = Math.max(peak, running);
      await sleep(150);
      running--;
      return defaultWork(taskId, request, onEvent);
    };
    const orchestrator = await start(plan, work, files);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(peak).toBe(1);
  }, 30_000);

  it("requeues an agent the kernel's OOM killer stopped and resumes its session", async () => {
    const files = sliceFiles(20);
    const requests: { taskId: string; resume?: string }[] = [];
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "One task", finishWhenDone: true, tasks: [task("a")] } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      requests.push({ taskId, resume: request.resumeSessionId });
      if (requests.length === 1) {
        onEvent({ kind: "session", sessionId: "fake-session-a" });
        files[EVENTS] = "oom_kill 1\n";
        return "oom";
      }
      return defaultWork(taskId, request, onEvent);
    };
    const orchestrator = await start(plan, work, files);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(requests).toEqual([{ taskId: "a", resume: undefined }, { taskId: "a", resume: "fake-session-a" }]);
    expect(outcome.state.tasks.a?.attempt).toBe(1);
    expect(outcome.state.agents["a-a1"]?.oomKilled).toBe(true);
    expect(outcome.state.resources?.oomKills.some((kill) => kill.agentId === "a-a1")).toBe(true);
  }, 30_000);
});
