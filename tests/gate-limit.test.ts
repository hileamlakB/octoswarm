import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { GateLimit, type GateLimitSettings } from "../src/resources/gate-limit.js";
import { readGateSettings, watchGateSettings } from "../src/resources/gate-reload.js";
import { HeavySlots } from "../src/resources/heavy.js";
import { tempDir } from "./helpers.js";

const GB = 1024 ** 3;
const MIN = 60_000;
const auto: GateLimitSettings = { gateCpuPercent: 85, gateStepSeconds: 60 };
const idle = { cores: 64, loadCores: 64, load1: 20, ok: true };
const busy = { ...idle, load1: 60 };

describe("adaptive merge-check limit", () => {
  it("starts at a quarter of the cores and adds one check per step while checks wait and the CPU has room", () => {
    const limit = new GateLimit(auto);
    expect(limit.current(64)).toBe(16);
    expect(limit.update(idle, { running: 16, waiting: 30 }, 0)).toBe(17);
    expect(limit.update(idle, { running: 17, waiting: 29 }, 30_000)).toBe(17);
    expect(limit.update(idle, { running: 17, waiting: 29 }, MIN)).toBe(18);
    expect(limit.reason).toContain("29 waiting");
  });

  it("does not grow while slots are free or nothing waits", () => {
    const limit = new GateLimit(auto);
    expect(limit.update(idle, { running: 10, waiting: 5 }, 0)).toBe(16);
    expect(limit.update(idle, { running: 16, waiting: 0 }, MIN)).toBe(16);
  });

  it("steps back toward the floor, one step at a time, while the load is over the mark or pressure is up", () => {
    const limit = new GateLimit(auto);
    for (let step = 0; step < 4; step++) limit.update(idle, { running: 16 + step, waiting: 10 }, step * MIN);
    expect(limit.current(64)).toBe(20);
    expect(limit.update(busy, { running: 20, waiting: 10 }, 4 * MIN)).toBe(19);
    expect(limit.reason).toMatch(/load 94% of 64 cores/);
    expect(limit.update({ ...idle, ok: false }, { running: 20, waiting: 10 }, 5 * MIN)).toBe(18);
    expect(limit.reason).toBe("resource pressure");
    for (let step = 6; step < 12; step++) limit.update(busy, { running: 18, waiting: 10 }, step * MIN);
    expect(limit.current(64)).toBe(16);
  });

  it("uses a fixed maxGates as it is, whatever the load; 0 means no limit", () => {
    const fixed = new GateLimit({ ...auto, maxGates: 6 });
    expect(fixed.update(idle, { running: 6, waiting: 30 }, 0)).toBe(6);
    expect(fixed.update(busy, { running: 6, waiting: 30 }, MIN)).toBe(6);
    expect(new GateLimit({ ...auto, maxGates: 0 }).current(64)).toBe(0);
  });

  it("takes new settings at once: a fixed limit, then auto from a higher floor", () => {
    const limit = new GateLimit(auto);
    limit.update(idle, { running: 16, waiting: 30 }, 0);
    limit.configure({ ...auto, maxGates: 24 });
    expect(limit.current(64)).toBe(24);
    limit.configure({ ...auto, minGates: 20 });
    expect(limit.current(64)).toBe(20);
    expect(limit.update(idle, { running: 20, waiting: 30 }, 1_000)).toBe(21);
  });

  it("hands out more check slots once the limit grows", () => {
    const limit = new GateLimit({ ...auto, minGates: 2 });
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 10 * GB, softBytes: 200 * GB, maxGates: limit.current(64) }));
    for (let index = 0; index < 4; index++) slots.request(`gate:${index}`, "merge check", { gate: true });
    expect(slots.gateCounts()).toEqual({ running: 2, waiting: 2 });
    limit.update(idle, slots.gateCounts(), 0);
    slots.pump();
    expect(slots.gateCounts()).toEqual({ running: 3, waiting: 1 });
  });
});

describe("gate slot settings in the config", () => {
  it("accepts auto, a number, minGates and the load mark, and rejects the rest", () => {
    expect(DEFAULT_CONFIG.resources.heavy).toMatchObject({ gateCpuPercent: 85, gateStepSeconds: 60 });
    const fixed = mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxGates: 20, minGates: 8, gateCpuPercent: 70, gateStepSeconds: 30 } } });
    expect(fixed.resources.heavy).toMatchObject({ maxGates: 20, minGates: 8, gateCpuPercent: 70, gateStepSeconds: 30 });
    expect(mergeConfig(fixed, { resources: { heavy: { maxGates: "auto" } } }).resources.heavy.maxGates).toBeUndefined();
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxGates: "lots" } } })).toThrow(/maxGates/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { minGates: 0 } } })).toThrow(/minGates/);
    expect(DEFAULT_CONFIG.resources.heavy.starvedGateMinutes).toBe(10);
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { starvedGateMinutes: 0 } } }).resources.heavy.starvedGateMinutes).toBe(0);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { starvedGateMinutes: -1 } } })).toThrow(/starvedGateMinutes/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { gateSlots: 3 } } })).toThrow(/gateCpuPercent/);
  });

  it("applies a changed config file's gate settings while the run goes on, and ignores a broken one", async () => {
    const dir = tempDir("octo-gate-reload-");
    const path = join(dir, "octoswarm.json");
    writeFileSync(path, JSON.stringify({ resources: { heavy: { maxGates: 4 } } }));
    expect(readGateSettings(path)).toMatchObject({ maxGates: 4 });
    let current: GateLimitSettings = readGateSettings(path)!;
    const applied: GateLimitSettings[] = [];
    const stop = watchGateSettings(path, () => current, (settings) => { applied.push(settings); current = settings; }, 20);
    try {
      await new Promise((resolve) => setTimeout(resolve, 60));
      writeFileSync(path, "{ not json");
      await new Promise((resolve) => setTimeout(resolve, 120));
      expect(applied).toEqual([]);
      writeFileSync(path, JSON.stringify({ resources: { heavy: { minGates: 20, gateCpuPercent: 90 } } }));
      const deadline = Date.now() + 3_000;
      while (applied.length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(applied.at(-1)).toMatchObject({ maxGates: undefined, minGates: 20, gateCpuPercent: 90 });
    } finally {
      stop();
    }
  });
});
