import { describe, expect, it } from "vitest";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { foldEvents } from "../src/state/run-state.js";
import { mergeStates, filterCounts, filterRows, groupRows, parseTaskSort, sortRows, taskRows, taskSortParam, DEFAULT_TASK_SORT } from "../ui/src/lib/tasksTable.js";

const T0 = Date.parse("2026-10-20T00:00:00.000Z");

function build(): { events: RunEvent[]; now: number } {
  const events: RunEvent[] = [];
  let at = T0;
  const push = (event: Record<string, unknown>): void => {
    at += 60_000;
    events.push({ seq: events.length + 1, ts: new Date(at).toISOString(), ...event } as RunEvent);
  };
  push({ type: "run_started", runId: "r1", goal: "g", repo: "/repo", baseSha: "base", integrationBranch: "octoswarm/r1/integration", baseBranch: "main", mergeMode: "mergeInQueue", budget: {} });
  push({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
  const spec = (id: string, dependsOn: string[] = []): TaskSpec => ({ id, title: `Title ${id}`, objective: id, ownedPaths: [], dependsOn, definitionOfDone: [], budget: {}, profile: "worker", revision: 1 }) as TaskSpec;
  const tasks = [spec("ui-hud"), spec("ui-menu"), spec("ui-pause", ["ui-hud", "ui-menu"]), spec("sim-ai"), spec("sim-nav", ["sim-ai"]), spec("sim-perf")];
  push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: tasks.map((task) => task.id), cancelled: [], goalComplete: false, tasks });
  const work = (taskId: string, n: number, costUsd: number): void => {
    push({ type: "task_status", taskId, status: "running", agentId: `${taskId}-a${n}`, attempt: n });
    push({ type: "agent_spawned", agentId: `${taskId}-a${n}`, parentId: "orchestrator", role: "worker", backend: "claude-code", model: "sonnet", title: taskId, taskId });
    push({ type: "usage", agentId: `${taskId}-a${n}`, model: "sonnet", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, costUsd });
  };
  work("ui-hud", 1, 1);
  push({ type: "task_status", taskId: "ui-hud", status: "done" });
  push({ type: "merge_started", taskId: "ui-hud", branch: "b/ui-hud", branchSha: "b", baseSha: "a", files: [] });
  push({ type: "merge_succeeded", taskId: "ui-hud", branch: "b/ui-hud", branchSha: "b", baseSha: "a", sha: "abcdef1234", files: [], commits: 1 });
  push({ type: "integration_gate_started", sha: "abcdef1234", merges: 1, reason: "merges", gates: ["t"] });
  push({ type: "integration_gate_result", sha: "abcdef1234", merges: 1, reason: "merges", passed: false, durationMs: 1, gate: "t", detail: "FAIL" });
  work("ui-menu", 1, 2);
  push({ type: "task_status", taskId: "ui-menu", status: "failed", reason: "gate failed" });
  work("ui-menu", 2, 3);
  work("sim-ai", 1, 0.5);
  push({ type: "task_status", taskId: "sim-ai", status: "blocked", reason: "which engine?" });
  push({ type: "task_status", taskId: "sim-perf", status: "queued" });
  push({ type: "task_status", taskId: "sim-nav", status: "cancelled", reason: "dropped" });
  return { events, now: at + 60_000 };
}

