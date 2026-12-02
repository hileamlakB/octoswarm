/**
 * How many merge and final checks may hold heavy slots at once. A fixed `maxGates` is used as it
 * is. Unset ("auto"), the limit starts at the floor (`minGates`, or a quarter of the cores) and
 * moves one step per `gateStepSeconds`: up while checks wait for a slot, pressure is ok and the
 * 1-minute load is under `gateCpuPercent` of the cores; down toward the floor while it is over.
 * One step at a time because the load average trails the checks that just started.
 */
import type { HeavyConfig } from "../config/config.js";

export type GateLimitSettings = Pick<HeavyConfig, "maxGates" | "minGates" | "gateCpuPercent" | "gateStepSeconds">;

export interface GateLimitSample {
  /** Cores the run may use (its cgroup quota, else the machine's): the floor's base. */
  cores: number;
  /** Cores the load average is measured over (the machine's). */
  loadCores: number;
  load1: number;
  /** Pressure is ok: no memory or disk level, no memory stall. */
  ok: boolean;
}

/** The floor of the auto limit: `minGates`, or a quarter of the cores (at least 2). */
export function gateFloor(minGates: number | undefined, cores: number): number {
  return minGates ?? Math.max(2, Math.floor(cores / 4));
}

export class GateLimit {
  private limit?: number;
  private changedAt = Number.NEGATIVE_INFINITY;
  /** Why the limit last moved, for the log. */
  reason = "";

  constructor(private settings: GateLimitSettings) {}

  /** New settings from a reloaded config; an auto limit keeps its place between the new floor and itself. */
  configure(settings: GateLimitSettings): void {
    this.settings = settings;
    this.changedAt = Number.NEGATIVE_INFINITY;
  }

  get auto(): boolean {
    return this.settings.maxGates === undefined;
  }

  /** The limit to apply now; 0 means none. */
  current(cores: number): number {
    if (this.settings.maxGates !== undefined) return this.settings.maxGates;
    return Math.max(this.limit ?? 0, gateFloor(this.settings.minGates, cores));
  }

  /** Moves an auto limit one step if one is due; returns the limit. */
  update(sample: GateLimitSample, gates: { running: number; waiting: number }, now: number): number {
    if (this.settings.maxGates !== undefined) return this.settings.maxGates;
    const floor = gateFloor(this.settings.minGates, sample.cores);
    const limit = Math.max(this.limit ?? floor, floor);
    this.limit = limit;
    if (now - this.changedAt < this.settings.gateStepSeconds * 1000) return limit;
    const loadPercent = sample.loadCores > 0 ? (sample.load1 / sample.loadCores) * 100 : 0;
    const busy = !sample.ok || loadPercent >= this.settings.gateCpuPercent;
    if (busy && limit > floor) {
      this.limit = limit - 1;
      this.reason = sample.ok ? `load ${loadPercent.toFixed(0)}% of ${sample.loadCores} cores is at or over ${this.settings.gateCpuPercent}%` : "resource pressure";
    } else if (!busy && gates.waiting > 0 && gates.running >= limit) {
      this.limit = limit + 1;
      this.reason = `${gates.waiting} waiting, load ${loadPercent.toFixed(0)}% of ${sample.loadCores} cores under ${this.settings.gateCpuPercent}%`;
    } else return limit;
    this.changedAt = now;
    return this.limit;
  }
}
