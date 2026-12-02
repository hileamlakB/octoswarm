import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, type RedQueueConfig } from "../src/config/config.js";
import type { FailingTestVerdict, RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import type { RunContext } from "../src/orchestrator/context.js";
import { bypassesHold, classifyTests, extractFailingTests, FIX_TASK_REASON, namesTest, RedQueue, rerunCommand, suspectMerges, testFile, type Rerunner } from "../src/orchestrator/red-queue.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState, type MergeRecord } from "../src/state/run-state.js";

const MIN = 60_000;
const T0 = Date.parse("2026-10-20T00:00:00.000Z");
const GREEN = "a".repeat(40);
const RED = "b".repeat(40);
const RED2 = "c".repeat(40);

const GUT_OUTPUT = [
  "res://tests/unit/test_mission_data.gd",
  "[Failed]: tests/unit/test_mission_data.gd::test_loads_every_mission",
  "  expected 12 got 11",
  "tests/unit/test_weapon_stats.gd::test_rifle_damage failed",
  "regressions 2: tests/unit/test_mission_data.gd::test_loads_every_mission, tests/unit/test_weapon_stats.gd::test_rifle_damage",
].join("\n");

function spec(id: string, extra: Partial<TaskSpec> = {}): TaskSpec {
  return { id, title: id, objective: `work on ${id}`, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1, ...extra };
}

class MockGate implements Rerunner {
  runs: { sha: string; tests: string[] }[] = [];
  constructor(
    private readonly result: (tests: readonly string[]) => { passed: boolean; output: string },
    private readonly files: ReadonlySet<string> = new Set(["tests/unit/test_mission_data.gd", "tests/unit/test_weapon_stats.gd"]),
  ) {}
  async run(sha: string, tests: readonly string[]) {
    this.runs.push({ sha, tests: [...tests] });
    return this.result(tests);
  }
  async exists(_sha: string, file: string) {
    return this.files.has(file);
  }
}

function harness(redQueue: Partial<RedQueueConfig> = {}, gate: Rerunner = new MockGate(() => ({ passed: true, output: "" }))) {
  const state = createRunState();
  const events: RunEvent[] = [];
  const triggers: string[] = [];
  let now = T0;
  let seq = 0;
  const log = {
    append(input: RunEventInput) {
      const event = { ...input, seq: ++seq, ts: new Date(now).toISOString() } as RunEvent;
      applyEvent(state, event);
      events.push(event);
      return event;
    },
  };
  const config = mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: { rerun: "run-tests {tests}", ...redQueue } } } });
  const stopController = new AbortController();
  const context = { state, config, log, stopController, activity: () => undefined, worktreeRoot: () => "/nonexistent/worktrees", paths: { dir: "/nonexistent/run" } } as unknown as RunContext;
  const queue = new RedQueue(context, config.merge.promote.redQueue!, { trigger: (text) => void triggers.push(text), changed: () => undefined, fixProfile: () => ({ profile: "worker" }), now: () => now }, gate);
  log.append({ type: "run_started", runId: "r", goal: "g", repo: "/r", baseSha: GREEN, integrationBranch: "octoswarm/r", budget: {}, mergeMode: "mergeInQueue" });
  let merges = 0;
  const h = {
    state,
    events,
    triggers,
    queue,
    stopController,
    log,
    at(minutes: number) {
      now = T0 + minutes * MIN;
    },
    merge(taskId: string, files: string[]) {
      log.append({ type: "task_created", task: spec(taskId) });
      merges++;
      log.append({ type: "merge_succeeded", taskId, branch: `octoswarm/r/${taskId}`, branchSha: "f".repeat(40), baseSha: GREEN, sha: `${merges}`.padStart(40, "0"), files, commits: 1 });
    },
    promotion(sha: string, passed: boolean, detail = GUT_OUTPUT) {
      log.append({ type: "integration_gate_started", sha, merges, reason: "merges", gates: ["command: run-tests"] });
      log.append({ type: "integration_gate_result", sha, merges, reason: "merges", passed, durationMs: 20 * MIN, ...(passed ? {} : { gate: "command: run-tests", detail }) });
    },
  };
  return h;
}