describe("tasks table", () => {
  const { events, now } = build();
  const state = foldEvents(events);
  const rows = taskRows(state, now);
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));

  it("builds a row per task with its worker, attempts, cost, dependencies and state", () => {
    expect(rows.map((row) => row.id)).toEqual(["ui-hud", "ui-menu", "ui-pause", "sim-ai", "sim-nav", "sim-perf"]);
    expect(byId["ui-hud"]).toMatchObject({ status: "done", state: "merged abcdef1", costUsd: 1, area: { label: "Ui" } });
    expect(byId["ui-menu"]).toMatchObject({ status: "running", attempts: 2, agentId: "ui-menu-a2", costUsd: 5, state: "working" });
    expect(byId["ui-pause"]).toMatchObject({ deps: 2, openDeps: ["ui-menu"], state: "waits on 1" });
    expect(byId["sim-ai"]).toMatchObject({ status: "blocked", state: "needs answer", stateTitle: "which engine?" });
    expect(byId["ui-menu"]!.model).toBe("sonnet");
    expect(filterCounts(rows)).toEqual({ running: 1, queued: 1, pending: 2, failed: 0, done: 1, cancelled: 1 });
  });

  it("sorts running and blocked work first by default, and by any column both ways", () => {
    expect(sortRows(rows, DEFAULT_TASK_SORT, now).map((row) => row.id).slice(0, 2)).toEqual(["ui-menu", "sim-ai"]);
    expect(sortRows(rows, DEFAULT_TASK_SORT, now).slice(-2).map((row) => row.id)).toEqual(["ui-hud", "sim-nav"]);
    expect(sortRows(rows, { key: "cost", desc: true }, now).map((row) => row.id).slice(0, 3)).toEqual(["ui-menu", "ui-hud", "sim-ai"]);
    expect(sortRows(rows, { key: "title", desc: false }, now).map((row) => row.id)).toEqual(["sim-ai", "sim-nav", "sim-perf", "ui-hud", "ui-menu", "ui-pause"]);
    expect(sortRows(rows, { key: "merge", desc: true }, now)[0]!.id).toBe("ui-hud");
    expect(sortRows(rows, { key: "deps", desc: true }, now)[0]!.id).toBe("ui-pause");
    expect(parseTaskSort("cost-desc")).toEqual({ key: "cost", desc: true });
    expect(parseTaskSort("bogus")).toBeUndefined();
    expect(taskSortParam(DEFAULT_TASK_SORT)).toBeUndefined();
    expect(taskSortParam({ key: "updated", desc: true })).toBe("updated-desc");
  });

  it("filters by status chips and search words", () => {
    expect(filterRows(rows, new Set(["running", "pending"]), "").map((row) => row.id)).toEqual(["ui-menu", "ui-pause", "sim-ai"]);
    expect(filterRows(rows, new Set(), "ui waits").map((row) => row.id)).toEqual(["ui-pause"]);
    expect(filterRows(rows, new Set(["queued"]), "").map((row) => row.id)).toEqual(["sim-perf"]);
    expect(filterRows(rows, new Set(["done", "cancelled"]), "").map((row) => row.id)).toEqual(["ui-hud", "sim-nav"]);
    expect(filterRows(rows, new Set(), "abcdef1").map((row) => row.id)).toEqual(["ui-hud"]);
  });

  it("groups by status in status order, keeping the sort inside each group", () => {
    const sorted = sortRows(rows, { key: "title", desc: false }, now);
    const groups = groupRows(state, sorted, "status");
    expect(groups.map((group) => [group.label, group.rows.map((row) => row.id)])).toEqual([
      ["Running", ["ui-menu"]],
      ["Blocked", ["sim-ai"]],
      ["Queued", ["sim-perf"]],
      ["Pending", ["ui-pause"]],
      ["Done", ["ui-hud"]],
      ["Cancelled", ["sim-nav"]],
    ]);
    expect(groups.every((group) => group.openByDefault)).toBe(true);
  });

  it("collapses done and cancelled groups in big runs", () => {
    const many = Array.from({ length: 50 }, (_, index) => ({ ...rows[index % rows.length]!, id: `t${index}` }));
    expect(groupRows(state, many, "status").map((group) => [group.label, group.openByDefault])).toEqual([
      ["Running", true],
      ["Blocked", true],
      ["Failed", false],
      ["Queued", true],
      ["Pending", true],
      ["Done", false],
      ["Cancelled", false],
    ].filter(([label]) => label !== "Failed"));
  });

  it("tells each task's merge state: not merged, in the queue, in a check, on main", () => {
    const merge = mergeStates(state);
    expect(merge("ui-hud")).toMatchObject({ kind: "check", label: "check abcdef1", result: "failed" });
    expect(merge("ui-menu")).toMatchObject({ kind: "none" });
    const later = foldEvents([
      ...events,
      { seq: events.length + 1, ts: new Date(now).toISOString(), type: "integration_gate_started", sha: "abcdef1234", merges: 1, reason: "merges", gates: ["t"] } as RunEvent,
      { seq: events.length + 2, ts: new Date(now + 1000).toISOString(), type: "integration_gate_result", sha: "abcdef1234", merges: 1, reason: "merges", passed: true, durationMs: 1 } as RunEvent,
      { seq: events.length + 4, ts: new Date(now + 3000).toISOString(), type: "task_status", taskId: "sim-perf", status: "merging" } as RunEvent,
    ]);
    expect(mergeStates(later)("ui-hud")).toMatchObject({ kind: "main", label: "on main" });
    expect(mergeStates(later)("sim-perf")).toMatchObject({ kind: "queue", label: "in queue" });
  });

  it("groups by task in the current sort order", () => {
    const sorted = sortRows(rows, DEFAULT_TASK_SORT, now);
    expect(groupRows(state, sorted, "task").map((group) => group.label)).toEqual(sorted.map((row) => row.title));
  });

  it("groups by area and by what landed together", () => {
    const area = groupRows(state, rows, "area");
    expect(area.map((group) => [group.label, group.rows.length, group.counts.running])).toEqual([
      ["Ui", 3, 1],
      ["Sim", 3, 0],
    ]);
    expect(area.map((group) => group.openByDefault)).toEqual([true, true]);
    const landed = groupRows(state, rows, "landed");
    expect(landed.map((group) => [group.label, group.rows.map((row) => row.id)])).toEqual([
      ["Not merged yet", ["ui-menu", "ui-pause", "sim-ai", "sim-nav", "sim-perf"]],
      ["Integration abcdef1", ["ui-hud"]],
    ]);
    expect(landed[1]!.detail).toBe("merge 1 · failed");
  });
});
