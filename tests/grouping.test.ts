import { describe, expect, it } from "vitest";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { foldEvents } from "../src/state/run-state.js";
import { defaultGroupBy, groupAgents, statusBucket } from "../ui/src/lib/grouping.js";

const T0 = Date.parse("2026-10-20T10:00:00.000Z");

class Builder {
  readonly events: RunEvent[] = [];
  constructor() {
    this.push({ type: "run_started", runId: "r1", goal: "g", repo: "/repo", baseSha: "base", integrationBranch: "octoswarm/r1/integration", budget: {} });
    this.push({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
  }
  push(event: Record<string, unknown>): this {
    const seq = this.events.length + 1;
    this.events.push({ seq, ts: new Date(T0 + seq * 1000).toISOString(), ...event } as RunEvent);
    return this;
  }
  tasks(...specs: (string | { id: string; profile?: string; parent?: { taskId: string; agentId: string } })[]): this {
    const tasks = specs.map((entry) => {
      const spec = typeof entry === "string" ? { id: entry } : entry;
      return { title: `Title ${spec.id}`, objective: spec.id, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1, ...spec } as TaskSpec;
    });
    return this.push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: tasks.map((task) => task.id), cancelled: [], goalComplete: false, tasks });
  }
  planner(id = "planner-1"): this {
    return this.push({ type: "agent_spawned", agentId: id, parentId: "orchestrator", role: "planner", backend: "claude-code", model: "opus", title: "Planner" });
  }
  attempt(taskId: string, n: number, options: { parentId?: string; backend?: string; model?: string } = {}): this {
    const agentId = `${taskId}-a${n}`;
    return this.push({ type: "agent_spawned", agentId, parentId: options.parentId ?? "orchestrator", role: "worker", backend: options.backend ?? "claude-code", model: options.model ?? "sonnet", title: taskId, taskId, managed: Boolean(options.parentId) });
  }
  subagent(id: string, parentId: string): this {
    return this.push({ type: "agent_spawned", agentId: id, parentId, role: "subagent", backend: "claude-code", model: "haiku", title: id });
  }
  finish(agentId: string, status: string): this {
    return this.push({ type: "agent_finished", agentId, status });
  }
  merge(taskId: string, sha: string, into?: string): this {
    const fields = { taskId, agentId: `${taskId}-a1`, branch: `b/${taskId}`, branchSha: "b", baseSha: "a", ...(into ? { into } : {}) };
    this.push({ type: "merge_started", ...fields, files: ["f"] });
    return this.push({ type: "merge_succeeded", ...fields, sha, files: ["f"], commits: 1 });
  }
  check(sha: string, merges: number, passed?: boolean): this {
    this.push({ type: "integration_gate_started", sha, merges, reason: "merges", gates: ["test"] });
    if (passed !== undefined) this.push({ type: "integration_gate_result", sha, merges, reason: "merges", passed, durationMs: 1, tree: "t" });
    return this;
  }
}

const ids = (groups: ReturnType<typeof groupAgents>): Record<string, string[]> => Object.fromEntries(groups.map((group) => [group.label, group.agentIds]));