describe("failing test ids", () => {
  it("are read from common runner formats, in order and once", () => {
    expect(extractFailingTests(GUT_OUTPUT)).toEqual(["tests/unit/test_mission_data.gd::test_loads_every_mission", "tests/unit/test_weapon_stats.gd::test_rifle_damage"]);
    expect(extractFailingTests(" FAIL  src/a.test.ts > adds\n FAIL  src/b.test.ts\n ✓ src/c.test.ts\n")).toEqual(["src/a.test.ts", "src/b.test.ts"]);
    expect(extractFailingTests("--- FAIL: TestParse (0.01s)\n--- FAIL: TestParse/empty\nok\n")).toEqual(["TestParse", "TestParse/empty"]);
    expect(extractFailingTests("tests/test_x.py::TestA::test_b FAILED\n")).toEqual(["tests/test_x.py::TestA::test_b"]);
    expect(extractFailingTests("\u001b[31mtests/t.gd::test_a\u001b[0m failed")).toEqual(["tests/t.gd::test_a"]);
  });

  it("use the configured pattern instead when there is one", () => {
    expect(extractFailingTests("BROKEN <alpha>\nBROKEN <beta>\n", "^BROKEN <(\\w+)>")).toEqual(["alpha", "beta"]);
  });

  it("fill {tests} and {files} in the rerun command, shell-quoted", () => {
    const tests = ["tests/a.gd::test_x", "tests/a.gd::test_y", "tests/b.gd::test_z"];
    expect(rerunCommand("gut {files}", tests)).toBe("gut tests/a.gd tests/b.gd");
    expect(rerunCommand("pytest {tests}", ["tests/t.py::test_a[x y]", "tests/t.py::test_b"])).toBe("pytest 'tests/t.py::test_a[x y]' tests/t.py::test_b");
    expect(testFile("TestParse")).toBeUndefined();
  });
});

describe("classifying failing tests on the last green commit (mock gate)", () => {
  const ids = ["tests/unit/test_mission_data.gd::test_loads_every_mission", "tests/unit/test_weapon_stats.gd::test_rifle_damage"];

  it("calls tests that pass there regressions", async () => {
    const gate = new MockGate(() => ({ passed: true, output: "all passed" }));
    const result = await classifyTests(ids, GREEN, gate, { cache: new Map() });
    expect(result.tests.map((test) => test.verdict)).toEqual(["regression", "regression"]);
    expect(gate.runs).toEqual([{ sha: GREEN, tests: ids }]);
  });

  it("calls tests that fail there too pre-existing, the rest regressions", async () => {
    const gate = new MockGate(() => ({ passed: false, output: `${ids[1]} failed` }));
    const result = await classifyTests(ids, GREEN, gate, { cache: new Map() });
    expect(result.tests).toEqual([
      { id: ids[0], verdict: "regression" },
      { id: ids[1], verdict: "pre-existing" },
    ]);
  });

  it("calls tests whose file is not there new, without rerunning them", async () => {
    const gate = new MockGate(() => ({ passed: true, output: "" }), new Set(["tests/unit/test_weapon_stats.gd"]));
    const result = await classifyTests(ids, GREEN, gate, { cache: new Map() });
    expect(result.tests.map((test) => test.verdict)).toEqual(["new", "regression"]);
    expect(gate.runs[0]!.tests).toEqual([ids[1]]);
  });

  it("says unknown when a failing rerun of several names none", async () => {
    const gate = new MockGate(() => ({ passed: false, output: "crashed" }));
    expect((await classifyTests(ids, GREEN, gate, { cache: new Map() })).tests.map((test) => test.verdict)).toEqual(["unknown", "unknown"]);
    expect((await classifyTests([ids[0]!], GREEN, gate, { cache: new Map() })).tests[0]!.verdict).toBe("pre-existing");
  });

  it("caches verdicts per green commit", async () => {
    const gate = new MockGate(() => ({ passed: true, output: "" }));
    const cache = new Map<string, FailingTestVerdict>();
    await classifyTests(ids, GREEN, gate, { cache });
    const again = await classifyTests(ids, GREEN, gate, { cache });
    expect(again.cached).toBe(2);
    expect(gate.runs).toHaveLength(1);
    await classifyTests(ids, RED, gate, { cache });
    expect(gate.runs).toHaveLength(2);
  });
});

