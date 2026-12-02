import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Coordinator, CoordinationError, threadKey } from "../src/coordination/coordinator.js";
import { globMatches, globsOverlap, normalizePathGlob, resolveTarget } from "../src/coordination/targets.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { tempDir } from "./helpers.js";

const open: Coordinator[] = [];

function setup(options: { now?: () => number; events?: RunEvent[]; path?: string; predecessors?: (id: string) => string[] } = {}) {
  const path = options.path ?? join(tempDir("coord-"), "events.jsonl");
  const log = new EventLog(path, options.events ?? []);
  const coordinator = new Coordinator({ log, events: options.events, isTask: (id) => id === "task-a" || id === "task-b", now: options.now, predecessors: options.predecessors });
  open.push(coordinator);
  return { coordinator, path, events: () => readEvents(path) };
}

afterEach(() => {
  for (const coordinator of open.splice(0)) coordinator.close({ releaseLeases: false });
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("targets", () => {
  it("normalizes globs and rejects traversal and unsupported syntax", () => {
    expect(normalizePathGlob("./src//coordination/")).toBe("src/coordination");
    expect(normalizePathGlob("src/**/**/x.ts")).toBe("src/**/x.ts");
    for (const bad of ["../x", "src/../../x", "/etc/passwd", "C:/x", "~/x", "src/{a,b}", "src/[ab]", "!src", "src\\x", "a**/b", ".git/hooks", ""]) {
      expect(() => normalizePathGlob(bad), bad).toThrow();
    }
  });

  it("resolves known task ids as tasks and everything else as paths", () => {
    const isTask = (id: string) => id === "task-a";
    expect(resolveTarget("task-a", isTask)).toEqual({ kind: "task", target: "task-a" });
    expect(resolveTarget("task:task-a", isTask)).toEqual({ kind: "task", target: "task-a" });
    expect(() => resolveTarget("task:nope", isTask)).toThrow(/unknown task/);
    expect(resolveTarget("src/a.ts", isTask)).toEqual({ kind: "path", target: "src/a.ts" });
  });

  it("decides overlap symbolically, including files that do not exist", () => {
    expect(globsOverlap("src/**", "src/new/never-created.ts")).toBe(true);
    expect(globsOverlap("src/*.ts", "src/a.ts")).toBe(true);
    expect(globsOverlap("src/*.ts", "src/a.js")).toBe(false);
    expect(globsOverlap("src/coordination", "src/coordination/x.ts")).toBe(true);
    expect(globsOverlap("**/*.test.ts", "tests/a.test.ts")).toBe(true);
    expect(globsOverlap("src/a*", "src/*b")).toBe(true);
    expect(globsOverlap("src/a?.ts", "src/ab.ts")).toBe(true);
    expect(globsOverlap("src/a?.ts", "src/abc.ts")).toBe(false);
    expect(globsOverlap("src/ui/**", "src/coordination/**")).toBe(false);
    expect(globsOverlap("docs/*.md", "src/**")).toBe(false);
    expect(globMatches("src/**", "src/x/y.ts")).toBe(true);
    expect(globMatches("src/*.ts", "src/x/y.ts")).toBe(false);
    expect(globMatches("src/x", "src/x/y.ts")).toBe(true);
    expect(globMatches("**/y.ts", "./src/x/y.ts")).toBe(true);
  });
});

describe("claims", () => {
  it("lets exactly one of many competing exclusive claimants win, for tasks and overlapping paths", async () => {
    const { coordinator, events } = setup();
    const agents = Array.from({ length: 8 }, (_, i) => `agent-${i}`);
    for (const id of agents) coordinator.registerAgent(id);
    const attempt = (id: string, target: string) =>
      Promise.resolve().then(() => coordinator.claim(id, target, 60, true)).then(
        () => id,
        () => undefined,
      );
    const taskWinners = (await Promise.all(agents.map((id) => attempt(id, "task-a")))).filter(Boolean);
    expect(taskWinners).toHaveLength(1);
    const targets = ["src/**", "src/a.ts", "src/*.ts", "src/a.ts", "**/a.ts", "src", "src/a*", "src/?.ts"];
    const pathWinners = (await Promise.all(agents.map((id, i) => attempt(id, targets[i]!)))).filter(Boolean);
    expect(pathWinners).toHaveLength(1);
    const denied = events().filter((e) => e.type === "lease_denied");
    expect(denied).toHaveLength(14);
    expect(denied[0]).toMatchObject({ operation: "claim", conflicts: [expect.objectContaining({ exclusive: true })] });
  });

  it("allows shared/shared and disjoint claims; exclusive conflicts with shared", () => {
    const { coordinator } = setup();
    coordinator.registerAgent("a");
    coordinator.registerAgent("b");
    coordinator.claim("a", "src/**", 60, false);
    expect(coordinator.claim("b", "src/x.ts", 60, false).exclusive).toBe(false);
    expect(() => coordinator.claim("b", "src/y.ts", 60, true)).toThrow(/claim denied/);
    expect(coordinator.claim("b", "docs/**", 60, true).target).toBe("docs/**");
    expect(() => coordinator.claim("a", "src/x.ts", 60, true)).toThrow(/shared claim .* by b/);
    expect(coordinator.claim("a", "src/z.ts", 60, true).agentId).toBe("a");
    expect(coordinator.whoHas("src/x.ts").map((lease) => lease.agentId).sort()).toEqual(["a", "b"]);
    expect(coordinator.whoHas("src/*.ts").map((lease) => lease.agentId).sort()).toEqual(["a", "a", "b"]);
    expect(coordinator.claim("a", "task-b", 60, true).kind).toBe("task");
    expect(coordinator.whoHas("task-b")).toHaveLength(1);
  });

  it("validates ttl and target and requires registration", () => {
    const { coordinator } = setup();
    expect(() => coordinator.claim("ghost", "src", 60, true)).toThrow(/not registered/);
    coordinator.registerAgent("a");
    expect(() => coordinator.claim("a", "src", 0, true)).toThrow(/ttlSeconds/);
    expect(() => coordinator.claim("a", "src", 1.5, true)).toThrow(/ttlSeconds/);
    expect(() => coordinator.claim("a", "../x", 10, true)).toThrow(/invalid target/);
  });

  it("expires leases on schedule without further calls, and they cannot be resurrected", async () => {
    const { coordinator, events } = setup();
    coordinator.registerAgent("a");
    coordinator.registerAgent("b");
    const lease = coordinator.claim("a", "src/**", 1, true);
    await sleep(1300);
    expect(events().at(-1)).toMatchObject({ type: "lease_expired", leaseId: lease.leaseId, agentId: "a", target: "src/**" });
    expect(coordinator.state.leases[lease.leaseId]!.status).toBe("expired");
    expect(() => coordinator.renew("a", lease.leaseId)).toThrow(/expired/);
    expect(() => coordinator.release("a", lease.leaseId)).toThrow(/expired/);
    expect(coordinator.claim("b", "src/a.ts", 60, true).agentId).toBe("b");
  });

  it("renews with the original TTL, owner-only, and never after release", () => {
    let now = Date.parse("2026-10-18T00:00:00Z");
    const { coordinator, events } = setup({ now: () => now });
    coordinator.registerAgent("a");
    coordinator.registerAgent("b");
    const lease = coordinator.claim("a", "task-a", 120, true);
    expect(lease.expiresAt).toBe("2026-10-18T00:02:00.000Z");
    now += 90_000;
    expect(coordinator.renew("a", lease.leaseId).expiresAt).toBe("2026-10-18T00:03:30.000Z");
    expect(() => coordinator.renew("b", lease.leaseId)).toThrow(/owned by a/);
    expect(() => coordinator.release("b", lease.leaseId)).toThrow(CoordinationError);
    expect(coordinator.release("a", lease.leaseId).released).toBe(true);
    expect(() => coordinator.renew("a", lease.leaseId)).toThrow(/released/);
    expect(() => coordinator.release("a", lease.leaseId)).toThrow(/released/);
    expect(() => coordinator.renew("a", "lease-nope")).toThrow(/unknown claim/);
    const denials = events().filter((e) => e.type === "lease_denied");
    expect(denials.map((e) => e.type === "lease_denied" && e.operation)).toEqual(["renew", "release", "renew", "release"]);
  });

  it("heartbeat renews only half-spent leases of live agents; exit releases them", () => {
    let now = Date.parse("2026-10-18T00:00:00Z");
    const { coordinator, events } = setup({ now: () => now });
    coordinator.registerAgent("a");
    const lease = coordinator.claim("a", "src/**", 100, true);
    expect(coordinator.heartbeat("a")).toEqual([]);
    now += 60_000;
    expect(coordinator.heartbeat("a")).toEqual([lease.leaseId]);
    expect(events().at(-1)).toMatchObject({ type: "lease_renewed", by: "heartbeat", expiresAt: "2026-10-18T00:02:40.000Z" });
    coordinator.unregisterAgent("a");
    expect(events().at(-1)).toMatchObject({ type: "lease_released", reason: "agent_exited", leaseId: lease.leaseId });
    expect(coordinator.heartbeat("a")).toEqual([]);
  });
});

describe("messages", () => {
  it("delivers direct, orchestrator and broadcast mail with independent read state", () => {
    const { coordinator, events } = setup();
    for (const id of ["a", "b", "c"]) coordinator.registerAgent(id);
    const direct = coordinator.send("a", "b", "API shape", "renamed foo to bar");
    const toOrch = coordinator.send("b", "orchestrator", "Need help", "blocked on x");
    const all = coordinator.send("c", "all", "Heads up", "touching package.json");
    expect(direct.recipients).toEqual(["b"]);
    expect(toOrch.recipients).toEqual(["orchestrator"]);
    expect(all.recipients.sort()).toEqual(["a", "b", "orchestrator"]);
    expect(() => coordinator.send("a", "nobody", "x", "y")).toThrow(/unknown recipient/);
    expect(() => coordinator.send("a", "a", "x", "y")).toThrow(/yourself/);
    // Refused sends are recorded so the dashboard can show them; nothing is delivered.
    const rejected = events().filter((e) => e.type === "message_rejected");
    expect(rejected).toMatchObject([
      { from: "a", to: "nobody", subject: "x", reason: expect.stringMatching(/unknown recipient/) },
      { from: "a", to: "a", subject: "x", reason: expect.stringMatching(/yourself/) },
    ]);
    expect(events().filter((e) => e.type === "message_sent")).toHaveLength(3);

    expect(coordinator.inbox("b").map((m) => m.subject)).toEqual(["API shape", "Heads up"]);
    expect(coordinator.inbox("b")).toEqual([]);
    expect(coordinator.inbox("a").map((m) => m.subject)).toEqual(["Heads up"]);
    expect(coordinator.state.unread.orchestrator).toHaveLength(2);
    expect(coordinator.inbox("c")).toEqual([]);

    const reads = events().filter((e) => e.type === "message_read");
    expect(reads.map((e) => e.type === "message_read" && `${e.agentId}:${e.messageId}`)).toEqual([
      `b:${direct.messageId}`,
      `b:${all.messageId}`,
      `a:${all.messageId}`,
    ]);
    const message = coordinator.state.messages.find((m) => m.id === all.messageId)!;
    expect(Object.keys(message.readBy).sort()).toEqual(["a", "b"]);
  });

  it("uses one thread key for reciprocal messages", () => {
    expect(threadKey("a", "b", "API shape")).toBe(threadKey("b", "a", "Re: api  shape"));
    expect(threadKey("a", "b", "x")).not.toBe(threadKey("a", "c", "x"));
  });
});

describe("commit check and resume", () => {
  it("rejects staged paths exclusively leased by another agent", () => {
    const { coordinator, events } = setup();
    coordinator.registerAgent("a");
    coordinator.registerAgent("b");
    coordinator.claim("a", "src/coordination/**", 60, true);
    coordinator.claim("a", "docs/**", 60, false);
    expect(coordinator.checkCommit("a", ["src/coordination/x.ts"]).ok).toBe(true);
    expect(coordinator.checkCommit("b", ["docs/a.md", "README.md"]).ok).toBe(true);
    const result = coordinator.checkCommit("b", ["src/coordination/new.ts", "README.md"], "task-b");
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/src\/coordination\/new.ts\s+is exclusively leased by a/);
    expect(events().at(-1)).toMatchObject({
      type: "commit_rejected",
      agentId: "b",
      taskId: "task-b",
      paths: ["src/coordination/new.ts", "README.md"],
      conflicts: [expect.objectContaining({ path: "src/coordination/new.ts", agentId: "a", target: "src/coordination/**" })],
    });
  });

  it("parks leases across resume, keeps unread mail, and releases parked leases on request", () => {
    const first = setup();
    first.coordinator.registerAgent("a");
    first.coordinator.registerAgent("b");
    const lease = first.coordinator.claim("a", "src/**", 600, true);
    first.coordinator.send("a", "b", "hello", "unread across resume");
    first.coordinator.send("a", "b", "second", "read before resume");
    first.coordinator.inbox("b");
    first.coordinator.send("a", "b", "third", "still unread");
    first.coordinator.close({ releaseLeases: false });

    const prior = readEvents(first.path);
    const second = setup({ path: first.path, events: prior });
    expect(second.events()).toHaveLength(prior.length);
    second.coordinator.registerAgent("b");
    expect(() => second.coordinator.claim("b", "src/x.ts", 60, true)).toThrow(/denied/);
    expect(second.coordinator.checkCommit("b", ["src/x.ts"]).ok).toBe(false);
    expect(second.coordinator.releaseParked(["a"])).toEqual([lease.leaseId]);
    expect(second.events().at(-1)).toMatchObject({ type: "lease_released", leaseId: lease.leaseId, reason: "session_interrupted" });
    second.coordinator.registerAgent("a");
    expect(() => second.coordinator.renew("a", lease.leaseId)).toThrow(/released/);
    expect(second.coordinator.claim("b", "src/x.ts", 60, true).agentId).toBe("b");
    expect(second.coordinator.inbox("b").map((m) => m.subject)).toEqual(["third"]);
    // Direct mail to an agent known only from replay is still accepted.
    second.coordinator.unregisterAgent("a");
    expect(second.coordinator.send("b", "a", "re: hello", "ok").recipients).toEqual(["a"]);
  });

  it("expires parked leases at their original TTL", async () => {
    const first = setup();
    first.coordinator.registerAgent("a");
    const lease = first.coordinator.claim("a", "src/**", 1, true);
    first.coordinator.close({ releaseLeases: false });
    const second = setup({ path: first.path, events: readEvents(first.path) });
    await sleep(1200);
    expect(second.events().at(-1)).toMatchObject({ type: "lease_expired", leaseId: lease.leaseId });
  });

  it("hands parked leases and unread mail to the next attempt of the task", () => {
    const first = setup();
    first.coordinator.registerAgent("t-a1");
    first.coordinator.registerAgent("other");
    const lease = first.coordinator.claim("t-a1", "src/**", 600, true);
    first.coordinator.send("other", "t-a1", "heads up", "I am editing the README");
    first.coordinator.close({ releaseLeases: false });

    const second = setup({ path: first.path, events: readEvents(first.path), predecessors: (id) => (id === "t-a2" ? ["t-a1"] : []) });
    const registration = second.coordinator.registerAgent("t-a2");
    expect(registration.inherited).toHaveLength(1);
    const [previous, next] = registration.inherited[0]!;
    expect(previous).toBe(lease.leaseId);
    expect(next).toMatchObject({ agentId: "t-a2", target: "src/**", exclusive: true, ttlSeconds: 600 });
    expect(second.events().find((e) => e.type === "lease_released")).toMatchObject({ leaseId: lease.leaseId, reason: "handed_over" });
    expect(second.coordinator.renew("t-a2", next.leaseId).agentId).toBe("t-a2");

    const unread = second.coordinator.unreadMessages("t-a2");
    expect(unread.map((m) => m.subject).sort()).toEqual(["Claims carried over from your earlier attempt", "heads up"]);
    expect(unread.find((m) => m.subject.startsWith("Claims"))?.body).toContain(next.leaseId);
    expect(second.coordinator.unreadMessages("t-a2")).toHaveLength(2);
    expect(second.coordinator.inbox("t-a2")).toHaveLength(2);
    expect(second.coordinator.inbox("t-a2")).toHaveLength(0);
    // The earlier attempt's mail is marked read in its own mailbox, with the attempt that read it.
    const reads = second.events().filter((e) => e.type === "message_read");
    expect(reads.find((e) => e.agentId === "t-a1")).toMatchObject({ agentId: "t-a1", reader: "t-a2" });
    expect(reads.find((e) => e.agentId === "t-a2")).not.toHaveProperty("reader");
    expect(second.coordinator.state.unread["t-a1"] ?? []).toHaveLength(0);
  });

  it("parks the leases of agents that exit while the run is stopping", () => {
    const { coordinator, events } = setup();
    coordinator.registerAgent("a");
    const lease = coordinator.claim("a", "src/**", 600, true);
    coordinator.park();
    coordinator.unregisterAgent("a");
    coordinator.close();
    expect(events().some((e) => e.type === "lease_released")).toBe(false);
    expect(coordinator.state.leases[lease.leaseId]?.status).toBe("active");
  });
});
