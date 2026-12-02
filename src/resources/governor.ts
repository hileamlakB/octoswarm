/**
 * Turns resource samples into a pressure level with hysteresis. Memory is judged on two signals:
 * the working set (memory the kernel cannot drop) as a share of the limit, and memory pressure
 * (PSI: the share of the last 10 seconds tasks stalled waiting for memory). PSI is what reclaim
 * actually costs, so it escalates on its own; a large working set with no stalls holds new agents
 * but blocks heavy commands only once it is close to the limit itself.
 *
 *   ok   -> soft  working set at softPercent, PSI "some" at memoryPressure, or processes at processSoftPercent
 *   any  -> hard  PSI "full" at memoryPressureFull; working set at hardPercent while tasks stall
 *                (PSI "some" at a fifth of memoryPressure); working set at the ceiling, halfway
 *                from hardPercent to 100, stalls or not (nothing is left to reclaim); or processes
 *                at processHardPercent
 *   hard -> soft  no hard condition with 5 points to spare (PSI below a fifth of its mark)
 *   soft -> ok    working set under resumePercent, PSI under a fifth of its mark, processes 10
 *                points under the soft mark
 *
 * Soft holds new agents and spawns; hard also holds heavy processes. Nothing is killed for a level;
 * runaway processes are handled by runaway.ts.
 * Free disk space has a level of its own (`assessDisk`); the run's level is the worse of the two.
 */
import type { DiskConfig, ResourcesConfig } from "../config/config.js";
import type { DiskSample, ResourceSample } from "./sample.js";

export type PressureLevel = "ok" | "soft" | "hard";

export interface Pressure {
  level: PressureLevel;
  memoryPercent: number;
  processPercent?: number;
  /** Tasks are stalling on memory (PSI "some" at memoryPressure): new heavy commands wait even if they fit. */
  stalled: boolean;
  /** Why the level is not ok, in plain words ("memory 84% of 57 GB"). */
  reasons: string[];
}

export function gb(bytes: number): string {
  const value = bytes / 1024 ** 3;
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

export function percentOf(used: number, limit: number | undefined): number | undefined {
  return limit && limit > 0 ? (used / limit) * 100 : undefined;
}

/** Working set share at which the level is hard without any stalls: halfway from the hard mark to 100. */
export function memoryCeiling(hardPercent: number): number {
  return hardPercent + (100 - hardPercent) / 2;
}

export function assess(previous: PressureLevel, sample: ResourceSample, config: Pick<ResourcesConfig, "softPercent" | "hardPercent" | "resumePercent" | "memoryPressure" | "memoryPressureFull" | "processSoftPercent" | "processHardPercent">): Pressure {
  const memoryPercent = percentOf(sample.memory.usedBytes, sample.memory.limitBytes) ?? 0;
  const processPercent = sample.pids.current !== undefined ? percentOf(sample.pids.current, sample.pids.limit) : undefined;
  const some = sample.pressure?.memorySome ?? 0;
  const full = sample.pressure?.memoryFull ?? 0;
  const procs = processPercent ?? 0;
  const ceiling = memoryCeiling(config.hardPercent);
  const stalling = some >= config.memoryPressure / 5;
  const reasons: string[] = [];
  const memory = `memory ${memoryPercent.toFixed(0)}% (${gb(sample.memory.usedBytes)} of ${gb(sample.memory.limitBytes)} GB)`;
  const processes = `${sample.pids.current?.toLocaleString("en-US")} of ${sample.pids.limit?.toLocaleString("en-US")} processes`;

  const memoryHard = memoryPercent >= ceiling || (memoryPercent >= config.hardPercent && stalling);
  const hard = memoryHard || full >= config.memoryPressureFull || procs >= config.processHardPercent;
  const soft = memoryPercent >= config.softPercent || some >= config.memoryPressure || procs >= config.processSoftPercent;
  const easing = memoryPercent < ceiling - 5 && (memoryPercent < config.hardPercent - 5 || !stalling) && full < config.memoryPressureFull / 5 && procs < config.processHardPercent - 5;
  const clear = memoryPercent < config.resumePercent && some < config.memoryPressure / 5 && procs < config.processSoftPercent - 10;
  let level: PressureLevel;
  if (hard || (previous === "hard" && !easing)) level = "hard";
  else if (soft || (previous !== "ok" && !clear)) level = "soft";
  else level = "ok";

  if (level !== "ok") {
    if (memoryPercent >= config.resumePercent) reasons.push(memory);
    if (stalling || full >= config.memoryPressureFull / 5) reasons.push(`memory pressure ${some.toFixed(0)}% stalled${full >= 1 ? ` (${full.toFixed(0)}% fully)` : ""}`);
    if (processPercent !== undefined && procs >= config.processSoftPercent - 10) reasons.push(processes);
    if (reasons.length === 0) reasons.push(memory);
  }
  return { level, memoryPercent, ...(processPercent !== undefined ? { processPercent } : {}), stalled: some >= config.memoryPressure, reasons };
}

export interface DiskPressure {
  level: PressureLevel;
  /** The filesystem with the least room relative to its floor. */
  tightest?: DiskSample & { floorBytes: number };
  reasons: string[];
}

/** The free space below which a filesystem is soft: `minFreeGB` or `minFreePercent` of its size, whichever is larger. */
export function diskFloor(totalBytes: number, config: Pick<DiskConfig, "minFreeGB" | "minFreePercent">): number {
  return Math.max(config.minFreeGB * 1024 ** 3, (totalBytes * config.minFreePercent) / 100);
}

/**
 * Free disk space as a level, judged on the filesystem with the least room. Soft under the floor,
 * hard under half of it; each clears only with a quarter to spare (1.25 floors free on every
 * filesystem for ok, 0.625 for hard to ease to soft), so cleanup that frees a little does not flap.
 */
export function assessDisk(previous: PressureLevel, disks: readonly DiskSample[], config: Pick<DiskConfig, "minFreeGB" | "minFreePercent">): DiskPressure {
  if (disks.length === 0) return { level: "ok", reasons: [] };
  const rated = disks.map((disk) => ({ ...disk, floorBytes: diskFloor(disk.totalBytes, config) }));
  const tightest = rated.reduce((worst, disk) => (disk.freeBytes / disk.floorBytes < worst.freeBytes / worst.floorBytes ? disk : worst));
  const under = (floors: number) => rated.some((disk) => disk.freeBytes < disk.floorBytes * floors);
  let level: PressureLevel;
  if (under(0.5) || (previous === "hard" && under(0.625))) level = "hard";
  else if (under(1) || (previous !== "ok" && under(1.25))) level = "soft";
  else level = "ok";
  const reasons = level === "ok" ? [] : rated.filter((disk) => disk.freeBytes < disk.floorBytes * 1.25).map(diskText);
  return { level, tightest, reasons };
}

/** "disk 12 GB free of 581 GB on /srv/repo (floor 29 GB)". */
export function diskText(disk: DiskSample & { floorBytes: number }): string {
  return `disk ${gb(disk.freeBytes)} GB free of ${gb(disk.totalBytes)} GB on ${disk.paths[0]} (floor ${gb(disk.floorBytes)} GB)`;
}

export function maxLevel(a: PressureLevel, b: PressureLevel): PressureLevel {
  return a === "hard" || b === "hard" ? "hard" : a === "soft" || b === "soft" ? "soft" : "ok";
}