describe("suspect merges and task ownership", () => {
  const merge = (taskId: string, files: string[]): MergeRecord => ({ taskId, files }) as unknown as MergeRecord;

  it("are merges that touched the test file or files named like it", () => {
    const suspects = suspectMerges("tests/unit/test_mission_data.gd::test_loads_every_mission", [merge("ui", ["ui/menu.gd"]), merge("data", ["game/mission_data.gd", "game/missions/m1.tres"]), merge("test", ["tests/unit/test_mission_data.gd"])]);
    expect(suspects.map((item) => item.merge.taskId).sort()).toEqual(["data", "test"]);
  });

  it("a task names a test by fixes, by id in its text, or by a long test name", () => {
    const id = "tests/unit/test_mission_data.gd::test_loads_every_mission";
    expect(namesTest(spec("a", { fixes: [id] }), id)).toBe(true);
    expect(namesTest(spec("b", { objective: `make ${id} pass` }), id)).toBe(true);
    expect(namesTest(spec("c", { definitionOfDone: ["test_loads_every_mission passes"] }), id)).toBe(true);
    expect(namesTest(spec("d"), id)).toBe(false);
  });
});

describe("red queue: classification, fix tasks, fix-first hold", () => {
  it("classifies a red promotion into the report and the promotion's state", async () => {
    const gate = new MockGate((tests) => ({ passed: false, output: `${tests[1]} failed` }));
    const h = harness({}, gate);
    h.promotion(GREEN, true);
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    const sections = await h.queue.classify(RED, GUT_OUTPUT);
    expect(gate.runs[0]!.sha).toBe(GREEN);
    expect(sections[0]).toContain("tests/unit/test_mission_data.gd::test_loads_every_mission: regression");
    expect(sections[0]).toContain("suspect merges: data (game/mission_data.gd)");
    expect(sections[0]).toContain("test_rifle_damage: fails on the last green commit too");
    expect(sections[1]).toContain('"fixes"');
    expect(h.state.integrationGates.checks.at(-1)!.classified?.tests.map((test) => test.verdict)).toEqual(["regression", "pre-existing"]);
    expect(runEventLines(h.events.at(-1)!)[0]!.text).toContain("1 regression, 1 pre-existing");
  });

  it("skips classification without a rerun command, and still reports the failing tests", async () => {
    const h = harness({ rerun: undefined });
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    const sections = await h.queue.classify(RED, GUT_OUTPUT);
    expect(sections[0]).toContain("no merge.promote.redQueue.rerun command");
    expect(h.events.at(-1)).toMatchObject({ type: "promotion_classified", skipped: "no merge.promote.redQueue.rerun command" });
  });

  it("adds fix tasks for failing tests no task names after the planning pass, one per test file", async () => {
    const h = harness();
    h.merge("data", ["game/mission_data.gd"]);
    h.log.append({ type: "task_created", task: spec("rifle-fix", { fixes: ["tests/unit/test_weapon_stats.gd::test_rifle_damage"] }) });
    h.promotion(RED, false);
    await h.queue.classify(RED, GUT_OUTPUT);
    h.queue.afterPlanning("some other trigger");
    expect(h.events.filter((event) => event.type === "fix_task_created")).toHaveLength(0);
    h.queue.afterPlanning(`The promotion at ${RED.slice(0, 10)} failed`);
    const created = h.events.filter((event) => event.type === "fix_task_created");
    expect(created).toHaveLength(1);
    const task = h.state.tasks["fix-mission-data"]!;
    expect(task.spec.fixes).toEqual(["tests/unit/test_mission_data.gd::test_loads_every_mission"]);
    expect(task.spec.reason).toBe(FIX_TASK_REASON);
    expect(task.spec.objective).toContain("tests/unit/test_mission_data.gd::test_loads_every_mission (regression");
    expect(task.spec.objective).toContain("- data: game/mission_data.gd");
    expect(task.spec.objective).toContain("expected 12 got 11");
    expect(h.state.priority[0]).toBe("fix-mission-data");
    expect(h.state.integrationGates.fixTasks).toEqual({ "tests/unit/test_mission_data.gd::test_loads_every_mission": "fix-mission-data" });
  });

  it("adds them after autoFixAfterMinutes when no planning pass answers", async () => {
    const h = harness({ autoFixAfterMinutes: 30 });
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    await h.queue.classify(RED, GUT_OUTPUT);
    h.at(29);
    h.queue.tick();
    expect(h.events.some((event) => event.type === "fix_task_created")).toBe(false);
    h.at(30);
    h.queue.tick();
    expect(h.events.filter((event) => event.type === "fix_task_created").map((event) => (event as { reason: string }).reason)).toEqual(["no planning pass answered within 30 min", "no planning pass answered within 30 min"]);
  });

  it("adds none with autoFix off", async () => {
    const h = harness({ autoFix: false });
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    await h.queue.classify(RED, GUT_OUTPUT);
    h.queue.afterPlanning(RED);
    expect(h.events.some((event) => event.type === "fix_task_created")).toBe(false);
  });

  it("holds after holdAfterFailures red promotions; fix tasks bypass the hold, other merges wait until green", async () => {
    const h = harness({ holdAfterFailures: 2 });
    h.promotion(GREEN, true);
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    h.queue.updateHold();
    expect(h.queue.holding).toBe(false);
    h.merge("more", ["game/other.gd"]);
    h.promotion(RED2, false);
    await h.queue.classify(RED2, GUT_OUTPUT);
    h.queue.updateHold();
    expect(h.queue.holding).toBe(true);
    expect(h.events.find((event) => event.type === "queue_hold_started")).toMatchObject({ reason: "2 red promotions in a row", failedInRow: 2 });
    expect(h.triggers.at(-1)).toContain("holds for fixes");

    h.log.append({ type: "task_created", task: spec("fixer", { fixes: ["tests/unit/test_mission_data.gd::test_loads_every_mission"] }) });
    h.log.append({ type: "task_created", task: spec("feature") });
    expect(bypassesHold(h.state, "fixer", h.queue.failing())).toBe(true);
    expect(bypassesHold(h.state, "feature", h.queue.failing())).toBe(false);
    await h.queue.waitToMerge("fixer");

    let released = false;
    const waiting = h.queue.waitToMerge("feature").then(() => void (released = true));
    await Promise.resolve();
    expect(released).toBe(false);
    expect(h.state.integrationGates.hold?.held).toEqual(["feature"]);
    expect(runEventLines(h.events.at(-1)!)[0]!.text).toContain("feature's merge waits for the fix-first hold");

    h.at(45);
    h.merge("fixer", ["game/mission_data.gd"]);
    h.promotion("d".repeat(40), true);
    h.queue.updateHold();
    await waiting;
    expect(released).toBe(true);
    expect(h.events.find((event) => event.type === "queue_hold_ended")).toMatchObject({ reason: "a promotion is green", released: 1, heldMs: 45 * MIN });
    expect(h.queue.holding).toBe(false);
  });

  it("holds once main has not moved for holdAfterMinutes while the latest promotion is red", () => {
    const h = harness({ holdAfterFailures: 0, holdAfterMinutes: 120 });
    h.promotion(GREEN, true);
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    h.at(119);
    expect(h.queue.holdReason()).toBeUndefined();
    h.at(121);
    expect(h.queue.holdReason()).toMatch(/has not moved for 121 min with 1 untested merge/);
  });

  it("lets a stop release merges waiting on the hold", async () => {
    const h = harness({ holdAfterFailures: 1 });
    h.merge("data", ["game/mission_data.gd"]);
    h.promotion(RED, false);
    h.queue.updateHold();
    h.log.append({ type: "task_created", task: spec("feature") });
    const waiting = h.queue.waitToMerge("feature");
    h.stopController.abort();
    await waiting;
    expect(h.queue.holding).toBe(true);
  });
});

describe("redQueue config", () => {
  it("has defaults and validates the rerun command and pattern", () => {
    expect(DEFAULT_CONFIG.merge.promote.redQueue).toEqual({ enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 });
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: false } } }).merge.promote.redQueue!.enabled).toBe(false);
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: { rerun: "gut {files}", holdAfterMinutes: 60 } } } }).merge.promote.redQueue).toMatchObject({ rerun: "gut {files}", holdAfterMinutes: 60, holdAfterFailures: 2 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: { rerun: "gut" } } } })).toThrow(/\{tests\} or \{files\}/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: { failingTests: "no group" } } } })).toThrow(/capture group/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { redQueue: { holdAfter: 2 } } } })).toThrow(/not a setting/);
  });
});
