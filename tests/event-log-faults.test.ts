import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EventLog, readEvents } from "../src/events/log.js";
import { tempDir } from "./helpers.js";

const faults = vi.hoisted(() => ({ writes: [] as ("short" | "enospc")[], truncates: 0 }));

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  const enospc = () => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
  return {
    ...fs,
    writeSync: (fd: number, buffer: Buffer, offset?: number, length?: number) => {
      const fault = faults.writes.shift();
      if (fault === "enospc") throw enospc();
      if (fault === "short") return fs.writeSync(fd, buffer, offset ?? 0, Math.max(1, Math.floor((length ?? buffer.length) / 2)));
      return fs.writeSync(fd, buffer, offset, length);
    },
    ftruncateSync: (fd: number, length?: number) => {
      if (faults.truncates > 0) {
        faults.truncates--;
        throw enospc();
      }
      fs.ftruncateSync(fd, length);
    },
  };
});

afterEach(() => {
  faults.writes = [];
  faults.truncates = 0;
});

describe("event log writes on a full disk", () => {
  it("cuts a failed append back to the last complete event and does not use its seq", () => {
    const path = join(tempDir("octo-enospc-"), "events.jsonl");
    const log = new EventLog(path);
    const seen: (string | undefined)[] = [];
    log.onFault((fault) => seen.push(fault?.message));
    log.append({ type: "agent_activity", agentId: "a", activity: "one" });

    faults.writes = ["short", "enospc"];
    expect(() => log.append({ type: "agent_activity", agentId: "a", activity: "two" })).toThrow(/ENOSPC/);
    expect(readFileSync(path, "utf8").split("\n")).toHaveLength(2);
    expect(log.fault?.message).toMatch(/ENOSPC/);
    expect(log.faultSince).toBeDefined();
    expect(log.lastSeq).toBe(1);

    expect(log.append({ type: "agent_activity", agentId: "a", activity: "three" }).seq).toBe(2);
    expect(log.fault).toBeUndefined();
    expect(seen).toEqual([expect.stringMatching(/ENOSPC/), undefined]);
    expect(readEvents(path).map((event) => [event.seq, (event as { activity?: string }).activity])).toEqual([
      [1, "one"],
      [2, "three"],
    ]);
  });

  it("retries a cut that failed before writing anything after it", () => {
    const path = join(tempDir("octo-enospc-"), "events.jsonl");
    const log = new EventLog(path);
    log.append({ type: "agent_activity", agentId: "a", activity: "one" });

    faults.writes = ["short", "enospc"];
    faults.truncates = 1;
    expect(() => log.append({ type: "agent_activity", agentId: "a", activity: "two" })).toThrow(/ENOSPC/);
    expect(readFileSync(path, "utf8").endsWith("\n")).toBe(false);

    faults.truncates = 1;
    expect(() => log.append({ type: "agent_activity", agentId: "a", activity: "three" })).toThrow(/ENOSPC/);
    expect(readFileSync(path, "utf8")).not.toContain('"three"');

    log.append({ type: "agent_activity", agentId: "a", activity: "four" });
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain('"two"');
    expect(readEvents(path).map((event) => event.seq)).toEqual([1, 2]);
  });
});
