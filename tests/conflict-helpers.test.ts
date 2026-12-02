import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/config.js";
import type { TaskSpec } from "../src/events/types.js";
import {
  conflictHotspots,
  conflictRetryInstruction,
  heldByConflictLoop,
  hotspotsForPlanner,
  loopPartner,
} from "../src/orchestrator/conflicts.js";
import { applyEvent, createRunState, foldEvents, type RunState } from "../src/state/run-state.js";

const TS = "2026-10-18T10:00:00.000Z";
const MERGE_FIELDS = { branch: "octoswarm/r/t1", branchSha: "abc", baseSha: "def" };

function spec(id: string): TaskSpec {
  return { id, title: id, objective: id, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 };
}

function mergeConflict(state: RunState, seq: number, taskId: string, files: string[]): void {
  applyEvent(state, {
    seq,
    ts: TS,
    type: "merge_started",
    taskId,
    branch: MERGE_FIELDS.branch,
    branchSha: MERGE_FIELDS.branchSha,
    baseSha: MERGE_FIELDS.baseSha,
    files: [],
  });
  applyEvent(state, {
    seq: seq + 1,
    ts: TS,
    type: "merge_conflict",
    taskId,
    ...MERGE_FIELDS,
    conflictFiles: files,
  });
}

function withTasks(taskIds: string[], status: "running" | "done" | "queued" = "running"): RunState {
  const state = createRunState();
  let seq = 0;
  applyEvent(state, {
    seq: ++seq,
    ts: TS,
    type: "plan_revised",
    revision: 1,
    trigger: "t",
    agentId: "planner",
    summary: "",
    added: taskIds,
    cancelled: [],
    goalComplete: false,
    tasks: taskIds.map(spec),
  });
  for (const id of taskIds) {
    applyEvent(state, { seq: ++seq, ts: TS, type: "task_status", taskId: id, status });
  }
  return state;
}

describe("conflictHotspots and hotspotsForPlanner", () => {
  it("counts conflicts per file and distinct tasks, sorted by frequency", () => {
    const state = withTasks(["A", "B", "C"]);
    mergeConflict(state, 10, "A", ["f.ts", "g.ts"]);
    mergeConflict(state, 12, "B", ["f.ts"]);
    mergeConflict(state, 14, "C", ["h.ts"]);
    mergeConflict(state, 16, "A", ["f.ts"]);

    expect(conflictHotspots(state)).toEqual([
      { path: "f.ts", conflicts: 3, tasks: 2 },
      { path: "g.ts", conflicts: 1, tasks: 1 },
      { path: "h.ts", conflicts: 1, tasks: 1 },
    ]);
  });

  it("returns undefined without conflicts and mentions claim when hot", () => {
    expect(hotspotsForPlanner(createRunState())).toBeUndefined();
    const state = withTasks(["A"]);
    mergeConflict(state, 10, "A", ["hot.ts"]);
    mergeConflict(state, 12, "A", ["hot.ts"]);
    const note = hotspotsForPlanner(state);
    expect(note).toContain("hot.ts");
    expect(note).toContain("2 conflicts");
    expect(note).toMatch(/claim/);
  });
});

describe("loopPartner and heldByConflictLoop", () => {
  it("finds a loop partner when both tasks conflicted enough on shared files", () => {
    const state = withTasks(["A", "B"]);
    mergeConflict(state, 10, "A", ["f.ts"]);
    mergeConflict(state, 12, "B", ["f.ts"]);
    expect(loopPartner(state, "A", ["f.ts"], 2)).toEqual({ taskId: "B", files: ["f.ts"], conflicts: 2 });
    expect(loopPartner(state, "A", ["f.ts"], 3)).toBeUndefined();
  });

  it("skips settled partners and tasks already waiting on the caller", () => {
    const state = withTasks(["A", "B"], "running");
    mergeConflict(state, 10, "A", ["f.ts"]);
    mergeConflict(state, 12, "B", ["f.ts"]);
    applyEvent(state, { seq: 20, ts: TS, type: "task_status", taskId: "B", status: "done" });
    expect(loopPartner(state, "A", ["f.ts"], 2)).toBeUndefined();

    const state2 = withTasks(["A", "B"]);
    mergeConflict(state2, 10, "A", ["f.ts"]);
    mergeConflict(state2, 12, "B", ["f.ts"]);
    state2.tasks.B!.conflictRetry = { attempt: 1, count: 1, open: true, files: ["f.ts"], waitsFor: "A" };
    expect(loopPartner(state2, "A", ["f.ts"], 2)).toBeUndefined();
  });

  it("heldByConflictLoop follows an open retry waiting on a running partner", () => {
    const state = withTasks(["A", "B"]);
    state.tasks.A!.conflictRetry = { attempt: 1, count: 1, open: true, files: ["f.ts"], waitsFor: "B" };
    expect(heldByConflictLoop(state, "A")).toBe(true);
    applyEvent(state, { seq: 30, ts: TS, type: "task_status", taskId: "B", status: "done" });
    expect(heldByConflictLoop(state, "A")).toBe(false);
  });
});

