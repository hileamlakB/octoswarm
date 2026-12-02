import { execFile } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import type { RunEvent, RunEventInput } from "../src/events/types.js";
import { RunContext } from "../src/orchestrator/context.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { HeavySlots, installShims, newToken, reapSignature, REFUSED_EXIT, startHeavyEndpoint } from "../src/resources/heavy.js";
import { applyEvent, createRunState } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const run = promisify(execFile);
const GB = 1024 ** 3;
const repeats = new Map<string, number>();

function reaped(seq: number, signature: string, bytes: number, reason: "memory" | "timeout" = "memory"): RunEvent {
  repeats.set(signature, (repeats.get(signature) ?? 0) + 1);
  return { type: "process_reaped", seq, ts: new Date(Date.UTC(2026, 9, 20, 8, seq)).toISOString(), owner: "a-a1", agentId: "a-a1", taskId: "a", kind: "heavy", name: "godot", reason, bytes, durationMs: 60_000, pressure: "none", message: "", processes: 1, forced: 0, survivors: 0, signature, repeat: repeats.get(signature) };
}

describe("repeated reaps", () => {
  it("are counted by the task, the command and its ticket (arguments and directory)", () => {
    expect(reapSignature("ticket:a-a1:godot:123456", "a")).toBe("a:godot:123456");
    expect(reapSignature("ticket:a-a1:godot:123456")).toBe("a-a1:godot:123456");
    expect(reapSignature("shim:4242", "a")).toBeUndefined();
  });

  it("are folded per signature, per command and per task, with the most memory any used", () => {
    repeats.clear();
    const state = createRunState();
    applyEvent(state, reaped(1, "a:godot:1", 7 * GB));
    applyEvent(state, reaped(2, "a:godot:1", 5 * GB, "timeout"));
    applyEvent(state, reaped(3, "a:godot:2", 3 * GB));
    expect(state.resources?.signatures?.["a:godot:1"]).toMatchObject({ count: 2, peakBytes: 7 * GB, name: "godot", taskId: "a" });
    expect(state.resources?.commands?.["a:godot"]).toMatchObject({ count: 3, peakBytes: 7 * GB, lastReason: "memory" });
    expect(state.resources?.taskReaps).toEqual({ a: 3 });
  });

  function context(maxRepeats = 2) {
    repeats.clear();
    const state = createRunState();
    const events: RunEvent[] = [];
    let seq = 100;
    const log = {
      append: (input: RunEventInput) => {
        const event = { ...input, seq: ++seq, ts: new Date().toISOString() } as RunEvent;
        applyEvent(state, event);
        events.push(event);
        return event;
      },
    };
    applyEvent(state, { type: "agent_spawned", seq: 1, ts: new Date().toISOString(), agentId: "a-a2", role: "worker", backend: "claude-code", model: "m", title: "a", taskId: "a" });
    const config = mergeConfig(DEFAULT_CONFIG, { resources: { reaper: { maxRepeats } } });
    const run = Object.assign(Object.create(RunContext.prototype) as object, { state, config, log, cleanStops: new Map<string, number>() }) as unknown as {
      refuseRepeat(key: string, name: string, agentId: string | undefined, stopped: string | undefined): string | undefined;
      ranClean(key: string, agentId: string | undefined): void;
    };
    const refuse = (key: string, stopped?: string) => run.refuseRepeat(key, "godot", "a-a2", stopped);
    return { state, events, refuse, ranClean: (key: string) => run.ranClean(key, "a-a2") };
  }

  it("refuse an unchanged rerun after maxRepeats reaps, also for the task's next attempt, and say what to change", () => {
    const { state, events, refuse } = context();
    applyEvent(state, reaped(2, "a:godot:777", 7.7 * GB));
    expect(refuse("ticket:a-a2:godot:777")).toBeUndefined();
    applyEvent(state, reaped(3, "a:godot:777", 6 * GB));
    const message = refuse("ticket:a-a2:godot:777");
    expect(message).toMatch(/^refused: godot was stopped 2 times in this task running exactly this command \(most memory: 7\.7 GB\)/);
    expect(message).toContain("smaller inputs");
    expect(message).toContain("BLOCKED.md");
    expect(refuse("ticket:a-a2:godot:778")).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: "heavy_refused", taskId: "a", agentId: "a-a2", signature: "a:godot:777", reaps: 2, peakBytes: 7.7 * GB });
    expect(state.resources?.signatures?.["a:godot:777"]?.refused).toBe(1);
    expect(state.resources?.commands?.["a:godot"]?.refused).toBe(1);
    expect(runEventLines(events.at(-1)!)[0]!.text).toBe("refused godot for a: stopped 2 times unchanged (most memory 7.7 GB)");
  });

  it("use the agent's own refusal text when its stops call for one, and count again from a run that ends on its own", () => {
    const { state, events, refuse, ranClean } = context();
    expect(refuse("ticket:a-a2:godot:777", "refused: godot did not run. Octoswarm stopped this exact command 2 times")).toBe("refused: godot did not run. Octoswarm stopped this exact command 2 times");
    expect(events.at(-1)).toMatchObject({ type: "heavy_refused", signature: "a:godot:777", reaps: 2 });
    applyEvent(state, reaped(2, "a:godot:777", GB));
    applyEvent(state, reaped(3, "a:godot:777", GB));
    ranClean("ticket:a-a2:godot:777");
    expect(refuse("ticket:a-a2:godot:777")).toBeUndefined();
    applyEvent(state, reaped(4, "a:godot:777", GB));
    expect(refuse("ticket:a-a2:godot:777")).toBeUndefined();
    applyEvent(state, reaped(5, "a:godot:777", GB));
    expect(refuse("ticket:a-a2:godot:777")).toMatch(/^refused: godot was stopped 2 times in this task/);
  });

  it("are never refused with maxRepeats 0", () => {
    const { state, refuse } = context(0);
    for (let index = 0; index < 5; index++) applyEvent(state, reaped(index + 2, "a:godot:777", GB));
    expect(refuse("ticket:a-a2:godot:777")).toBeUndefined();
  });

  it("refused by the endpoint make the shim print why and exit with REFUSED_EXIT without running the command", async () => {
    try {
      await run("sh", ["-c", "command -v curl"]);
    } catch {
      return;
    }
    const dir = tempDir("octo-refuse-");
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "fakeheavy"), '#!/bin/sh\necho "ran $*"\n');
    chmodSync(join(realDir, "fakeheavy"), 0o755);
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 0, softBytes: 100 * GB }));
    const token = newToken();
    const asked: string[] = [];
    const endpoint = await startHeavyEndpoint(slots, token, {
      waiting: () => "waiting",
      queued: () => "queued",
      released: () => undefined,
      changed: () => undefined,
      refused: (key, name) => (asked.push(key), key.endsWith(":") ? undefined : `refused: ${name} was stopped 2 times unchanged`),
    });
    try {
      const shims = installShims(join(dir, "heavy"), ["fakeheavy"], `${realDir}:/usr/bin:/bin`, endpoint.url, token);
      const env = { ...process.env, PATH: `${shims.binDir}:${realDir}:/usr/bin:/bin`, OCTOSWARM_AGENT_ID: "a-a2" };
      const result = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env, cwd: dir });
      expect(result.stdout).toBe(`octoswarm: refused: fakeheavy was stopped 2 times unchanged\nrc=${REFUSED_EXIT}\n`);
      expect(asked[0]).toMatch(/^ticket:a-a2:fakeheavy:\d+$/);
      expect(slots.snapshot()).toMatchObject({ running: 0, waiting: 0 });

      const anonymous = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env: { ...env, OCTOSWARM_AGENT_ID: "" }, cwd: dir });
      expect(anonymous.stdout).toBe("ran scene.tscn\nrc=0\n");
    } finally {
      await endpoint.close();
    }
  });
});
