import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, type AdmissionConfig } from "../src/config/config.js";
import type { RunEvent, RunEventInput } from "../src/events/types.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { adaptConcurrency, AgentFootprints } from "../src/resources/admission.js";
import { peakEstimate } from "../src/resources/heavy.js";
import { ResourceService } from "../src/resources/service.js";
import { applyEvent, createRunState, type RunState } from "../src/state/run-state.js";

const GB = 1024 ** 3;
const MIN = 60_000;
const T0 = Date.parse("2026-10-20T08:00:00.000Z");

describe("admission by measured footprints", () => {
  it("admits anything before any agent was measured", () => {
    expect(new AgentFootprints().fits(50 * GB, 48 * GB)).toEqual({ fits: true });
  });

  it("counts what running agents will still grow into plus one more typical agent", () => {
    const footprints = new AgentFootprints();
    footprints.observe(new Map([["a", 2 * GB], ["b", 3 * GB]]));
    expect(footprints.estimate()).toBe(3 * GB);
    expect(footprints.growth(3 * GB)).toBe(GB);
    expect(footprints.fits(40 * GB, 44 * GB)).toEqual({ fits: true, estimate: 3 * GB });
    const full = footprints.fits(41 * GB, 44 * GB);
    expect(full.fits).toBe(false);
    expect(full.reason).toBe("another agent would not fit: 41.0 GB in use + 1.0 GB running agents typically grow into + 3.0 GB per agent > 44.0 GB soft mark");
  });

  it("learns the typical peak from finished agents once enough finished, containers included in what was measured", () => {
    const footprints = new AgentFootprints();
    footprints.observe(new Map([["a", 4 * GB], ["b", 6 * GB], ["c", 1 * GB]]));
    footprints.observe(new Map([["a", 3 * GB], ["b", 6 * GB], ["c", 10 * GB]]));
    footprints.observe(new Map([["d", 1 * GB]]));
    expect(footprints.estimate()).toBe(peakEstimate([4 * GB, 6 * GB, 10 * GB]));
    expect(footprints.growth(10 * GB)).toBe(9 * GB);
  });

  it("only hold back a second agent and later ones: the first always starts at level ok", () => {
    const admits = (running: number, fits: boolean, level: "ok" | "soft" = "ok") => ResourceService.prototype.admits.call({ level, fit: () => ({ fits }) } as unknown as ResourceService, running);
    expect(admits(0, false)).toBe(true);
    expect(admits(3, true)).toBe(true);
    expect(admits(3, false)).toBe(false);
    expect(admits(0, true, "soft")).toBe(true);
    expect(admits(1, true, "soft")).toBe(false);
  });
});

