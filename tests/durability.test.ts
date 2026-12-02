import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EventLog, EventLogUnreadableError, readEvents, repairEventLog, scanEvents } from "../src/events/log.js";
import { writeFileAtomic } from "../src/state/durable.js";
import { tempDir } from "./helpers.js";

function event(seq: number, fields: Record<string, unknown>): string {
  return JSON.stringify({ ...fields, seq, ts: `2026-01-01T00:00:0${seq}.000Z` });
}

/**
 * The shapes a full disk left in a real log: a write cut short with the next event appended right
 * after it on the same line (three ways), and a torn last line.
 */
const TORN_LOG = [
  event(1, { type: "agent_activity", agentId: "a", activity: "x" }),
  `{"type":"usage_estimate","agentId":"aud${event(2, { type: "tool_result", agentId: "w1", callId: "c1", ok: true, output: 'ran {"a":1}' })}`,
  event(3, { type: "agent_activity", agentId: "a", activity: "y" }),
  `{"type":"agent_finished","agentId":${event(4, { type: "agent_finished", agentId: "w1", status: "done" })}`,
  `{"type":"tool_result","agentId":"w1","callId":"c2","ok":true,"output":"{\\"cmd\\":\\"ls\\"${event(5, { type: "lease_released", leaseId: "l1", agentId: "w1", target: "src", reason: "released" })}`,
  event(6, { type: "agent_activity", agentId: "a", activity: "z" }),
  '{"type":"gate_result","taskId":"t1","gate":"tests","pa',
].join("\n");

describe("event log durability", () => {
  it("drops a torn final line before appending, so the log stays readable", () => {
    const path = join(tempDir("octo-log-"), "events.jsonl");
    const first = new EventLog(path);
    first.append({ type: "agent_activity", agentId: "a", activity: "one" });
    first.append({ type: "agent_activity", agentId: "a", activity: "two" });
    appendFileSync(path, '{"type":"agent_activity","agentId":"a","activ');

    const survivors = readEvents(path);
    expect(survivors.map((event) => event.seq)).toEqual([1, 2]);
    const reopened = new EventLog(path, survivors);
    reopened.append({ type: "agent_activity", agentId: "a", activity: "three" });

    const events = readEvents(path);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
  });

  it("recovers every complete event around torn records, including ones glued to a torn prefix", () => {
    const path = join(tempDir("octo-log-"), "events.jsonl");
    writeFileSync(path, TORN_LOG);
    const { events, damage } = scanEvents(TORN_LOG);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(damage).toEqual({ lines: [2, 4, 5], recovered: 3, dropped: 0, tornTail: true });
    expect(readEvents(path).map((event) => event.type)).toEqual(["agent_activity", "tool_result", "agent_activity", "agent_finished", "lease_released", "agent_activity"]);
    expect(readEvents(path)[1]).toMatchObject({ output: 'ran {"a":1}' });
  });

  it("rewrites a log with torn records when it is reopened, keeping the original", () => {
    const dir = tempDir("octo-log-");
    const path = join(dir, "events.jsonl");
    writeFileSync(path, TORN_LOG);
    const log = new EventLog(path, readEvents(path));
    const backup = readdirSync(dir).find((name) => name.startsWith("events.jsonl.torn-"));
    expect(backup).toBeDefined();
    expect(readFileSync(join(dir, backup!), "utf8")).toBe(TORN_LOG);
    expect(log.append({ type: "agent_activity", agentId: "a", activity: "next" }).seq).toBe(7);
    const text = readFileSync(path, "utf8");
    expect(scanEvents(text).damage).toBeUndefined();
    expect(readEvents(path).map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("keeps the bytes of a torn final line beside the log", () => {
    const dir = tempDir("octo-log-");
    const path = join(dir, "events.jsonl");
    writeFileSync(path, `${event(1, { type: "agent_activity", agentId: "a", activity: "x" })}\n{"type":"gate_result","taskId":"t1","ga`);
    expect(repairEventLog(path)).toEqual({ lines: [], recovered: 0, dropped: 0, tornTail: true });
    const backup = readdirSync(dir).find((name) => name.startsWith("events.jsonl.torn-tail-"));
    expect(readFileSync(join(dir, backup!), "utf8")).toBe('{"type":"gate_result","taskId":"t1","ga');
    expect(readFileSync(path, "utf8")).toBe(`${event(1, { type: "agent_activity", agentId: "a", activity: "x" })}\n`);
  });

  it("reads a log that holds no complete event as unreadable, never as empty", () => {
    const path = join(tempDir("octo-log-"), "events.jsonl");
    writeFileSync(path, '{"type":"tool_result","agentId":"w1","ca\n{"type":"usage_est\n');
    expect(() => readEvents(path)).toThrow(EventLogUnreadableError);
    writeFileSync(path, '{"type":"run_started","ru');
    expect(readEvents(path)).toEqual([]);
  });

  it("replaces a snapshot whole", () => {
    const path = join(tempDir("octo-snap-"), "manifest.json");
    writeFileSync(path, "old");
    writeFileAtomic(path, "new");
    expect(readFileSync(path, "utf8")).toBe("new");
  });
});
