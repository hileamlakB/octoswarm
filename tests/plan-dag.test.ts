import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, loadConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent, TaskSpec, TaskStatus } from "../src/events/types.js";
import { workerBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { criticTrigger, proposedShape } from "../src/orchestrator/planning.js";
import { analyzePlan, briefQuality, chainLike, concurrencyLimit, disjointPaths, formatBriefs, formatShape, limitBinds, scheduledLength, softlyBlocked } from "../src/plan/analysis.js";
import { PlanParseError, parsePlanOutput, type PlanContext } from "../src/plan/plan-output.js";
import { foldEvents } from "../src/state/run-state.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const spec = (id: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({
  id,
  title: id,
  objective: id,
  ownedPaths: [`${id}/**`],
  dependsOn: [],
  definitionOfDone: [],
  budget: {},
  profile: "worker",
  revision: 1,
  ...extra,
});
const open = (...specs: TaskSpec[]) => specs.map((item) => ({ spec: item, status: "pending" as TaskStatus }));

describe("plan shape", () => {
  it("measures a chain and a fan-out by size", () => {
    const chain = analyzePlan(open(spec("a", { size: "s" }), spec("b", { dependsOn: ["a"], size: "m" }), spec("c", { dependsOn: ["b"], size: "s" })));
    expect(chain).toMatchObject({ tasks: 3, totalWork: 4, criticalPath: 4, criticalTasks: ["a", "b", "c"], width: 1, ratio: 1, edges: 2, unsized: 0 });
    expect(chain.suspicious.map((edge) => edge.why)).toEqual(["no reason given", "no reason given"]);
    expect(chainLike(chain)).toBe(true);

    const lanes = analyzePlan(
      open(
        spec("contracts", { size: "s", provides: ["Level type"] }),
        ...["l1", "l2", "l3", "l4"].map((id) => spec(id, { size: "m", consumes: ["level type"], dependsOn: ["contracts"], dependencyReasons: { contracts: { reason: "needs the Level type" } } })),
        spec("docs", { size: "s" }),
      ),
    );
    expect(lanes).toMatchObject({ tasks: 6, totalWork: 10, criticalPath: 3, width: 4, ratio: 3.33, suspicious: [] });
    expect(chainLike(lanes)).toBe(false);
    expect(formatShape(lanes)).toBe("6 tasks, critical path 3 of 10 units, width 4, parallelism 3.3x");
  });

  it("simulates a concurrency limit", () => {
    const tasks = open(spec("c", { size: "s" }), ...["a", "b", "d", "e"].map((id) => spec(id, { size: "m", dependsOn: ["c"] })));
    const shape = analyzePlan(tasks);
    expect(shape).toMatchObject({ criticalPath: 3, width: 4 });
    expect(scheduledLength(tasks, 1)).toBe(9);
    expect(scheduledLength(tasks, 2)).toBe(5);
    expect(scheduledLength(tasks, 4)).toBe(3);
    expect(concurrencyLimit(tasks, shape, 4)).toBeUndefined();
    expect(concurrencyLimit(tasks, shape, Number.POSITIVE_INFINITY)).toBeUndefined();
    const two = concurrencyLimit(tasks, shape, 2);
    expect(two).toEqual({ concurrency: 2, length: 5 });
    expect(limitBinds(shape, two)).toBe(true);
    expect(formatShape({ ...shape, limit: two })).toContain("5 units at the concurrency limit of 2");
    expect(limitBinds(shape, { concurrency: 3, length: 4 })).toBe(false);
  });

  it("ignores finished tasks and managed agents", () => {
    const shape = analyzePlan([
      { spec: spec("done"), status: "done" },
      { spec: spec("next", { dependsOn: ["done"] }), status: "pending" },
      { spec: spec("child", { parent: { taskId: "next", agentId: "next-a1" } }), status: "running" },
    ]);
    expect(shape).toMatchObject({ tasks: 1, criticalPath: 1, edges: 0 });
  });

  it("flags only edges with no technical need as soft", () => {
    const shape = analyzePlan(
      open(
        spec("a", { provides: ["API"] }),
        spec("ordered", { dependsOn: ["a"], dependencyReasons: { a: { reason: "milestone 2", kind: "order" } } }),
        spec("disjoint", { dependsOn: ["a"], dependencyReasons: { a: { reason: "after a" } } }),
        spec("linked", { consumes: ["api"], dependsOn: ["a"], dependencyReasons: { a: { reason: "calls it" } } }),
        spec("shared", { ownedPaths: ["a/x.ts"], dependsOn: ["a"], dependencyReasons: { a: { reason: "edits a/x.ts", kind: "file" } } }),
      ),
    );
    expect(shape.suspicious.map((edge) => [edge.task, edge.soft])).toEqual([
      ["ordered", true],
      ["disjoint", true],
    ]);
  });

  it("compares owned paths by their literal prefixes", () => {
    expect(disjointPaths({ ownedPaths: ["src/game/**"] }, { ownedPaths: ["src/game/player.ts"] })).toBe(false);
    expect(disjointPaths({ ownedPaths: ["src/game/**"] }, { ownedPaths: ["src/ui/**"] })).toBe(true);
    expect(disjointPaths({ ownedPaths: ["src/**"] }, { ownedPaths: ["docs/*.md"] })).toBe(true);
    expect(disjointPaths({ ownedPaths: [] }, { ownedPaths: ["docs/**"] })).toBe(false);
  });

  it("finds tasks that wait only on soft edges to live tasks", () => {
    const tasks = [
      { spec: spec("a"), status: "running" as TaskStatus },
      { spec: spec("soft", { dependsOn: ["a"] }), status: "pending" as TaskStatus },
      { spec: spec("hard", { dependsOn: ["a"], dependencyReasons: { a: { reason: "uses it", kind: "interface" } } }), status: "pending" as TaskStatus },
      { spec: spec("dead"), status: "failed" as TaskStatus },
      { spec: spec("stuck", { dependsOn: ["dead"] }), status: "pending" as TaskStatus },
    ];
    expect(softlyBlocked(tasks)).toEqual([{ task: "soft", waitsOn: ["a"] }]);
  });
});

