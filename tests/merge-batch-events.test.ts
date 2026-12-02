import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { applyEvent, createRunState, foldEvents } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const TS = "2026-10-19T12:00:00.000Z";
const MERGE = { branch: "osw/t1", branchSha: "abc", baseSha: "def" };

function ev(seq: number, fields: Record<string, unknown>): RunEvent {
  return { seq, ts: TS, ...fields } as RunEvent;
}

describe("merge batch events", () => {
  it("started + result (landed) produce a MergeBatchRecord with landed and sha", () => {
    const state = createRunState();
    applyEvent(state, ev(1, { type: "merge_batch_started", batch: "b1", members: ["t1", "t2", "t3"], baseSha: "base1", files: ["a.ts", "b.ts"] }));
    applyEvent(
      state,
      ev(2, { type: "merge_batch_result", batch: "b1", outcome: "landed", landed: ["t1", "t2", "t3"], culprits: [], sha: "landed-sha" }),
    );
    expect(state.mergeBatches).toHaveLength(1);
    expect(state.mergeBatches[0]).toMatchObject({
      batch: "b1",
      status: "landed",
      members: ["t1", "t2", "t3"],
      landed: ["t1", "t2", "t3"],
      culprits: [],
      sha: "landed-sha",
      finishedSeq: 2,
    });
  });

  it("bisected records culprits and failedGate", () => {
    const state = createRunState();
    applyEvent(state, ev(1, { type: "merge_batch_started", batch: "b2", members: ["t1", "t2"], baseSha: "base", files: [] }));
    applyEvent(
      state,
      ev(2, {
        type: "merge_batch_result",
        batch: "b2",
        outcome: "bisected",
        landed: ["t1"],
        culprits: ["t2"],
        failedGate: "tests",
        detail: "exit 1",
      }),
    );
    expect(state.mergeBatches[0]).toMatchObject({ status: "bisected", landed: ["t1"], culprits: ["t2"], failedGate: "tests", detail: "exit 1" });
  });

  it("merge_started / merge_succeeded with batch set MergeRecords and task.mergeSha", () => {
    const state = createRunState();
    applyEvent(state, ev(1, { type: "task_created", task: { id: "t1", title: "t", objective: "o", ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 } }));
    applyEvent(state, ev(2, { type: "merge_started", taskId: "t1", files: ["x.ts"], batch: "b1", ...MERGE }));
    applyEvent(state, ev(3, { type: "merge_succeeded", taskId: "t1", files: ["x.ts"], commits: 1, sha: "merge-sha", batch: "b1", ...MERGE }));
    expect(state.merges[0]?.batch).toBe("b1");
    expect(state.merges[0]?.status).toBe("merged");
    expect(state.tasks.t1?.mergeSha).toBe("merge-sha");
  });

  it("replay of a log without batch events leaves mergeBatches empty", () => {
    const events: RunEvent[] = [
      ev(1, { type: "run_started", runId: "r", goal: "g", repo: ".", baseSha: "b", integrationBranch: "main", budget: {} }),
      ev(2, { type: "merge_started", taskId: "t1", files: [], ...MERGE }),
      ev(3, { type: "merge_succeeded", taskId: "t1", files: [], commits: 1, sha: "s", ...MERGE }),
    ];
    const state = foldEvents(events);
    expect(state.mergeBatches).toEqual([]);
    expect(state.merges).toHaveLength(1);
  });

  it("result without a started event still creates a batch record", () => {
    const state = createRunState();
    applyEvent(state, ev(1, { type: "merge_batch_result", batch: "orphan", outcome: "requeued", landed: [], culprits: [], detail: "tip moved" }));
    expect(state.mergeBatches).toHaveLength(1);
    expect(state.mergeBatches[0]).toMatchObject({ batch: "orphan", status: "requeued", members: [], detail: "tip moved", finishedSeq: 1 });
  });

  it("records dropped task ids from merge_batch_started", () => {
    const state = createRunState();
    applyEvent(
      state,
      ev(1, {
        type: "merge_batch_started",
        batch: "b3",
        members: ["t1"],
        baseSha: "base",
        files: ["a.ts"],
        dropped: [{ taskId: "t2", files: ["a.ts"] }],
      }),
    );
    expect(state.mergeBatches[0]?.dropped).toEqual(["t2"]);
  });

  it("survives event log round-trip", () => {
    const path = join(tempDir("octo-batch-"), "events.jsonl");
    const log = new EventLog(path);
    log.append({ type: "merge_batch_started", batch: "rt1", members: ["a", "b"], baseSha: "base", files: ["f.ts"] });
    log.append({ type: "merge_batch_result", batch: "rt1", outcome: "landed", landed: ["a", "b"], culprits: [], sha: "ff" });
    log.append({ type: "merge_started", taskId: "a", files: ["f.ts"], batch: "rt1", ...MERGE });
    log.append({ type: "merge_succeeded", taskId: "a", files: ["f.ts"], commits: 1, sha: "ff", batch: "rt1", ...MERGE });

    const replayed = foldEvents(readEvents(path));
    expect(replayed.mergeBatches).toHaveLength(1);
    expect(replayed.mergeBatches[0]?.status).toBe("landed");
    expect(replayed.merges.find((m) => m.taskId === "a")?.batch).toBe("rt1");
  });

  it("old state without mergeBatches defaults on batch events", () => {
    const state = createRunState();
    delete (state as { mergeBatches?: unknown }).mergeBatches;
    applyEvent(state, ev(1, { type: "merge_batch_started", batch: "b", members: ["t1"], baseSha: "x", files: [] }));
    expect(state.mergeBatches).toHaveLength(1);
  });
});
