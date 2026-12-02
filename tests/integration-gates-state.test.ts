import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import {
  applyEvent,
  createRunState,
  foldEvents,
  integrationStatusLine,
  mergesSinceGreen,
} from "../src/state/run-state.js";

function event(seq: number, payload: Record<string, unknown>): RunEvent {
  return { seq, ts: `2026-10-19T12:00:${String(seq).padStart(2, "0")}.000Z`, ...payload } as RunEvent;
}

function mergeSucceeded(seq: number, taskId: string, sha: string, into?: string): RunEvent {
  return event(seq, {
    type: "merge_succeeded",
    taskId,
    branch: `run/${taskId}`,
    branchSha: sha,
    baseSha: "base0000000000000000000000000000000000",
    sha,
    files: [],
    commits: 1,
    ...(into ? { into } : {}),
  });
}

describe("integration gates replay", () => {
  it("defaults when no integration events are replayed", () => {
    const state = foldEvents([mergeSucceeded(1, "a", "aaa1111111111111111111111111111111")]);
    expect(state.integrationGates).toEqual({ mode: "gated", merges: 1, lastGreenMerges: 0, running: false, promotions: 0, checks: [], failedInRow: 0 });
    expect(state.integrationGates.lastCheck).toBeUndefined();
    expect(mergesSinceGreen(state)).toBe(1);
    expect(integrationStatusLine(state)).toBeUndefined();
  });

  it("counts only integration-branch merges", () => {
    const state = createRunState();
    applyEvent(state, mergeSucceeded(1, "a", "sha-a"));
    applyEvent(state, mergeSucceeded(2, "b", "sha-b", "caller-branch"));
    expect(state.integrationGates.merges).toBe(1);
  });

  it("marks running on start and clears on result", () => {
    const state = createRunState();
    applyEvent(
      state,
      event(1, {
        type: "integration_gate_started",
        sha: "head1111111111111111111111111111111",
        merges: 2,
        reason: "merges",
        gates: ["command: pnpm test:full"],
      }),
    );
    expect(state.integrationGates.running).toBe(true);
    expect(state.integrationGates.lastCheck).toMatchObject({
      sha: "head1111111111111111111111111111111",
      merges: 2,
      reason: "merges",
      startedAt: "2026-10-19T12:00:01.000Z",
    });
    applyEvent(
      state,
      event(2, {
        type: "integration_gate_result",
        sha: "head1111111111111111111111111111111",
        merges: 2,
        reason: "merges",
        passed: true,
        durationMs: 1000,
        tree: "tree1",
      }),
    );
    expect(state.integrationGates.running).toBe(false);
    expect(state.integrationGates.lastCheck?.passed).toBe(true);
    expect(state.integrationGates.lastCheck?.finishedAt).toBe("2026-10-19T12:00:02.000Z");
  });

  it("sets last green on pass and resets merges since green after later merges", () => {
    const state = createRunState();
    applyEvent(state, mergeSucceeded(1, "a", "merge-a"));
    applyEvent(state, mergeSucceeded(2, "b", "merge-b"));
    applyEvent(
      state,
      event(3, {
        type: "integration_gate_started",
        sha: "green111111111111111111111111111111",
        merges: 2,
        reason: "merges",
        gates: ["command: test"],
      }),
    );
    applyEvent(
      state,
      event(4, {
        type: "integration_gate_result",
        sha: "green111111111111111111111111111111",
        merges: 2,
        reason: "merges",
        passed: true,
        durationMs: 500,
      }),
    );
    expect(state.integrationGates.lastGreenSha).toBe("green111111111111111111111111111111");
    expect(state.integrationGates.lastGreenMerges).toBe(2);
    expect(mergesSinceGreen(state)).toBe(0);
    applyEvent(state, mergeSucceeded(5, "c", "merge-c"));
    expect(state.integrationGates.merges).toBe(3);
    expect(mergesSinceGreen(state)).toBe(1);
  });

  it("keeps previous last green when a check fails", () => {
    const state = createRunState();
    applyEvent(
      state,
      event(1, {
        type: "integration_gate_result",
        sha: "green111111111111111111111111111111",
        merges: 1,
        reason: "merges",
        passed: true,
        durationMs: 1,
      }),
    );
    applyEvent(
      state,
      event(2, {
        type: "integration_gate_result",
        sha: "bad222222222222222222222222222222",
        merges: 2,
        reason: "merges",
        passed: false,
        gate: "command: pnpm test:full",
        detail: "exit 1",
        durationMs: 2,
      }),
    );
    expect(state.integrationGates.lastGreenSha).toBe("green111111111111111111111111111111");
    expect(state.integrationGates.lastCheck?.passed).toBe(false);
    expect(state.integrationGates.lastCheck?.gate).toBe("command: pnpm test:full");
  });

  it("records bisect results", () => {
    const state = createRunState();
    applyEvent(
      state,
      event(1, {
        type: "integration_bisect_result",
        testedSha: "bad222222222222222222222222222222",
        gate: "command: pnpm test:full",
        culpritSha: "cul333333333333333333333333333333",
        culpritTaskId: "t7",
        candidates: 4,
        tests: 3,
        detail: "first bad merge: oops",
        action: "fix",
      }),
    );
    expect(state.integrationGates.lastBisect).toEqual({
      gate: "command: pnpm test:full",
      culpritSha: "cul333333333333333333333333333333",
      culpritTaskId: "t7",
      candidates: 4,
      tests: 3,
      action: "fix",
      at: "2026-10-19T12:00:01.000Z",
    });
  });

  it("formats status when checks ran", () => {
    const state = createRunState();
    applyEvent(state, mergeSucceeded(1, "a", "m1"));
    applyEvent(
      state,
      event(2, {
        type: "integration_gate_started",
        sha: "checking22222222222222222222222222222222",
        merges: 1,
        reason: "minutes",
        gates: ["command: test"],
      }),
    );
    expect(integrationStatusLine(state)).toBe("  integration: no green check yet (1 merge) · checking checking22");

    applyEvent(
      state,
      event(3, {
        type: "integration_gate_result",
        sha: "checking22222222222222222222222222222222",
        merges: 1,
        reason: "minutes",
        passed: false,
        gate: "command: pnpm test:full",
        durationMs: 1,
      }),
    );
    applyEvent(
      state,
      event(4, {
        type: "integration_bisect_result",
        testedSha: "checking222222222222222222222222222",
        gate: "command: pnpm test:full",
        culpritSha: "1234567890abcdef1234567890abcdef12345678",
        culpritTaskId: "t7",
        candidates: 2,
        tests: 2,
        detail: "first bad",
        action: "fix",
      }),
    );
    expect(integrationStatusLine(state)).toContain('last check failed on "command: pnpm test:full"');
    expect(integrationStatusLine(state)).toContain("culprit t7 (1234567890)");
    expect(integrationStatusLine(state)).toContain("fix task");
  });
});