describe("brief quality", () => {
  it("counts what each brief names for its worker", () => {
    const quality = briefQuality([
      spec("full", { definitionOfDone: ["x"], readFirst: ["a.ts"], tests: ["t"], dependsOn: ["b"], dependencyReasons: { b: { reason: "uses b" } } }),
      spec("bare", { ownedPaths: [], dependsOn: ["full"] }),
    ]);
    expect(quality).toEqual({ tasks: 2, ownedPaths: 1, readFirst: 1, tests: 1, definitionOfDone: 1, explainedEdges: 1, completeness: 0.5 });
    expect(formatBriefs(quality)).toBe("briefs 50% complete: 1/2 list files to read, 1/2 name tests, 1/2 explain their dependencies");
  });
});

describe("dependency fields in the plan", () => {
  const context = (existing: string[] = []): PlanContext => ({ revision: 1, existingTaskIds: new Set(existing), profiles: new Set(["worker"]) });
  const output = (body: object) => `\`\`\`json\n${JSON.stringify({ summary: "s", ...body })}\n\`\`\``;
  const task = (id: string, extra: object = {}) => ({ id, title: id, objective: id, ownedPaths: [`${id}/**`], definitionOfDone: ["x"], ...extra });

  it("parses dependency reasons, sizes and interfaces", () => {
    const plan = parsePlanOutput(
      output({
        tasks: [
          task("contracts", { size: "s", provides: ["Level type"], readFirst: ["src/a.ts", " "], tests: ["pnpm vitest run tests/a"] }),
          task("level-1", { size: "m", consumes: ["Level type"], dependsOn: [{ task: "contracts", kind: "interface", reason: "needs the Level type" }, "contracts"] }),
        ],
      }),
      context(),
    );
    expect(plan.tasks[1]).toMatchObject({ dependsOn: ["contracts"], dependencyReasons: { contracts: { reason: "needs the Level type", kind: "interface" } }, size: "m", consumes: ["Level type"] });
    expect(plan.tasks[0]).toMatchObject({ provides: ["Level type"], size: "s", readFirst: ["src/a.ts"], tests: ["pnpm vitest run tests/a"] });
    expect(plan.tasks[1]?.readFirst).toBeUndefined();
    expect(plan.unblock).toEqual([]);
  });

  it("rejects unknown kinds and sizes", () => {
    expect(() => parsePlanOutput(output({ tasks: [task("a"), task("b", { dependsOn: [{ task: "a", kind: "vibes" }] })] }), context())).toThrow(PlanParseError);
    expect(() => parsePlanOutput(output({ tasks: [task("a", { size: "huge" })] }), context())).toThrow(PlanParseError);
  });

  it("parses unblock against existing tasks", () => {
    expect(parsePlanOutput(output({ unblock: [{ task: "old", dependsOn: ["older"], reason: "not needed" }] }), context(["old", "older"])).unblock).toEqual([
      { task: "old", dependsOn: ["older"], reason: "not needed" },
    ]);
    expect(() => parsePlanOutput(output({ unblock: [{ task: "nope", dependsOn: ["older"] }] }), context(["older"]))).toThrow(/unknown task nope/);
    expect(() => parsePlanOutput(output({ unblock: [{ task: "old", dependsOn: [] }] }), context(["old"]))).toThrow(PlanParseError);
  });

  it("folds unblocked edges and the plan shape into state", () => {
    const shape = analyzePlan(open(spec("a"), spec("b")));
    const events: RunEvent[] = [
      { type: "run_started", seq: 1, ts: "2026-10-18T00:00:00.000Z", runId: "r", goal: "g", root: "/r", baseBranch: "main", integrationBranch: "i", config: {} } as unknown as RunEvent,
      { type: "plan_revised", seq: 2, ts: "2026-10-18T00:00:01.000Z", revision: 1, trigger: "t", agentId: "p", summary: "s", added: ["a", "b"], cancelled: [], goalComplete: false, tasks: [spec("a"), spec("b", { dependsOn: ["a"], dependencyReasons: { a: { reason: "x", kind: "order" } } })] },
      { type: "plan_revised", seq: 3, ts: "2026-10-18T00:00:02.000Z", revision: 2, trigger: "t", agentId: "p", summary: "s", added: [], cancelled: [], goalComplete: false, tasks: [], unblocked: [{ taskId: "b", removed: ["a"], reason: "no need" }], shape },
    ];
    const state = foldEvents(events);
    expect(state.tasks.b?.spec.dependsOn).toEqual([]);
    expect(state.tasks.b?.spec.dependencyReasons).toEqual({});
    expect(state.plans[1]).toMatchObject({ unblocked: [{ taskId: "b", removed: ["a"] }], shape: { tasks: 2 } });
    expect(proposedShape(state, { tasks: [spec("c", { dependsOn: ["a"] })], cancel: ["b"], unblock: [] })).toMatchObject({ tasks: 2, criticalPath: 2 });
  });
});

