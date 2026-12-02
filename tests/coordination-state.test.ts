import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Coordinator } from "../src/coordination/coordinator.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { activeLeases, foldEvents, messageThreads } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

function runStarted(): RunEvent {
  return {
    type: "run_started",
    seq: 1,
    ts: "2026-10-18T00:00:00.000Z",
    runId: "r1",
    goal: "g",
    repo: "/repo",
    baseSha: "abc",
    integrationBranch: "int",
    concurrency: 1,
    budget: {},
  };
}

describe("coordination replay", () => {
  it("folds old logs without coordination events", () => {
    const state = foldEvents([runStarted(), { type: "checkpoint", seq: 2, ts: "2026-10-18T00:00:01.000Z", integrationSha: "x", label: "l" }]);
    expect(state.runId).toBe("r1");
    expect(state.coordination.messages).toEqual([]);
    expect(activeLeases(state.coordination)).toEqual([]);
  });

  it("replays mailbox state, lease history, denials and commit rejections", () => {
    const path = join(tempDir("coord-state-"), "events.jsonl");
    const log = new EventLog(path);
    log.append({ ...runStarted(), seq: undefined, ts: undefined } as never);
    const coordinator = new Coordinator({ log });
    coordinator.registerAgent("a");
    coordinator.registerAgent("b");
    coordinator.send("a", "b", "Schema", "v1");
    coordinator.send("b", "a", "re: schema", "ack");
    coordinator.send("a", "all", "Heads up", "x");
    coordinator.inbox("b");
    const kept = coordinator.claim("a", "src/**", 60, true);
    coordinator.renew("a", kept.leaseId);
    expect(() => coordinator.claim("b", "src/x.ts", 60, true)).toThrow();
    const dropped = coordinator.claim("b", "docs/**", 60, false);
    coordinator.release("b", dropped.leaseId);
    coordinator.checkCommit("b", ["src/x.ts"]);
    coordinator.close({ releaseLeases: false });

    const state = foldEvents(readEvents(path));
    const coord = state.coordination;
    expect(coord.messages.map((m) => [m.from, m.delivery, m.recipients])).toEqual([
      ["a", "direct", ["b"]],
      ["b", "direct", ["a"]],
      ["a", "broadcast", ["b", "orchestrator"]],
    ]);
    expect(coord.unread).toEqual({ b: [], a: [coord.messages[1]!.id], orchestrator: [coord.messages[2]!.id] });
    expect(Object.keys(coord.messages[2]!.readBy)).toEqual(["b"]);
    const threads = messageThreads(coord);
    expect(threads).toHaveLength(2);
    expect(threads[0]!.messages).toHaveLength(2);

    expect(activeLeases(coord).map((lease) => lease.id)).toEqual([kept.leaseId]);
    expect(coord.leases[kept.leaseId]!.renewals).toHaveLength(1);
    expect(coord.leases[dropped.leaseId]).toMatchObject({ status: "released", releaseReason: "released", exclusive: false });
    expect(coord.denials).toEqual([
      expect.objectContaining({ agentId: "b", operation: "claim", target: "src/x.ts", conflicts: [expect.objectContaining({ leaseId: kept.leaseId, agentId: "a" })] }),
    ]);
    expect(coord.commitRejections).toEqual([
      expect.objectContaining({ agentId: "b", paths: ["src/x.ts"], conflicts: [expect.objectContaining({ path: "src/x.ts", agentId: "a" })] }),
    ]);

    // The live coordinator and a replay agree.
    expect(JSON.parse(JSON.stringify(coordinator.state))).toMatchObject({ ...JSON.parse(JSON.stringify(coord)), rev: coordinator.state.rev });
  });

  it("folds every coordination event variant from a hand-written log", () => {
    const ts = (s: number) => `2026-10-18T00:00:${String(s).padStart(2, "0")}.000Z`;
    const events: RunEvent[] = [
      runStarted(),
      { type: "lease_claimed", seq: 2, ts: ts(2), leaseId: "l1", agentId: "a", sessionId: "s", target: "task-a", kind: "task", exclusive: true, ttlSeconds: 5, expiresAt: ts(7) },
      { type: "lease_renewed", seq: 3, ts: ts(4), leaseId: "l1", agentId: "a", target: "task-a", expiresAt: ts(9), by: "heartbeat" },
      { type: "lease_expired", seq: 4, ts: ts(9), leaseId: "l1", agentId: "a", target: "task-a", expiredAt: ts(9) },
      { type: "lease_renewed", seq: 5, ts: ts(10), leaseId: "l1", agentId: "a", target: "task-a", expiresAt: ts(15), by: "agent" },
      { type: "message_sent", seq: 6, ts: ts(11), messageId: "m1", from: "a", to: "orchestrator", delivery: "orchestrator", recipients: ["orchestrator"], subject: "s", body: "b", threadKey: "a,orchestrator|s" },
      { type: "message_read", seq: 7, ts: ts(12), messageId: "m1", agentId: "orchestrator", from: "a", threadKey: "a,orchestrator|s" },
    ];
    const coord = foldEvents(events).coordination;
    expect(coord.leases.l1).toMatchObject({ status: "expired", expiresAt: ts(9), endedSeq: 4 });
    expect(coord.leases.l1!.renewals).toHaveLength(1);
    expect(coord.unread.orchestrator).toEqual([]);
    expect(coord.messages[0]!.readBy.orchestrator).toEqual({ seq: 7, ts: ts(12) });
  });
});
