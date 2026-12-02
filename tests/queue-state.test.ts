import { describe, expect, it } from "vitest";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { foldEvents } from "../src/state/run-state.js";
import { failureSummary, mergesOf, queueView, triggerText } from "../ui/src/lib/queue.js";

const T0 = Date.parse("2026-10-20T00:00:00.000Z");
const MIN = 60_000;

class Log {
  readonly events: RunEvent[] = [];
  private at = T0;
  constructor(start: Record<string, unknown> = {}) {
    this.push({ type: "run_started", runId: "r1", goal: "g", repo: "/repo", baseSha: "base000000", baseBranch: "main", integrationBranch: "octoswarm/r1/integration", budget: {}, ...start });
  }
  /** Moves the clock `minutes` forward. */
  wait(minutes: number): this {
    this.at += minutes * MIN;
    return this;
  }
  get now(): number {
    return this.at;
  }
  push(event: Record<string, unknown>): this {
    this.at += 1000;
    this.events.push({ seq: this.events.length + 1, ts: new Date(this.at).toISOString(), ...event } as RunEvent);
    return this;
  }
  tasks(...ids: string[]): this {
    const tasks = ids.map((id) => ({ id, title: `Title ${id}`, objective: id, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 }) as TaskSpec);
    return this.push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: ids, cancelled: [], goalComplete: false, tasks });
  }
  merge(taskId: string, sha: string): this {
    const fields = { taskId, branch: `b/${taskId}`, branchSha: "b", baseSha: "a" };
    this.push({ type: "merge_started", ...fields, files: [] });
    return this.push({ type: "merge_succeeded", ...fields, sha, files: [], commits: 1 });
  }
  start(sha: string, merges: number, reason = "merges"): this {
    return this.push({ type: "integration_gate_started", sha, merges, reason, gates: ["command: npm test"] });
  }
  result(sha: string, merges: number, passed: boolean, durationMinutes: number, detail?: string): this {
    return this.push({ type: "integration_gate_result", sha, merges, reason: "merges", passed, durationMs: durationMinutes * MIN, ...(passed ? {} : { gate: "command: npm test", detail: detail ?? "exit 1\nFAIL tests/a.test.ts" }) });
  }
}

const QUEUE = { mergeMode: "mergeInQueue", checkSchedule: { everyMerges: 3, onIdle: true } };

