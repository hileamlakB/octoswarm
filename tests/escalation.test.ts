import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { ConfigError, DEFAULT_CONFIG, applyEscalation, mergeConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { nextEscalation } from "../src/orchestrator/escalation.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const ladder = [
  { backend: "cursor", model: "grok-4.7-high-fast" },
  { backend: "claude-code", model: "claude-sonnet-5-5" },
  { backend: "claude-code", model: "claude-opus-5-5" },
];

describe("escalation config", () => {
  it("is off by default", () => {
    expect(DEFAULT_CONFIG.escalation).toEqual([]);
  });

  it("accepts backend:model strings, profile names and objects, weakest first", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      roles: { strong: { backend: "claude-code", model: "claude-opus-5-5", effort: "high" } },
      escalation: ["cursor:grok-4.7-high-fast", { model: "codex:gpt-6-astra", effort: "medium" }, "strong"],
    });
    expect(config.escalation).toEqual([
      { backend: "cursor", model: "grok-4.7-high-fast" },
      { backend: "codex", model: "gpt-6-astra", effort: "medium" },
      { backend: "claude-code", model: "claude-opus-5-5", effort: "high" },
    ]);
  });

  it("rejects malformed ladders", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { escalation: "cursor:grok-4.7-high-fast" })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { escalation: ["nope"] })).toThrow(/unknown worker profile/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { escalation: ["planner"] })).toThrow(/unknown worker profile/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { escalation: ["codex:gpt-6-astra", "codex:gpt-6-astra"] })).toThrow(/twice/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { escalation: [{ effort: "high" }] })).toThrow(/backend:model/);
  });

  it("--escalation takes a comma-separated list", () => {
    const config = applyEscalation(structuredClone(DEFAULT_CONFIG), "cursor:grok-4.7-high-fast, claude-code:claude-opus-5-5");
    expect(config.escalation.map((step) => `${step.backend}:${step.model}`)).toEqual(["cursor:grok-4.7-high-fast", "claude-code:claude-opus-5-5"]);
  });
});

describe("nextEscalation", () => {
  it("steps to the entry after the failed model", () => {
    expect(nextEscalation(ladder, ladder[0]!)).toEqual(ladder[1]);
    expect(nextEscalation(ladder, ladder[1]!)).toEqual(ladder[2]);
  });

  it("keeps the model at the top of the ladder, off the ladder, or with no ladder", () => {
    expect(nextEscalation(ladder, ladder[2]!)).toBeUndefined();
    expect(nextEscalation(ladder, { backend: "gemini-cli", model: "gemini-3.8-flash" })).toBeUndefined();
    expect(nextEscalation([], ladder[0]!)).toBeUndefined();
  });
});

describe("escalation state and log", () => {
  it("records the runner override, the history and the escalated agent", () => {
    const ts = "2026-10-18T00:00:00.000Z";
    const state = foldEvents([
      { seq: 1, ts, type: "plan_revised", agentId: "planner-1", revision: 1, summary: "", tasks: [{ id: "a", title: "A", objective: "", ownedPaths: [], dependsOn: [], definitionOfDone: [], profile: "worker" }], cancelled: [] },
      { seq: 2, ts, type: "task_escalated", taskId: "a", from: "cursor:grok-4.7-high-fast", to: { backend: "claude-code", model: "claude-sonnet-5-5" }, attempt: 2, reason: 'gate "npm test" failed' },
      { seq: 3, ts, type: "agent_spawned", agentId: "a-a2", role: "worker", backend: "claude-code", model: "claude-sonnet-5-5", title: "A", taskId: "a", parentId: "orchestrator" },
    ] as never);
    const task = state.tasks.a!;
    expect(task.runner).toEqual({ backend: "claude-code", model: "claude-sonnet-5-5" });
    expect(task.escalations).toEqual([{ from: "cursor:grok-4.7-high-fast", to: "claude-code:claude-sonnet-5-5", attempt: 2, reason: 'gate "npm test" failed', ts }]);
    expect(state.agents["a-a2"]?.escalatedFrom).toBe("cursor:grok-4.7-high-fast");
  });

  it("shows a log line", () => {
    const line = runEventLines({ seq: 1, ts: "2026-10-18T00:00:00.000Z", type: "task_escalated", taskId: "a", from: "cursor:grok-4.7-high-fast", to: { backend: "claude-code", model: "claude-opus-5-5" }, attempt: 2, reason: "gate failed" });
    expect(line[0]?.text).toContain("escalating a from cursor:grok-4.7-high-fast to claude-code:claude-opus-5-5 for attempt 2");
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-escalation-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function testConfig(overrides: Partial<Config>): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "cheap" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.merge.mode = "gated";
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  return { ...config, ...overrides };
}

const plan: PlanScript = (revision) =>
  revision === 1
    ? { summary: "one task", finishWhenDone: true, tasks: [{ id: "a", title: "Build a", objective: "Create a.txt", ownedPaths: ["a.txt"], dependsOn: [], definitionOfDone: ["a.txt exists"] }] }
    : { summary: "done", goalComplete: true };

/** Every attempt records the model it ran on; the gate passes only for the strong model's work. */
const models: string[] = [];
const work: WorkScript = async (taskId, request, onEvent) => {
  models.push(request.model);
  const result = await defaultWork(taskId, request, onEvent);
  await commitFile(request.cwd, "model.txt", request.model);
  return result;
};

async function run(overrides: Partial<Config>) {
  models.length = 0;
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  const options = { repo, config: testConfig({ gates: [{ type: "command", run: "grep -q strong model.txt" }], ...overrides }), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
  const orchestrator = await Orchestrator.create("build a", options);
  const outcome = await orchestrator.execute();
  return { outcome, events: readEvents(runPaths(orchestrator.runDir).events) };
}

describe("escalation on retry", () => {
  it("retries a gate failure on the next model of the ladder and logs it", async () => {
    const { outcome, events } = await run({ maxAttempts: 2, escalation: [{ backend: "fake", model: "cheap" }, { backend: "fake", model: "strong" }] });
    expect(outcome.status).toBe("completed");
    expect(models).toEqual(["cheap", "strong"]);
    const escalated = events.filter((event) => event.type === "task_escalated");
    expect(escalated).toHaveLength(1);
    expect(escalated[0]).toMatchObject({ taskId: "a", from: "fake:cheap", to: { backend: "fake", model: "strong" }, attempt: 2 });
    expect(String((escalated[0] as { reason: string }).reason)).toContain("gate");
    const workers = events.filter((event) => event.type === "agent_spawned" && event.role === "worker").map((event) => (event as { model: string }).model);
    expect(workers).toEqual(["cheap", "strong"]);
    expect(outcome.state.tasks.a?.escalations).toHaveLength(1);
  }, 60_000);

  it("keeps the model when escalation is off (the default)", async () => {
    const { outcome, events } = await run({ maxAttempts: 2 });
    expect(outcome.state.tasks.a?.status).toBe("failed");
    expect(models).toEqual(["cheap", "cheap"]);
    expect(events.some((event) => event.type === "task_escalated")).toBe(false);
  }, 60_000);

  it("stays on the top of the ladder once it is reached", async () => {
    const { outcome, events } = await run({ maxAttempts: 3, gates: [{ type: "command", run: "false" }], escalation: [{ backend: "fake", model: "cheap" }, { backend: "fake", model: "mid" }] });
    expect(outcome.state.tasks.a?.status).toBe("failed");
    expect(models).toEqual(["cheap", "mid", "mid"]);
    expect(events.filter((event) => event.type === "task_escalated")).toHaveLength(1);
  }, 60_000);
});