describe("grouping", () => {
  it("groups by task with retries, subagents, spawned tasks and planners", () => {
    const b = new Builder().planner().tasks("ui-hud", "ui-menu", { id: "ui-hud-fix", parent: { taskId: "ui-hud", agentId: "ui-hud-a2" } });
    b.attempt("ui-hud", 1).finish("ui-hud-a1", "interrupted").attempt("ui-hud", 2).subagent("sub-1", "ui-hud-a2");
    b.attempt("ui-menu", 1).finish("ui-menu-a1", "done");
    b.attempt("ui-hud-fix", 1, { parentId: "ui-hud-a2" });
    const groups = groupAgents(foldEvents(b.events), "task");
    expect(ids(groups)).toEqual({
      "Title ui-hud": ["ui-hud-a1", "ui-hud-a2", "sub-1", "ui-hud-fix-a1"],
      "Title ui-menu": ["ui-menu-a1"],
      Planning: ["planner-1"],
    });
    const hud = groups.find((group) => group.id === "task:ui-hud")!;
    expect(hud.counts).toEqual({ running: 3, attention: 0, done: 0, stopped: 1 });
    expect(hud.endedAt).toBeUndefined();
    expect(groups.slice(0, 1).every((group) => group.counts.running > 0)).toBe(true);
  });

  it("groups merges by the integration commit they first landed in", () => {
    const b = new Builder().tasks("a", "b", "c", "d", "e", { id: "a-help", parent: { taskId: "a", agentId: "a-a1" } });
    for (const id of ["a", "b", "c", "d", "e"]) b.attempt(id, 1);
    b.attempt("a-help", 1, { parentId: "a-a1" });
    b.merge("a-help", "h1", "b/a");
    b.merge("a", "m1").merge("b", "m2").check("m2", 2, false);
    b.merge("c", "m3").check("m3", 3, true);
    b.merge("d", "m4");
    for (const id of ["a", "b", "c", "d", "e", "a-help"]) b.finish(`${id}-a1`, "done");
    const state = foldEvents(b.events);
    expect(state.merges.filter((record) => record.status === "merged").map((record) => record.ordinal)).toEqual([undefined, 1, 2, 3, 4]);
    expect(state.integrationGates.checks).toMatchObject([
      { sha: "m2", merges: 2, ts: expect.any(String), passed: false, reason: "merges", fromMerges: 0 },
      { sha: "m3", merges: 3, ts: expect.any(String), passed: true, reason: "merges", fromMerges: 0 },
    ]);
    const groups = groupAgents(state, "landed");
    expect(groups.map((group) => [group.label, group.detail, group.agentIds])).toEqual([
      ["Not merged yet", undefined, ["e-a1"]],
      ["Merged since last check", "merges 4+", ["d-a1"]],
      ["Integration m3", "merge 3 · passed", ["c-a1"]],
      ["Integration m2", "merges 1–2 · failed", ["a-a1", "b-a1", "a-help-a1"]],
    ]);
  });

  it("falls back to the task's merge commit without integration checks", () => {
    const b = new Builder().tasks("a", "b");
    b.attempt("a", 1).attempt("b", 1).merge("a", "abc1234567");
    expect(ids(groupAgents(foldEvents(b.events), "landed"))).toEqual({ "Not merged yet": ["b-a1"], "Merge abc1234": ["a-a1"] });
  });

  it("derives areas from shared id prefixes, else from profiles", () => {
    const b = new Builder().tasks("ui-hud", "ui-menu", "net-sync", "net-lobby", "readme");
    for (const id of ["ui-hud", "ui-menu", "net-sync", "net-lobby", "readme"]) b.attempt(id, 1).finish(`${id}-a1`, "done");
    expect(ids(groupAgents(foldEvents(b.events), "area"))).toEqual({
      Net: ["net-sync-a1", "net-lobby-a1"],
      Other: ["readme-a1"],
      Ui: ["ui-hud-a1", "ui-menu-a1"],
    });

    const c = new Builder().tasks({ id: "hud", profile: "frontend" }, { id: "menu", profile: "frontend" }, { id: "sync", profile: "backend" });
    for (const id of ["hud", "menu", "sync"]) c.attempt(id, 1);
    expect(ids(groupAgents(foldEvents(c.events), "area"))).toEqual({ Frontend: ["hud-a1", "menu-a1"], Backend: ["sync-a1"] });
  });

  it("groups by status with running first and filters to running", () => {
    const b = new Builder().tasks("a", "b", "c", "d");
    b.attempt("a", 1).attempt("b", 1).finish("b-a1", "failed").attempt("c", 1).finish("c-a1", "done").attempt("d", 1).finish("d-a1", "cancelled");
    const state = foldEvents(b.events);
    expect(groupAgents(state, "status").map((group) => group.label)).toEqual(["Running", "Needs attention", "Done", "Cancelled or interrupted"]);
    expect(ids(groupAgents(state, "task", { runningOnly: true }))).toEqual({ "Title a": ["a-a1"] });
    expect(statusBucket("interrupted")).toBe("stopped");
    expect(statusBucket("blocked")).toBe("attention");
  });

  it("groups by role and by model", () => {
    const b = new Builder().planner().tasks("a", { id: "x", parent: { taskId: "a", agentId: "a-a1" } });
    b.attempt("a", 1, { backend: "codex", model: "gpt-5" }).subagent("s1", "a-a1").attempt("x", 1, { parentId: "a-a1" });
    const state = foldEvents(b.events);
    expect(groupAgents(state, "role").map((group) => group.label)).toEqual(["Planners", "Workers", "Spawned agents", "Subagents"]);
    expect(groupAgents(state, "model").find((group) => group.label === "gpt-5")?.agentIds).toEqual(["a-a1"]);
  });

  it("opens grouped by task past 100 agents", () => {
    const b = new Builder().tasks("a");
    for (let n = 1; n <= 100; n++) b.attempt("a", n);
    expect(defaultGroupBy(foldEvents(b.events))).toBe("none");
    b.attempt("a", 101);
    expect(defaultGroupBy(foldEvents(b.events))).toBe("task");
  });
});