describe("merge queue view", () => {
  it("counts merges since the last green promotion and the next trigger", () => {
    const log = new Log(QUEUE).tasks("a", "b", "c", "d").merge("a", "sha-a").merge("b", "sha-b");
    const queue = queueView(foldEvents(log.events), log.now);
    expect(queue.mode).toBe("mergeInQueue");
    expect(queue.noun).toBe("promotion");
    expect(queue.green).toMatchObject({ sha: "base000000", isBase: true, merges: 0 });
    expect(queue.head).toMatchObject({ sha: "sha-b", merges: 2 });
    expect(queue.untested).toBe(2);
    expect(queue.untestedSplit).toEqual({ failed: 0, testing: 0, fresh: 2 });
    expect(queue.trigger).toEqual({ kind: "merges", count: 2, every: 3, inferred: false, onIdle: true });
    expect(triggerText(queue.trigger)).toBe("2/3 merges or idle");
    expect(queue.blocker).toBeUndefined();
  });

  it("follows a promotion from running to promoted", () => {
    const log = new Log(QUEUE).tasks("a", "b", "c").merge("a", "sha-a").merge("b", "sha-b").merge("c", "sha-c");
    log.start("sha-c", 3).wait(4);
    let queue = queueView(foldEvents(log.events), log.now);
    expect(queue.trigger.kind).toBe("running");
    expect(queue.running).toMatchObject({ sha: "sha-c", number: 1, fromMerges: 0, gates: ["command: npm test"] });
    expect(queue.running!.elapsedMs).toBeGreaterThanOrEqual(4 * MIN);
    expect(queue.untestedSplit).toEqual({ failed: 0, testing: 3, fresh: 0 });

    log.result("sha-c", 3, true, 5).push({ type: "promoted", sha: "sha-c", merges: 3, landed: true, branch: "main" });
    queue = queueView(foldEvents(log.events), log.now);
    expect(queue.running).toBeUndefined();
    expect(queue.green).toMatchObject({ sha: "sha-c", isBase: false, merges: 3 });
    expect(queue.untested).toBe(0);
    expect(queue.history).toHaveLength(1);
    expect(queue.history[0]).toMatchObject({ passed: true, promoted: true, durationMs: 5 * MIN, newMerges: 3 });
  });

  it("calls the queue the blocker after failures in a row, with what each failure covered and the planner's answer", () => {
    const log = new Log(QUEUE).tasks("a", "b", "c", "d", "e", "fix-a");
    log.merge("a", "aaaa0000").merge("b", "bbbb0000").start("bbbb0000", 2).result("bbbb0000", 2, false, 10, "\u001b[31mexit 1\u001b[0m\nTests 40\nregressions 1: tests/a.test.ts::adds\nlogs: /tmp/x");
    log.push({ type: "plan_revised", revision: 2, trigger: 'Promotion gate "command: npm test" failed on the integration branch (the merge queue) at bbbb0000. Nothing was promoted', agentId: "planner-2", summary: "Adds fix-a.", added: ["fix-a"], cancelled: [], goalComplete: false });
    log.merge("c", "cccc0000").start("cccc0000", 3).result("cccc0000", 3, false, 12);
    log.merge("d", "dddd0000").start("dddd0000", 4).wait(2);
    log.merge("e", "eeee0000");
    const state = foldEvents(log.events);
    const queue = queueView(state, log.now + 9 * 60 * MIN);

    expect(queue.failedInRow).toBe(2);
    expect(queue.untestedSplit).toEqual({ failed: 3, testing: 1, fresh: 1 });
    expect(queue.blocker).toBe("main hasn\u2019t moved for 9h \u00b7 2 promotions failed \u00b7 5 merges untested");
    expect(queue.running).toMatchObject({ number: 3, estimateMs: 12 * MIN });

    const [first, second] = queue.history;
    expect(first).toMatchObject({ passed: false, gate: "command: npm test", summary: "regressions 1: tests/a.test.ts::adds" });
    expect(first!.detail).not.toContain("\u001b");
    expect(first!.answer).toMatchObject({ revision: 2, added: ["fix-a"], summary: "Adds fix-a." });
    expect(mergesOf(state, first!).map((record) => record.taskId)).toEqual(["a", "b"]);
    expect(second).toMatchObject({ passed: false, newMerges: 1, summary: "FAIL tests/a.test.ts" });
    expect(second!.answer).toBeUndefined();
    expect(mergesOf(state, second!).map((record) => record.taskId)).toEqual(["a", "b", "c"]);
  });

  it("lists work waiting to enter the queue and promotions waiting for a heavy slot", () => {
    const log = new Log(QUEUE).tasks("a", "b", "c", "d");
    log.push({ type: "task_status", taskId: "d", status: "gating" });
    log.push({ type: "conflict_retry_started", taskId: "b", attempt: 1, retry: 2, conflictFiles: ["x"], waitsFor: "a" });
    log.push({ type: "merge_started", taskId: "c", branch: "b/c", branchSha: "b", baseSha: "a", files: [] });
    log.merge("a", "sha-a").start("sha-a", 1).wait(20);
    log.push({ type: "promotion_starved", phase: "paused", gate: "promotion", name: "integration check", waitedMs: 20 * MIN, usedBytes: 1, softBytes: 1, limitBytes: 2, estimateBytes: 1, agentCommandsRunning: 0, agentCommandsWaiting: 3 });
    let queue = queueView(foldEvents(log.events), log.now);
    expect(queue.waiting).toEqual([
      { taskId: "b", title: "Title b", state: "conflict retry 2", detail: "after a" },
      { taskId: "d", title: "Title d", state: "checking" },
    ]);
    expect(queue.merging.map((record) => record.taskId)).toEqual(["c"]);
    expect(queue.running?.starved?.name).toBe("integration check");
    expect(queue.blocker).toContain("promotion waiting 20m for a heavy slot");

    log.push({ type: "promotion_starved", phase: "resumed", gate: "promotion", name: "integration check", waitedMs: 21 * MIN, usedBytes: 1, softBytes: 1, limitBytes: 2, estimateBytes: 1, agentCommandsRunning: 0, agentCommandsWaiting: 0 });
    queue = queueView(foldEvents(log.events), log.now);
    expect(queue.running?.starved).toBeUndefined();
    expect(queue.blocker).toBeUndefined();
  });

  it("infers the merge cadence from older logs without a schedule", () => {
    const log = new Log({ mergeMode: "mergeInQueue" }).tasks("a", "b", "c", "d", "e", "f", "g", "h");
    for (const id of ["a", "b", "c", "d"]) log.merge(id, `sha-${id}`);
    log.start("sha-d", 4).result("sha-d", 4, false, 1);
    for (const id of ["e", "f", "g"]) log.merge(id, `sha-${id}`);
    log.start("sha-g", 7).result("sha-g", 7, false, 1).merge("h", "sha-h");
    const queue = queueView(foldEvents(log.events), log.now);
    expect(queue.trigger).toMatchObject({ kind: "merges", count: 1, every: 3, inferred: true });
    expect(triggerText(queue.trigger)).toBe("1/~3 merges");
  });

  it("reads integration checks the same way in gated mode", () => {
    const log = new Log({ checkSchedule: { everyMerges: 2 } }).tasks("a", "b", "c");
    log.merge("a", "sha-a").merge("b", "sha-b").start("sha-b", 2).result("sha-b", 2, true, 3).merge("c", "sha-c");
    const queue = queueView(foldEvents(log.events), log.now);
    expect(queue.mode).toBe("gated");
    expect(queue.noun).toBe("check");
    expect(queue.green).toMatchObject({ sha: "sha-b", merges: 2, isBase: false });
    expect(queue.untested).toBe(1);
    expect(triggerText(queue.trigger)).toBe("1/2 merges");
    expect(queue.history[0]).toMatchObject({ passed: true, number: 1 });

    log.start("sha-c", 3).result("sha-c", 3, false, 2).wait(60).start("sha-c", 3).result("sha-c", 3, false, 2);
    const failing = queueView(foldEvents(log.events), log.now + 60 * MIN);
    expect(failing.blocker).toMatch(/^No green check for 2h · 2 checks failed · 1 merge untested$/);
  });

  it("derives each pipeline stage with its count, oldest wait and why it is stuck", () => {
    const log = new Log(QUEUE);
    const spec = (id: string, dependsOn: string[] = []): TaskSpec => ({ id, title: id, objective: id, ownedPaths: [], dependsOn, definitionOfDone: [], budget: {}, profile: "worker", revision: 1 }) as TaskSpec;
    const tasks = [spec("a"), spec("b"), spec("chk"), spec("mrg"), spec("run"), spec("ready"), spec("later", ["run"])];
    log.push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: tasks.map((task) => task.id), cancelled: [], goalComplete: false, tasks });
    log.merge("a", "aaaa000001").merge("b", "bbbb000002");
    log.push({ type: "task_status", taskId: "a", status: "done" }).push({ type: "task_status", taskId: "b", status: "done" });
    log.start("bbbb000002", 2).result("bbbb000002", 2, false, 10, "exit 1\nFailing Tests 6\nFAIL a\nlogs: /x").start("bbbb000002", 2).result("bbbb000002", 2, false, 12, "exit 1\nFailing Tests 6");
    log.push({ type: "task_status", taskId: "run", status: "running", agentId: "run-1", attempt: 1 });
    log.push({ type: "agent_spawned", agentId: "run-1", parentId: "orchestrator", role: "worker", backend: "codex", model: "gpt-5.5", title: "run", taskId: "run" });
    log.push({ type: "task_status", taskId: "chk", status: "gating" }).push({ type: "task_status", taskId: "mrg", status: "merging" });
    log.push({ type: "task_status", taskId: "ready", status: "queued" }).push({ type: "task_status", taskId: "later", status: "queued" });
    const memory = { usedBytes: 81, limitBytes: 100 };
    log.push({ type: "resource_status", level: "soft", source: "host", memory, cpu: { cores: 8, load1: 1 }, pids: {}, runningAgents: 1, queuedTasks: 2, queuedSpawns: 0, heavy: { running: 2, waiting: 3 } });
    log.push({ type: "resource_admission", level: "soft", previous: "ok", paused: true, reason: "machine at 81% memory" });
    log.push({ type: "process_reaped", owner: "run-1", agentId: "run-1", taskId: "run", kind: "heavy", name: "godot", reason: "memory", bytes: 8e9, durationMs: 1000, pressure: "pressure", message: "m", processes: 1 });
    log.wait(30);
    const queue = queueView(foldEvents(log.events), log.now);
    const stage = Object.fromEntries(queue.stages.map((item) => [item.id, item]));
    expect(queue.stages.map((item) => item.id)).toEqual(["pending", "queued", "running", "checks", "merge", "integration", "promotion", "main"]);
    expect(stage.pending).toMatchObject({ count: 1, items: [{ taskId: "later", detail: "waits on run" }] });
    expect(stage.queued).toMatchObject({ count: 1, reason: "admission paused: memory 81%" });
    expect(stage.queued!.oldestMs).toBeGreaterThanOrEqual(30 * MIN);
    expect(stage.running).toMatchObject({ count: 1, reason: "heavy slots full: 3 commands waiting", items: [{ taskId: "run", detail: "gpt-5.5" }] });
    expect(stage.running!.note).toMatch(/^1 runaway stopped in the last hour \(latest godot/);
    expect(stage.checks).toMatchObject({ count: 1, items: [{ taskId: "chk" }] });
    expect(stage.merge).toMatchObject({ count: 1, items: [{ taskId: "mrg", detail: "waiting to merge" }] });
    expect(stage.integration).toMatchObject({ count: 2, reason: "2 in failed promotions", note: "0/3 new since last promotion" });
    expect(stage.promotion).toMatchObject({ count: 0, reason: "promotion red: 6 failing tests", note: "next 0/3 merges" });
    expect(stage.promotion!.items[0]!.detail).toBe("failed, 6 failing tests · 2 merges · 12m");
    expect(stage.main).toMatchObject({ count: 2, note: "run base, nothing promoted" });
    expect(stage.main!.reason).toMatch(/^main hasn\u2019t moved for /);
  });

  it("is inactive before anything merges", () => {
    const log = new Log(QUEUE);
    expect(queueView(foldEvents(log.events), log.now).active).toBe(false);
  });
});

describe("failureSummary", () => {
  it("takes the last line naming a failure, skipping log paths", () => {
    expect(failureSummary("Tests 9\nFAIL at abc after 9s: regressions 2: a b\nlogs: /srv/x")).toBe("FAIL at abc after 9s: regressions 2: a b");
    expect(failureSummary("timed out")).toBe("timed out");
    expect(failureSummary("all quiet\nexit 2")).toBe("exit 2");
    expect(failureSummary(undefined)).toBeUndefined();
  });
});
