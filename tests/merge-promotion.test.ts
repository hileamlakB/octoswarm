import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState, foldEvents, integrationStatusLine } from "../src/state/run-state.js";

function event(seq: number, payload: Record<string, unknown>): RunEvent {
  return { seq, ts: `2026-10-19T12:00:${String(seq).padStart(2, "0")}.000Z`, ...payload } as RunEvent;
}

const GREEN = "green111111111111111111111111111111";
const BAD = "bad222222222222222222222222222222";

describe("merge queue state replay", () => {
  it("records merge mode, promotions, the last failure and the status line", () => {
    const state = foldEvents([
      event(1, { type: "run_started", runId: "r1", goal: "g", repo: ".", baseSha: "base", integrationBranch: "int", mergeMode: "mergeInQueue" }),
      event(2, { type: "merge_succeeded", taskId: "a", branch: "run/a", branchSha: "merge-a", baseSha: "base", sha: "merge-a", files: [], commits: 1 }),
      event(3, { type: "integration_gate_result", sha: GREEN, merges: 1, reason: "merges", passed: true, durationMs: 1 }),
      event(4, { type: "promoted", sha: GREEN, merges: 1, landed: true, branch: "main" }),
      event(5, { type: "merge_succeeded", taskId: "b", branch: "run/b", branchSha: "merge-b", baseSha: "base", sha: "merge-b", files: [], commits: 1 }),
      event(6, { type: "integration_gate_result", sha: BAD, merges: 2, reason: "idle", passed: false, gate: "command: pnpm test", durationMs: 2 }),
    ]);

    expect(state.integrationGates.mode).toBe("mergeInQueue");
    expect(state.integrationGates.promotions).toBe(1);
    expect(state.integrationGates.failedInRow).toBe(1);
    expect(state.integrationGates.lastFailure).toEqual({ sha: BAD, gate: "command: pnpm test", at: "2026-10-19T12:00:06.000Z" });
    expect(state.integrationGates).not.toHaveProperty("reverts");
    expect(state.integrationGates).not.toHaveProperty("escalations");

    const line = integrationStatusLine(state);
    expect(line).toBe(`  queue: last green ${GREEN.slice(0, 10)} (1 untested merge since) · promoted to main at ${GREEN.slice(0, 10)} · 1 promotion · last promotion failed on "command: pnpm test" at ${BAD.slice(0, 10)}, reported to the planner`);
  });

  it("clears the last failure on a pass and run_resumed can switch merge mode", () => {
    const state = createRunState();
    applyEvent(state, event(1, { type: "run_started", runId: "r1", goal: "g", repo: ".", baseSha: "base", integrationBranch: "int", mergeMode: "mergeInQueue" }));
    applyEvent(state, event(2, { type: "integration_gate_result", sha: BAD, merges: 1, reason: "merges", passed: false, gate: "command: test", durationMs: 1 }));
    expect(state.integrationGates.failedInRow).toBe(1);
    expect(state.integrationGates.lastFailure?.sha).toBe(BAD);
    applyEvent(state, event(3, { type: "integration_gate_result", sha: GREEN, merges: 2, reason: "merges", passed: true, durationMs: 1 }));
    expect(state.integrationGates.failedInRow).toBe(0);
    expect(state.integrationGates.lastFailure).toBeUndefined();
    applyEvent(state, event(4, { type: "run_resumed", interruptedAgents: [], mergeMode: "gated" }));
    expect(state.integrationGates.mode).toBe("gated");
  });

  it("replays logs written by the revert-and-escalate design without failing", () => {
    const state = foldEvents([
      event(1, { type: "run_started", runId: "r1", goal: "g", repo: ".", baseSha: "base", integrationBranch: "int", mergeMode: "mergeInQueue" }),
      event(2, { type: "integration_gate_result", sha: BAD, merges: 2, reason: "completion", passed: false, gate: "command: t", durationMs: 1 }),
      event(3, { type: "integration_bisect_result", testedSha: BAD, gate: "command: t", culpritSha: "c", culpritTaskId: "t7", revertSha: "r", candidates: 2, tests: 2, detail: "culprit", action: "revert", files: ["a"], strike: 1 }),
      event(4, { type: "promotion_escalated", gate: "command: t", taskId: "t7", reverts: 2, detail: "stop redoing" }),
      event(5, { type: "integration_gate_result", sha: GREEN, merges: 2, reason: "revert", passed: true, durationMs: 1 }),
    ]);
    expect(state.integrationGates.lastGreenSha).toBe(GREEN);
    expect(state.integrationGates.lastFailure).toBeUndefined();
    expect(runEventLines(event(4, { type: "promotion_escalated", gate: "command: t", reverts: 2, detail: "x" }))).toEqual([]);
  });
});