describe("adaptive worker limit", () => {
  const config: AdmissionConfig = { ...DEFAULT_CONFIG.resources.admission, reapsPerHour: 6, minAgents: 2, stepMinutes: 10 };

  function run() {
    const state = createRunState();
    let seq = 0;
    const at = (minutes: number, input: RunEventInput): void => applyEvent(state, { ...input, seq: ++seq, ts: new Date(T0 + minutes * MIN).toISOString() } as RunEvent);
    const reap = (minutes: number): void => at(minutes, { type: "process_reaped", owner: "x-a1", kind: "heavy", name: "godot", reason: "memory", bytes: 8 * GB, durationMs: MIN, pressure: "pressure", message: "", processes: 1, forced: 0, survivors: 0 });
    const step = (minutes: number, running: number, calm: boolean, chosen = 16): RunEventInput | undefined => {
      const event = adaptConcurrency(state, config, { now: T0 + minutes * MIN, running, chosen, calm });
      if (event) at(minutes, event);
      return event;
    };
    return { state, at, reap, step };
  }
  const limit = (state: RunState) => state.resources?.concurrency?.limit;

  it("steps down to three quarters of the running agents while runaways keep being stopped, not below minAgents", () => {
    const r = run();
    r.reap(0);
    r.reap(5);
    expect(r.step(6, 12, false)).toBeUndefined();
    r.reap(10);
    expect(r.step(11, 12, false)).toMatchObject({ type: "concurrency_adjusted", to: 9, reason: "3 runaway commands stopped in the last 30 min (6/h); 12 agents running" });
    r.reap(12);
    expect(r.step(15, 9, false)).toBeUndefined();
    r.reap(20);
    expect(r.step(21, 9, false)).toMatchObject({ from: 9, to: 6 });
    for (let minute = 22; minute < 60; minute += 3) r.reap(minute);
    for (let minute = 31; minute <= 61; minute += 10) r.step(minute, 6, false);
    expect(limit(r.state)).toBe(2);
    expect(runEventLines({ ...(r.state.resources as unknown as object), type: "concurrency_adjusted", seq: 1, ts: "", from: 9, to: 6, reason: "x", reapsLastHour: 4 } as RunEvent)[0]!.text).toBe("worker limit 9 → 6: x");
  });

  it("steps down at once on a kernel OOM kill", () => {
    const r = run();
    r.at(0, { type: "resource_oom_kill", count: 2 });
    expect(r.step(1, 8, false)).toMatchObject({ to: 6, reason: expect.stringContaining("the kernel killed processes for memory 1 time(s)") });
  });

  it("doubles once memory is calm with no runaway under pressure for 30 min, then lifts the limit", () => {
    const r = run();
    for (const minute of [0, 2, 4]) r.reap(minute);
    r.step(5, 12, false);
    expect(limit(r.state)).toBe(9);
    expect(r.step(33, 9, true)).toBeUndefined();
    expect(r.step(36, 9, false)).toBeUndefined();
    expect(r.step(36, 9, true, 40)).toMatchObject({ from: 9, to: 18 });
    expect(r.step(41, 18, true, 40)).toBeUndefined();
    expect(r.step(46, 18, true, 40)).toMatchObject({ from: 18, to: 36 });
    expect(r.step(56, 36, true, 40)).toMatchObject({ from: 36, reason: expect.stringContaining("no limit from admission") });
    expect(limit(r.state)).toBeUndefined();
  });

  it("ignores runaways stopped with no memory pressure: timeouts and commands over their own limit", () => {
    const r = run();
    const calmReap = (minutes: number, reason: "timeout" | "memory"): void => r.at(minutes, { type: "process_reaped", owner: "x-a1", kind: "heavy", name: "godot", reason, bytes: 15 * GB, limitBytes: 14 * GB, durationMs: 30 * MIN, pressure: "none", message: "", processes: 1, forced: 0, survivors: 0 });
    for (const minute of [0, 1, 2, 3]) calmReap(minute, minute % 2 ? "memory" : "timeout");
    expect(r.step(4, 2, true)).toBeUndefined();
    expect(limit(r.state)).toBeUndefined();
    for (const minute of [5, 6, 7]) r.reap(minute);
    expect(r.step(8, 12, false)).toMatchObject({ to: 9 });
    expect(r.step(38, 9, true, 40)).toMatchObject({ from: 9, to: 18 });
    calmReap(50, "timeout");
    expect(r.step(51, 18, true, 30)).toMatchObject({ from: 18, reason: expect.stringContaining("no limit from admission") });
  });

  it("does nothing with adaptive off", () => {
    const r = run();
    for (const minute of [0, 1, 2, 3]) r.reap(minute);
    expect(adaptConcurrency(r.state, { ...config, adaptive: false }, { now: T0 + 4 * MIN, running: 12, chosen: 16, calm: false })).toBeUndefined();
  });
});

describe("admission config", () => {
  it("has defaults, a boolean shorthand and validation", () => {
    expect(DEFAULT_CONFIG.resources.admission).toEqual({ fit: true, adaptive: true, reapsPerHour: 6, minAgents: 2, stepMinutes: 10 });
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { admission: false } }).resources.admission).toMatchObject({ fit: false, adaptive: false });
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { admission: { minAgents: 4 } } }).resources.admission).toMatchObject({ fit: true, adaptive: true, minAgents: 4 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { admission: { minAgents: 0 } } })).toThrow(/minAgents/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { admission: { fitting: true } } })).toThrow(/not a setting/);
  });
});
