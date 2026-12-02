import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, ConfigError, mergeConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { plannerBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { SerialQueue } from "../src/orchestrator/serial.js";
import { PlanParseError, parsePlanOutput, type PlanContext } from "../src/plan/plan-output.js";
import { loadTemplate } from "../src/prompts/templates.js";
import { efficiency } from "../src/state/efficiency.js";
import { createRunState, foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-speed-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

/** Like the end-to-end tests' config, but without a concurrency limit. */
function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.merge.mode = "gated";
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  return { ...config, ...overrides };
}

function setup(plan: PlanScript, work: WorkScript = defaultWork, overrides: Partial<Config> = {}) {
  const repo = makeRepo();
  const adapter = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { repo, adapter, options: { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn,
  definitionOfDone: [`${id}.txt exists`],
  ...extra,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

describe("Parallelism", () => {
  it("has no default concurrency limit: every ready task starts at once", async () => {
    const ids = ["t1", "t2", "t3", "t4", "t5", "t6"];
    let running = 0;
    let peak = 0;
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Six independent tasks", finishWhenDone: true, tasks: ids.map((id) => task(id)) } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      running++;
      peak = Math.max(peak, running);
      await waitFor(() => peak === ids.length, 5_000);
      running--;
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work);
    expect(options.config.concurrency).toBeUndefined();
    const outcome = await (await Orchestrator.create("Six things", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(peak).toBe(ids.length);
  });

  it("keeps starting tasks while another task's gate runs", async () => {
    // a's gate waits until c's worker has started; c can only start after b merged. When gates
    // held up the scheduler, a's gate blocked b's merge and timed out.
    const gate = `if [ "$(basename "$PWD")" = a ]; then for i in $(seq 900); do [ -f ../started-c ] && exit 0; sleep 0.1; done; exit 1; fi`;
    const plan: PlanScript = (revision) =>
      revision === 1 ? { summary: "a, b, then c", finishWhenDone: true, tasks: [task("a"), task("b"), task("c", ["b"])] } : { summary: "done", goalComplete: true };
    const work: WorkScript = async (taskId, request: AgentRunRequest, onEvent) => {
      if (taskId === "b") await sleep(400);
      if (taskId === "c") writeFileSync(join(request.cwd, "..", "started-c"), "");
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work, { gates: [{ type: "has-commits" }, { type: "command", run: gate }], maxAttempts: 1 });
    const orchestrator = await Orchestrator.create("a, b and c", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(Object.fromEntries(Object.entries(outcome.state.tasks).map(([id, item]) => [id, item.status]))).toEqual({ a: "done", b: "done", c: "done" });
    const events = readEvents(runPaths(orchestrator.runDir).events);
    const seqOf = (match: (event: (typeof events)[number]) => boolean) => events.find(match)?.seq ?? Number.POSITIVE_INFINITY;
    const aGating = seqOf((event) => event.type === "task_status" && event.taskId === "a" && event.status === "gating");
    const cRunning = seqOf((event) => event.type === "task_status" && event.taskId === "c" && event.status === "running");
    const aPassed = seqOf((event) => event.type === "gate_result" && event.taskId === "a" && event.gate.startsWith("command"));
    expect(aGating).toBeLessThan(cRunning);
    expect(cRunning).toBeLessThan(aPassed);
  }, 120_000);

  it("runs several tasks' gates at the same time and merges them one by one", async () => {
    // Each gate waits for the other's marker: it passes only if both gates run at once.
    const gate = `touch "../gate-$(basename "$PWD")"; for i in $(seq 900); do [ "$(ls ../gate-* | wc -l)" -ge 2 ] && exit 0; sleep 0.1; done; exit 1`;
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "two", finishWhenDone: true, tasks: [task("left"), task("right")] } : { summary: "done", goalComplete: true });
    const { options } = setup(plan, defaultWork, { gates: [{ type: "command", run: gate }], maxAttempts: 1 });
    const orchestrator = await Orchestrator.create("left and right", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    const events = readEvents(runPaths(orchestrator.runDir).events);
    const merges = events.filter((event) => event.type === "merge_started" || event.type === "merge_succeeded").map((event) => `${event.type}:${"taskId" in event ? event.taskId : ""}`);
    expect(merges).toHaveLength(4);
    // Never two merges open at once.
    expect(merges[0]?.split(":")[1]).toBe(merges[1]?.split(":")[1]);
    expect(merges[2]?.split(":")[1]).toBe(merges[3]?.split(":")[1]);
  }, 120_000);

  it("serial queue runs sections one at a time in order, and survives a failing section", async () => {
    const queue = new SerialQueue();
    const order: string[] = [];
    const section = (name: string, ms: number, fail = false) => () =>
      new Promise<string>((resolve, reject) => {
        order.push(`start:${name}`);
        setTimeout(() => {
          order.push(`end:${name}`);
          if (fail) reject(new Error(name));
          else resolve(name);
        }, ms);
      });
    const results = await Promise.allSettled([queue.run(section("a", 30)), queue.run(section("b", 5, true)), queue.run(section("c", 1))]);
    expect(order).toEqual(["start:a", "end:a", "start:b", "end:b", "start:c", "end:c"]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected", "fulfilled"]);
  });
});

describe("Worker model pool", () => {
  it("parses workerPool entries: profile names, backend:model strings and objects with notes", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      roles: { reviewer: { backend: "codex", model: "gpt-5.5" } },
      workerPool: [
        { model: "claude-code:claude-opus-5-5", description: "Strongest; core engine work" },
        "claude-code:claude-sonnet-5-5",
        { model: "codex:gpt-5.5-mini", description: "Fast and cheap; small confined tasks", effort: "low" },
        "reviewer",
      ],
    });
    expect(config.workerPool).toEqual(["claude-code", "claude-code-2", "codex", "reviewer"]);
    expect(config.roles["claude-code"]).toMatchObject({ backend: "claude-code", model: "claude-opus-5-5", description: "Strongest; core engine work" });
    expect(config.roles["codex"]).toMatchObject({ model: "gpt-5.5-mini", effort: "low" });
    expect(config.roles.worker).toMatchObject({ backend: "claude-code", model: "claude-opus-5-5" });
    expect(config.explicit).toContain("workers");
    expect(() => mergeConfig(DEFAULT_CONFIG, { workerPool: [{ description: "no model" }] })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { workerPool: ["nope"] })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { workerPool: [] })).toThrow(ConfigError);
  });

  it("has no default concurrency and keeps an explicit one", () => {
    expect(DEFAULT_CONFIG.concurrency).toBeUndefined();
    const config = mergeConfig(DEFAULT_CONFIG, { concurrency: 3 });
    expect(config.concurrency).toBe(3);
    expect(config.explicit).toContain("concurrency");
  });

  it("shows the pool and the user's notes to the planner, and assigns tasks from it", async () => {
    let prompt = "";
    const plan: PlanScript = (revision, text) => {
      if (revision > 1) return { summary: "done", goalComplete: true };
      prompt = text;
      return {
        summary: "Big and small",
        finishWhenDone: true,
        tasks: [
          task("engine", [], { backend: "fake", model: "fake-strong", profileReason: "core, risky" }),
          task("fixture", [], { backend: "fake", model: "fake-light", profileReason: "small and confined" }),
          task("unassigned"),
        ],
      };
    };
    const config = mergeConfig(testConfig(), {
      workerPool: [
        { model: "fake:fake-strong", description: "Strongest; use for core work" },
        { model: "fake:fake-light", description: "Faster and cheaper; small confined tasks" },
      ],
    });
    const briefs: Record<string, string> = {};
    const work: WorkScript = async (taskId, request, onEvent) => {
      briefs[taskId] = request.prompt;
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work, config);
    const orchestrator = await Orchestrator.create("Mixed work", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(briefs.fixture).toContain("start subagents for them in the same step");
    expect(briefs.fixture).toContain("The user allows these models for this run");
    expect(briefs.fixture).toContain("fake / fake-light: Faster and cheaper; small confined tasks");
    const shape = efficiency(outcome.state).shape;
    expect(shape.peakWorkers).toBe(3);
    expect(shape.peakAgents).toBeGreaterThanOrEqual(3);
    expect(shape.maxDepth).toBe(2);
    expect(prompt).toContain("Worker models the user allows");
    expect(prompt).toContain("fake / fake-strong (default): Strongest; use for core work");
    expect(prompt).toContain("fake / fake-light: Faster and cheaper; small confined tasks");
    expect(prompt).not.toContain('"concurrency": 2');
    const models = Object.fromEntries(Object.values(outcome.state.agents).filter((agent) => agent.role === "worker").map((agent) => [agent.taskId, agent.model]));
    expect(models).toEqual({ engine: "fake-strong", fixture: "fake-light", unassigned: "fake-strong" });
    expect(outcome.state.tasks.fixture?.spec.profileReason).toBe("small and confined");
    const replayed = foldEvents(readEvents(runPaths(orchestrator.runDir).events));
    expect(replayed.settings.workerPool?.map((item) => item.model)).toEqual(["fake-strong", "fake-light"]);
    expect(replayed.settings.workerPool?.[1]?.description).toBe("Faster and cheaper; small confined tasks");
  });
});

describe("Worker models from the goal (run.workerModels)", () => {
  const available = [
    { backend: "claude-code", model: "claude-opus-5-5" },
    { backend: "claude-code", model: "claude-sonnet-5-5" },
    { backend: "codex", model: "gpt-5.5" },
  ];
  const context = (extra: Partial<PlanContext> = {}): PlanContext => ({ revision: 1, existingTaskIds: new Set(), profiles: new Set(["worker"]), runners: available, available, ...extra });
  const output = (body: object) => `\`\`\`json\n${JSON.stringify(body)}\n\`\`\``;

  it("restricts tasks to the listed models and defaults unassigned tasks to the first", () => {
    const plan = parsePlanOutput(
      output({
        run: { workerModels: ["claude-code:claude-opus-5-5", "claude-code:claude-sonnet-5-5"] },
        tasks: [task("big", [], { backend: "claude-code", model: "claude-sonnet-5-5", profileReason: "small" }), task("other")],
      }),
      context(),
    );
    expect(plan.run?.workerModels).toEqual(["claude-code:claude-opus-5-5", "claude-code:claude-sonnet-5-5"]);
    expect(plan.tasks[0]).toMatchObject({ backend: "claude-code", model: "claude-sonnet-5-5" });
    expect(plan.tasks[1]).toMatchObject({ backend: "claude-code", model: "claude-opus-5-5", profileReason: "the first worker model the goal lists" });
    expect(() =>
      parsePlanOutput(output({ run: { workerModels: ["claude-code:claude-opus-5-5"] }, tasks: [task("x", [], { backend: "codex", model: "gpt-5.5" })] }), context()),
    ).toThrow(/not available/);
  });

  it("rejects a listed model this machine cannot run, and malformed entries", () => {
    expect(() => parsePlanOutput(output({ run: { workerModels: ["claude-code:claude-haiku-9"] }, tasks: [] }), context())).toThrow(/not available on this machine/);
    expect(() => parsePlanOutput(output({ run: { workerModels: ["haiku"] }, tasks: [] }), context())).toThrow(PlanParseError);
  });

  it("keeps an earlier revision's list, and lets a pool from flags or config win", () => {
    const later = parsePlanOutput(output({ tasks: [task("y")] }), context({ revision: 2, goalModels: ["codex:gpt-5.5"], runners: [{ backend: "codex", model: "gpt-5.5" }] }));
    expect(later.tasks[0]).toMatchObject({ backend: "codex", model: "gpt-5.5" });
    const pooled = parsePlanOutput(output({ run: { workerModels: ["codex:gpt-5.5"] }, tasks: [task("z")] }), context({ pool: ["worker"], runners: [{ backend: "claude-code", model: "claude-opus-5-5" }] }));
    expect(pooled.run?.workerModels).toBeUndefined();
    expect(pooled.tasks[0]?.profile).toBe("worker");
  });

  it("folds run.workerModels into the run choices", () => {
    const state = foldEvents([
      { seq: 1, ts: "2026-10-18T00:00:00.000Z", type: "plan_revised", revision: 1, trigger: "t", agentId: "planner-1", summary: "", tasks: [], added: [], cancelled: [], goalComplete: false, run: { workerModels: ["codex:gpt-5.5"] } },
    ]);
    expect(state.runChoices.workerModels).toEqual(["codex:gpt-5.5"]);
  });
});

describe("Recursive fan-out with managed agents", () => {
  async function tool(request: AgentRunRequest, name: string, args: Record<string, unknown>): Promise<{ error: boolean; text: string }> {
    const launch = request.coordination!;
    const response = await fetch(launch.url, {
      method: "POST",
      headers: { ...launch.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
    });
    const payload = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
    return { error: payload.result.isError === true, text: payload.result.content[0]?.text ?? "" };
  }

  it("lets spawned agents spawn their own on a cheaper pool model, with no depth or width limit", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "one lane", finishWhenDone: true, tasks: [task("lane", [], { backend: "fake", model: "fake-strong" })] } : { summary: "done", goalComplete: true });
    let outside = "";
    const work: WorkScript = async (taskId, request, onEvent) => {
      const level = taskId.split("--").length;
      if (level === 1) outside = (await tool(request, "spawn", { title: "elsewhere", objective: "x", backendModel: "fake:fake-unlisted" })).text;
      if (level <= 2) {
        const ids: string[] = [];
        for (const part of ["a", "b", "c"]) {
          const file = `${taskId}--${part}.txt`;
          const spawned = await tool(request, "spawn", { title: part, objective: `Create ${file}`, ownedPaths: [file], definitionOfDone: [`${file} exists`], backendModel: "fake:fake-light" });
          expect(spawned.error).toBe(false);
          ids.push((JSON.parse(spawned.text) as { id: string }).id);
        }
        await defaultWork(taskId, request, onEvent);
        for (let settled = false; !settled; ) settled = (JSON.parse((await tool(request, "wait", { ids })).text) as { settled: boolean }).settled;
        return "handoff";
      }
      return defaultWork(taskId, request, onEvent);
    };
    const config = mergeConfig(testConfig(), { workerPool: ["fake:fake-strong", { model: "fake:fake-light", description: "cheap" }] });
    const { options } = setup(plan, work, config);
    const outcome = await (await Orchestrator.create("Fan out", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(outside).toContain("fake:fake-unlisted is not available in this run");
    const workers = Object.values(outcome.state.agents).filter((agent) => agent.role === "worker");
    // 1 lane, 3 children, 9 grandchildren; every spawned agent on the light model.
    expect(workers).toHaveLength(13);
    expect(workers.filter((agent) => agent.model === "fake-light")).toHaveLength(12);
    expect(Object.values(outcome.state.tasks).every((item) => item.status === "done")).toBe(true);
    const shape = efficiency(outcome.state).shape;
    expect(shape.maxDepth).toBe(4);
    expect(shape.peakWorkers).toBeGreaterThanOrEqual(10);
  }, 120_000);
});

describe("Planner brief", () => {
  it("asks for parallel plans and leaves concurrency unset in the contract", () => {
    const template = loadTemplate(tempDir("octo-brief-"), "planner");
    const brief = plannerBrief({
      template: template.text,
      goal: "g",
      memory: { text: "", slices: [] },
      state: createRunState(),
      trigger: "Initial planning.",
      revision: 1,
      catalog: "(catalog)",
      overrides: "",
      workerModels: "- a / b (default): strong\n- a / c: light",
    });
    expect(brief).toContain("critical path");
    expect(brief).toContain("Wall-clock time matters");
    expect(brief).toContain("parallel lanes");
    expect(brief).toContain("a conflict costs one small resolution task");
    expect(brief).not.toContain("Plan the fewest tasks");
    expect(brief).toContain('"concurrency": null');
    expect(brief).toContain('"workerModels": null');
    expect(brief).toContain("- a / c: light");
    const without = plannerBrief({ template: template.text, goal: "g", memory: { text: "", slices: [] }, state: createRunState(), trigger: "t", revision: 1, catalog: "", overrides: "" });
    expect(without).not.toContain("Worker models the user allows");
  });
});