describe("briefs", () => {
  it("tells workers what they provide, consume and build on", () => {
    const brief = workerBrief({
      template: "# {{taskId}}\n{{#startHere}}\n## Start here\n\n{{startHere}}\n{{/startHere}}\n{{memory}}\n",
      task: spec("lane", { readFirst: ["src/levels/types.ts"], tests: ["pnpm vitest run tests/lane"], provides: ["Lane API"], consumes: ["Level type"], dependsOn: ["contracts"], dependencyReasons: { contracts: { reason: "needs the Level type", kind: "interface" } } }),
      branch: "b",
      integrationBranch: "i",
      memory: { text: "", slices: [] },
      attempt: 1,
      subagents: "off",
    });
    expect(brief).toContain("- Provides (other tasks build on these in parallel, so match them exactly): Lane API");
    expect(brief).toContain("- Consumes (from other tasks; build against them as specified even if they have not merged yet): Level type");
    expect(brief).toContain("- Builds on `contracts` (interface): needs the Level type");
    expect(brief).toContain("- Read first: `src/levels/types.ts`");
    expect(brief).toContain("- Tests for this task: `pnpm vitest run tests/lane`");
    const bare = workerBrief({ template: "# {{taskId}}\n{{#startHere}}\n## Start here\n{{/startHere}}\n", task: spec("x"), branch: "b", integrationBranch: "i", memory: { text: "", slices: [] }, attempt: 1, subagents: "off" });
    expect(bare).not.toContain("## Start here");
  });

  it("shows the critic the draft, its shape and its questionable edges", () => {
    const shape = analyzePlan(open(spec("a"), spec("b", { dependsOn: ["a"] }), spec("c", { dependsOn: ["b"] })));
    const text = criticTrigger("Initial planning.", shape, '{"tasks":[]}');
    expect(text).toContain("## Plan critic");
    expect(text).toContain("critical path 3 of 3 units, width 1, parallelism 1.0x");
    expect(text).toContain("Critical path: a -> b -> c.");
    expect(text).toContain("- `b` waits on `a`: no reason given");
    expect(text).toContain('{"tasks":[]}');
  });
});