describe("conflictRetryInstruction", () => {
  it("mentions rebase, files, regenerate commands, and hot-file claim hints", () => {
    const merge = {
      ...DEFAULT_CONFIG.merge,
      derived: [{ paths: ["docs/out.json"], regenerate: "pnpm codegen" }],
      union: ["CHANGELOG.md"],
    };
    const text = conflictRetryInstruction(["src/a.ts", "docs/out.json"], "octoswarm/r/integration", merge, ["src/a.ts"]);
    expect(text).toContain("git rebase octoswarm/r/integration");
    expect(text).toContain("src/a.ts");
    expect(text).toContain("pnpm codegen");
    expect(text).toMatch(/claim/);
    expect(text).toContain("src/a.ts");
  });
});

describe("run-state replay for conflict retries", () => {
  it("folds conflict retry, loop, attention, and merge conflict events into task and merge state", () => {
    const events = [
      { seq: 1, ts: TS, type: "run_started", runId: "r", goal: "g", repo: "/r", baseSha: "b", integrationBranch: "octoswarm/r/i", budget: {} },
      {
        seq: 2,
        ts: TS,
        type: "plan_revised",
        revision: 1,
        trigger: "t",
        agentId: "planner",
        summary: "",
        added: ["A"],
        cancelled: [],
        goalComplete: false,
        tasks: [spec("A")],
      },
      { seq: 3, ts: TS, type: "task_status", taskId: "A", status: "merging" },
      {
        seq: 4,
        ts: TS,
        type: "conflict_retry_started",
        taskId: "A",
        attempt: 1,
        retry: 1,
        max: 2,
        conflictFiles: ["f.ts"],
        waitsFor: "B",
      },
      { seq: 5, ts: TS, type: "conflict_loop", taskId: "A", waitsFor: "B", files: ["f.ts"], conflicts: 2 },
      {
        seq: 6,
        ts: TS,
        type: "conflict_retry_result",
        taskId: "A",
        retry: 1,
        outcome: "merged",
      },
      {
        seq: 7,
        ts: TS,
        type: "merge_needs_attention",
        taskId: "A",
        origin: "A",
        history: [{ taskId: "A", files: ["f.ts"] }],
      },
      {
        seq: 8,
        ts: TS,
        type: "merge_started",
        taskId: "A",
        branch: "octoswarm/r/A",
        branchSha: "sha1",
        baseSha: "sha0",
        files: [],
      },
      {
        seq: 9,
        ts: TS,
        type: "merge_conflict",
        taskId: "A",
        branch: "octoswarm/r/A",
        branchSha: "sha1",
        baseSha: "sha0",
        conflictFiles: ["f.ts", "g.ts"],
      },
    ] as const;

    const state = foldEvents(events as never);
    expect(state.tasks.A?.conflictRetry).toMatchObject({ count: 1, open: false, outcome: "merged", waitsFor: "B", files: ["f.ts"] });
    expect(state.tasks.A?.needsAttention).toEqual({ seq: 7, origin: "A", history: [{ taskId: "A", files: ["f.ts"] }] });
    const conflict = state.merges.find((record) => record.status === "conflict");
    expect(conflict?.conflictFiles).toEqual(["f.ts", "g.ts"]);
    expect(conflict?.taskId).toBe("A");
  });
});