describe("planning config", () => {
  it("defaults the critic to auto and validates it", () => {
    expect(DEFAULT_CONFIG.planning).toEqual({ critic: "auto", timeoutMinutes: 30, feedbackHold: "named" });
    const dir = tempDir("octo-planning-");
    writeFileSync(join(dir, "good.json"), JSON.stringify({ planning: { critic: "off", criticModel: "codex:gpt-5.5" }, replan: { onUnderutilized: false } }));
    const { config } = loadConfig(dir, join(dir, "good.json"));
    expect(config.planning).toEqual({ critic: "off", criticModel: "codex:gpt-5.5", timeoutMinutes: 30, feedbackHold: "named" });
    expect(config.replan.onUnderutilized).toBe(false);
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ planning: { critic: "sometimes" } }));
    expect(() => loadConfig(dir, join(dir, "bad.json"))).toThrow(/planning.critic/);
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-dag-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript = defaultWork, configure: (config: Config) => void = () => {}) {
  const repo = makeRepo();
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  configure(config);
  const adapter = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { adapter, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const fileTask = (id: string, dependsOn: unknown[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });
const plansOf = (events: RunEvent[]) => events.filter((event): event is Extract<RunEvent, { type: "plan_revised" }> => event.type === "plan_revised");

describe("the plan critic", () => {
  const chain = { summary: "chain", tasks: [fileTask("a"), fileTask("b", ["a"]), fileTask("c", ["b"])] };
  const wide = { summary: "wide", finishWhenDone: true, tasks: [fileTask("a"), fileTask("b"), fileTask("c")] };

  it("reviews a chain-like draft once and records the plan it widened to", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (_revision, prompt) => {
      prompts.push(prompt);
      return prompt.includes("## Plan critic") ? wide : chain;
    };
    const { adapter, options } = setup(plan);
    const orchestrator = await Orchestrator.create("Build a, b and c", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1", "plan:1"]);
    expect(prompts[1]).toContain("- `b` waits on `a`: no reason given");
    const [first] = plansOf(readEvents(join(orchestrator.runDir, "events.jsonl")));
    expect(first?.summary).toBe("wide");
    expect(first?.critic?.before).toMatchObject({ criticalPath: 3, width: 1, ratio: 1 });
    expect(first?.shape).toMatchObject({ criticalPath: 1, width: 3, ratio: 3 });
    expect(first?.agentId).not.toBe(first?.critic?.draftAgentId);
    expect(outcome.state.plans[0]?.critic?.before.ratio).toBe(1);
  }, 60_000);

  it("asks the critic about a concurrency limit the planner chose below the plan's width, not one the user chose", async () => {
    const lanes = { summary: "lanes", finishWhenDone: true, tasks: ["a", "b", "c", "d"].map((id) => fileTask(id)) };
    const prompts: string[] = [];
    const capped = setup((_revision, prompt) => {
      prompts.push(prompt);
      return prompt.includes("## Plan critic") ? { ...lanes, run: { concurrency: 4 } } : { ...lanes, run: { concurrency: 1 } };
    });
    const orchestrator = await Orchestrator.create("Build four files", capped.options);
    expect((await orchestrator.execute()).status).toBe("completed");
    expect(prompts[1]).toContain("The draft sets `run.concurrency` to 1, below the plan's width of 4: at that limit the plan takes 4 units instead of 1.");
    expect(prompts[1]).toContain("No dependency looks unnecessary.");
    const [first] = plansOf(readEvents(join(orchestrator.runDir, "events.jsonl")));
    expect(first?.critic?.before.limit).toEqual({ concurrency: 1, length: 4 });
    expect(first?.shape?.limit).toBeUndefined();

    const user = setup(() => ({ ...lanes, run: { concurrency: 1 }, choices: [{ topic: "concurrency", choice: "one at a time", reason: "the goal says so", source: "user" }] }));
    expect((await (await Orchestrator.create("Build four files, one at a time", user.options)).execute()).status).toBe("completed");
    expect(user.adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);
  }, 90_000);

  it("does nothing with planning.critic off, or for a plan whose edges are explained", async () => {
    const plan: PlanScript = () => ({ ...chain, finishWhenDone: true });
    const off = setup(plan, defaultWork, (config) => {
      config.planning = { ...config.planning, critic: "off" };
    });
    expect((await (await Orchestrator.create("Build", off.options)).execute()).status).toBe("completed");
    expect(off.adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);

    const why = (task: string) => ({ task, kind: "data", reason: "reads its output" });
    const explained = setup(() => ({ summary: "s", finishWhenDone: true, tasks: [fileTask("a"), fileTask("b", [why("a")]), fileTask("c", [why("b")])] }));
    expect((await (await Orchestrator.create("Build", explained.options)).execute()).status).toBe("completed");
    expect(explained.adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);
  }, 60_000);
});

describe("the underutilized trigger", () => {
  it("asks the planner to unblock tasks that wait on soft edges while workers are idle, once per set", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "s", tasks: [fileTask("slow"), fileTask("after", [{ task: "slow", kind: "order", reason: "milestone order" }])] };
      if (prompt.includes("Workers are idle")) return { summary: "unblock", unblock: [{ task: "after", dependsOn: ["slow"], reason: "does not need it" }], finishWhenDone: true };
      return { summary: "done", goalComplete: true };
    };
    const started: string[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      started.push(taskId);
      if (taskId === "slow") await new Promise((resolve) => setTimeout(resolve, 2500));
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work, (config) => {
      config.replan = { ...config.replan, quietSeconds: 0 };
      config.planning = { ...config.planning, critic: "off" };
    });
    const orchestrator = await Orchestrator.create("Build", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    const idle = prompts.filter((prompt) => prompt.includes("Workers are idle"));
    expect(idle).toHaveLength(1);
    expect(idle[0]).toContain("- `after` waits on `slow`");
    const unblocked = plansOf(readEvents(join(orchestrator.runDir, "events.jsonl"))).find((event) => event.unblocked);
    expect(unblocked?.unblocked).toEqual([{ taskId: "after", removed: ["slow"], reason: "does not need it" }]);
    expect(outcome.state.tasks.after?.spec.dependsOn).toEqual([]);
  }, 60_000);
});
