import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, type ResourcesConfig } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { assess, assessDisk, diskFloor } from "../src/resources/governor.js";
import { GateLimit, gateFloor } from "../src/resources/gate-limit.js";
import { HeavySlots, installShims, newToken, peakEstimate, refusalText, removeShims, startHeavyEndpoint, type HeavyBudget } from "../src/resources/heavy.js";
import { nodeHost, sampleResources, workingSet, type ResourceHost } from "../src/resources/sample.js";
import { ResourceService } from "../src/resources/service.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const run = promisify(execFile);
const GB = 1024 ** 3;
// A 20 GB / 3% disk floor, above the defaults, keeps the disk numbers below round.
const config: ResourcesConfig = { ...structuredClone(DEFAULT_CONFIG.resources), enabled: true, disk: { ...DEFAULT_CONFIG.resources.disk, minFreeGB: 20, minFreePercent: 3 } };

/** A Linux host whose files are a map; `files` can be changed between samples. */
function fakeHost(files: Record<string, string>, platform: NodeJS.Platform = "linux"): ResourceHost {
  return {
    platform,
    read: (path) => files[path],
    list: (path) => (path === "/proc" ? ["1", "2", "3", "self", "meminfo"] : []),
    cores: () => 32,
    load1: () => 12.5,
    totalmem: () => 61 * GB,
    freemem: () => 10 * GB,
  };
}

/** The live setup: the run in a scope under octo.slice, which carries the limits. */
function sliceFiles(currentGb: number, extra: Record<string, string> = {}): Record<string, string> {
  return {
    "/sys/fs/cgroup/cgroup.controllers": "cpu memory pids",
    "/proc/self/cgroup": "0::/octo.slice/run-x.scope\n",
    "/sys/fs/cgroup/octo.slice/run-x.scope/memory.max": "max\n",
    "/sys/fs/cgroup/octo.slice/memory.max": `${57 * GB}\n`,
    "/sys/fs/cgroup/octo.slice/memory.high": `${54 * GB}\n`,
    "/sys/fs/cgroup/octo.slice/memory.current": `${Math.round(currentGb * GB)}\n`,
    "/sys/fs/cgroup/octo.slice/memory.stat": `anon ${30 * GB}\ninactive_file ${2 * GB}\nactive_file ${GB}\n`,
    "/sys/fs/cgroup/octo.slice/memory.pressure": "some avg10=1.50 avg60=0.80 avg300=0.10 total=123\nfull avg10=0.20 avg60=0.10 avg300=0.00 total=45\n",
    "/sys/fs/cgroup/octo.slice/cpu.pressure": "some avg10=30.00 avg60=20.00 avg300=10.00 total=999\n",
    "/sys/fs/cgroup/octo.slice/memory.events": "low 0\nhigh 12\nmax 3\noom 1\noom_kill 1\n",
    "/sys/fs/cgroup/octo.slice/cpu.max": "3000000 100000\n",
    "/sys/fs/cgroup/octo.slice/pids.max": "max\n",
    "/sys/fs/cgroup/octo.slice/pids.current": "2900\n",
    "/proc/sys/kernel/pid_max": "4194304\n",
    "/proc/sys/kernel/threads-max": "500000\n",
    "/proc/self/limits": "Limit                     Soft Limit           Hard Limit           Units\nMax processes             240000               240000               processes\n",
    ...extra,
  };
}

describe("resource sampling", () => {
  it("reads the binding cgroup: the smallest memory limit up the tree, without page cache", async () => {
    const sample = await sampleResources(fakeHost(sliceFiles(40)));
    expect(sample.source).toBe("cgroup");
    expect(sample.cgroup).toBe("/octo.slice");
    expect(sample.memory.limitBytes).toBe(57 * GB);
    expect(sample.memory.highBytes).toBe(54 * GB);
    expect(sample.memory.usedBytes).toBe(37 * GB);
    expect(sample.memory.currentBytes).toBe(40 * GB);
    expect(sample.pressure).toEqual({ memorySome: 1.5, memoryFull: 0.2, cpuSome: 30 });
    expect(sample.cpu).toEqual({ cores: 32, quotaCores: 30, load1: 12.5 });
    expect(sample.pids).toEqual({ current: 2900, limit: 240000 });
    expect(sample.oomKills).toBe(1);
  });

  it("counts what the kernel cannot drop: page cache (active or not) and reclaimable slab are out, shmem and unwritten pages are in", () => {
    const stat = (entries: Record<string, number>) => new Map(Object.entries(entries).map(([key, value]) => [key, value * GB]));
    // 40 current = 12 anon + 4 shmem + 1 kernel + 20 active_file + 2 inactive_file + 1 reclaimable slab.
    const base = { anon: 12, shmem: 4, active_file: 20, inactive_file: 2, slab_reclaimable: 1 };
    expect(workingSet(40 * GB, stat(base))).toBe(17 * GB);
    expect(workingSet(40 * GB, stat({ ...base, file_dirty: 1.5, file_writeback: 0.5 }))).toBe(19 * GB);
    expect(workingSet(5 * GB, stat({ active_file: 4, inactive_file: 2 }))).toBe(0);
    expect(workingSet(5 * GB, new Map())).toBe(5 * GB);
  });

  it("falls back to /proc/meminfo when no cgroup level sets a memory limit", async () => {
    const files = {
      "/sys/fs/cgroup/cgroup.controllers": "memory",
      "/proc/self/cgroup": "0::/user.slice/session-1.scope\n",
      "/proc/meminfo": `MemTotal:       ${61 * 1024 * 1024} kB\nMemFree:        ${4 * 1024 * 1024} kB\nMemAvailable:   ${20 * 1024 * 1024} kB\nSwapTotal:      ${32 * 1024 * 1024} kB\nSwapFree:       ${31 * 1024 * 1024} kB\n`,
      "/proc/pressure/memory": "some avg10=5.00 avg60=1 avg300=0 total=1\nfull avg10=1.00 avg60=0 avg300=0 total=1\n",
      "/proc/vmstat": "nr_free_pages 1\noom_kill 4\n",
      "/proc/sys/kernel/pid_max": "32768\n",
    };
    const sample = await sampleResources(fakeHost(files));
    expect(sample.source).toBe("host");
    expect(sample.memory.limitBytes).toBe(61 * GB);
    expect(sample.memory.usedBytes).toBe(41 * GB);
    expect(sample.memory.swapBytes).toBe(GB);
    expect(sample.pressure?.memorySome).toBe(5);
    expect(sample.pids).toEqual({ current: 3, limit: 32768 });
    expect(sample.oomKills).toBe(4);
  });

  it("counts page cache as available on hosts too, from MemAvailable or (before Linux 3.14) its parts", async () => {
    const kb = (gib: number) => `${gib * 1024 * 1024} kB`;
    const meminfo = (lines: Record<string, number>) => Object.entries(lines).map(([key, value]) => `${key}:  ${kb(value)}`).join("\n");
    const files = { "/proc/meminfo": meminfo({ MemTotal: 61, MemFree: 2, MemAvailable: 47, "Active(file)": 37, "Inactive(file)": 8, Dirty: 1, Writeback: 0, SReclaimable: 1 }) };
    expect((await sampleResources(fakeHost(files))).memory).toMatchObject({ usedBytes: 14 * GB, currentBytes: 59 * GB, limitBytes: 61 * GB });
    const old = { "/proc/meminfo": meminfo({ MemTotal: 61, MemFree: 2, "Active(file)": 37, "Inactive(file)": 8, Dirty: 1, Writeback: 0, SReclaimable: 1 }) };
    // free 2 + file 45 - dirty 1 + slab 1 = 47 available, not os.freemem()'s 10.
    expect((await sampleResources(fakeHost(old))).memory.usedBytes).toBe(14 * GB);
  });

  it("uses the OS's available memory on macOS", async () => {
    const host = { ...fakeHost({}, "darwin"), darwinAvailable: async () => 25 * GB };
    const sample = await sampleResources(host);
    expect(sample).toMatchObject({ source: "host", memory: { usedBytes: 36 * GB, limitBytes: 61 * GB }, pids: {} });
  });
});

describe("pressure levels", () => {
  const sampleAt = (percent: number, extra: { some?: number; full?: number; pids?: number } = {}) => ({
    at: 0,
    source: "cgroup" as const,
    memory: { usedBytes: (percent / 100) * 100 * GB, currentBytes: 0, limitBytes: 100 * GB },
    pressure: { memorySome: extra.some ?? 0, memoryFull: extra.full ?? 0 },
    cpu: { cores: 4, load1: 1 },
    pids: { current: extra.pids ?? 100, limit: 1000 },
  });

  it("pauses at the soft mark, holds heavy work at the hard mark, and resumes only below the resume mark", () => {
    expect(assess("ok", sampleAt(79), config).level).toBe("ok");
    expect(assess("ok", sampleAt(81), config).level).toBe("soft");
    expect(assess("ok", sampleAt(91, { some: 5 }), config).level).toBe("hard");
    expect(assess("hard", sampleAt(86, { some: 5 }), config).level).toBe("hard");
    expect(assess("hard", sampleAt(84, { some: 5 }), config).level).toBe("soft");
    expect(assess("soft", sampleAt(75), config).level).toBe("soft");
    expect(assess("soft", sampleAt(71), config).level).toBe("ok");
    expect(assess("ok", sampleAt(81), config).reasons[0]).toBe("memory 81% (81 of 100 GB)");
  });

  it("reacts to memory pressure stalls and the process limit, not only usage", () => {
    expect(assess("ok", sampleAt(50, { some: 25 }), config).level).toBe("soft");
    expect(assess("ok", sampleAt(50, { full: 12 }), config).level).toBe("hard");
    expect(assess("ok", sampleAt(50, { pids: 850 }), config).level).toBe("soft");
    expect(assess("ok", sampleAt(50, { pids: 950 }), config).level).toBe("hard");
  });

  it("blocks heavy work on a large working set only while tasks stall, or once it nears the limit itself", () => {
    // Past the hard mark with no stalls: new agents wait, heavy commands still fit-check.
    expect(assess("ok", sampleAt(92), config)).toMatchObject({ level: "soft", stalled: false });
    expect(assess("ok", sampleAt(92, { some: 5 }), config).level).toBe("hard");
    // The ceiling (halfway from 90 to 100): nothing left to reclaim, stalls or not.
    expect(assess("ok", sampleAt(95), config).level).toBe("hard");
    expect(assess("hard", sampleAt(91), config).level).toBe("hard");
    expect(assess("hard", sampleAt(89), config).level).toBe("soft");
    // Stalls at the soft PSI mark tell the broker to hold new heavy commands even when memory looks fine.
    expect(assess("ok", sampleAt(20, { some: 25, full: 2 }), config)).toMatchObject({ level: "soft", stalled: true, reasons: ["memory pressure 25% stalled (2% fully)"] });
  });
});

describe("free disk space", () => {
  const disk = (freeGb: number, totalGb = 581, path = "/srv/repo") => ({ paths: [path], freeBytes: freeGb * GB, totalBytes: totalGb * GB });

  it("floors at minFreeGB or minFreePercent of the filesystem, whichever is larger", () => {
    expect(diskFloor(581 * GB, config.disk)).toBe(20 * GB);
    expect(diskFloor(2000 * GB, config.disk)).toBe(60 * GB);
  });

  it("is soft under the floor, hard under half of it, and clears each only with a quarter to spare", () => {
    // 581 GB: the floor is 20 GB (3% would be 17.4), hard under 10 GB.
    expect(assessDisk("ok", [disk(300)], config.disk).level).toBe("ok");
    expect(assessDisk("ok", [disk(18)], config.disk)).toMatchObject({ level: "soft", reasons: ["disk 18 GB free of 581 GB on /srv/repo (floor 20 GB)"] });
    expect(assessDisk("soft", [disk(9)], config.disk).level).toBe("hard");
    expect(assessDisk("hard", [disk(11)], config.disk).level).toBe("hard");
    expect(assessDisk("hard", [disk(13)], config.disk).level).toBe("soft");
    expect(assessDisk("soft", [disk(23)], config.disk).level).toBe("soft");
    expect(assessDisk("soft", [disk(26)], config.disk)).toMatchObject({ level: "ok", reasons: [] });
    expect(assessDisk("ok", [], config.disk).level).toBe("ok");
  });

  it("judges the filesystem with the least room, each against its own floor", () => {
    const result = assessDisk("ok", [disk(300), disk(15, 100, "/mnt/scratch")], config.disk);
    expect(result.level).toBe("soft");
    expect(result.tightest).toMatchObject({ paths: ["/mnt/scratch"], floorBytes: 20 * GB });
  });

  it("samples each filesystem once, by device, with the paths on it", async () => {
    const devices: Record<string, { device: number; freeBytes: number; totalBytes: number }> = {
      "/srv/repo": { device: 1, freeBytes: 300 * GB, totalBytes: 581 * GB },
      "/srv/repo/.octoswarm/worktrees/run": { device: 1, freeBytes: 300 * GB, totalBytes: 581 * GB },
      "/mnt/nvme/cache": { device: 2, freeBytes: 50 * GB, totalBytes: 800 * GB },
    };
    const host = { ...fakeHost(sliceFiles(40)), disk: (path: string) => devices[path] };
    const sample = await sampleResources(host, 0, ["/srv/repo", "/srv/repo/.octoswarm/worktrees/run", "/mnt/nvme/cache", "/unreadable"]);
    expect(sample.disk).toEqual([
      { paths: ["/srv/repo", "/srv/repo/.octoswarm/worktrees/run"], freeBytes: 300 * GB, totalBytes: 581 * GB },
      { paths: ["/mnt/nvme/cache"], freeBytes: 50 * GB, totalBytes: 800 * GB },
    ]);
    expect((await sampleResources(fakeHost(sliceFiles(40)), 0, ["/srv/repo"])).disk).toBeUndefined();
  });

  it("reads a path that does not exist yet from its nearest existing ancestor", () => {
    const dir = tempDir("octo-disk-");
    const read = nodeHost.disk!(join(dir, "worktrees", "not-yet"));
    expect(read).toMatchObject({ device: nodeHost.disk!(dir)!.device });
    expect(read!.totalBytes).toBeGreaterThan(0);
    expect(read!.freeBytes).toBeGreaterThan(0);
  });
});

describe("heavy-command slots", () => {
  const budget = (usedGb: number, level: HeavyBudget["level"] = "ok"): (() => HeavyBudget) => () => ({ level, usedBytes: usedGb * GB, softBytes: 80 * GB });

  it("grants the first always, more while their expected peaks fit under the soft mark, first come first served", () => {
    let used = 70;
    const slots = new HeavySlots(4 * GB, () => budget(used)());
    expect(slots.request("a", "blender").grant).toBeDefined();
    // 70 used + 4 reserved for a's growth + 4 for b's = 78 <= 80.
    expect(slots.request("b", "blender").grant).toBeDefined();
    expect(slots.request("c", "blender").grant).toBeUndefined();
    expect(slots.request("d", "ffmpeg").grant).toBeUndefined();
    used = 60;
    slots.pump();
    expect(slots.request("c", "blender").grant).toBeDefined();
    expect(slots.request("d", "ffmpeg").grant).toBeDefined();
    expect(slots.snapshot().running).toBe(4);
  });

  it("holds every new heavy command at the hard mark, even with none running", () => {
    const slots = new HeavySlots(GB, budget(10, "hard"));
    expect(slots.request("a", "godot").grant).toBeUndefined();
  });

  it("starts no more heavy commands while tasks stall on memory, even when they fit", () => {
    let stalled = true;
    const slots = new HeavySlots(GB, () => ({ level: "soft", usedBytes: 10 * GB, softBytes: 80 * GB, stalled }));
    expect(slots.request("a", "godot").grant).toBeDefined();
    expect(slots.request("b", "godot").grant).toBeUndefined();
    stalled = false;
    slots.pump();
    expect(slots.snapshot()).toMatchObject({ running: 2, waiting: 0 });
  });

  it("runs one heavy command at a time while free disk space is under its floor", () => {
    let diskLow = true;
    const slots = new HeavySlots(GB, () => ({ level: "soft", usedBytes: 10 * GB, softBytes: 80 * GB, diskLow }));
    expect(slots.request("a", "godot").grant).toBeDefined();
    expect(slots.request("b", "godot").grant).toBeUndefined();
    diskLow = false;
    slots.pump();
    expect(slots.snapshot()).toMatchObject({ running: 2, waiting: 0 });
  });

  it("holds checks past maxGates without blocking the agents' commands queued behind them", () => {
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 10 * GB, softBytes: 80 * GB, maxGates: 2 }));
    const first = slots.request("gate:1", "merge check", { gate: true }).grant!;
    expect(slots.request("gate:2", "merge check", { gate: true }).grant).toBeDefined();
    expect(slots.request("gate:3", "merge check", { gate: true }).grant).toBeUndefined();
    expect(slots.request("shim:7", "godot", { pid: 7 }).grant).toBeDefined();
    expect(slots.snapshot()).toMatchObject({ running: 3, waiting: 1 });
    slots.release(first.id);
    expect(slots.request("gate:3", "merge check", { gate: true }).grant).toBeDefined();
  });

  it("hands slots to ranked checks first, lowest rank first, then in arrival order", () => {
    let level: HeavyBudget["level"] = "hard";
    const slots = new HeavySlots(GB, () => ({ level, usedBytes: 10 * GB, softBytes: 80 * GB, maxGates: 2 }));
    slots.request("shim:1", "godot", { pid: 1 });
    slots.request("gate:late", "merge check", { gate: true });
    slots.request("gate:p5", "merge check", { gate: true, rank: 5 });
    slots.request("gate:p0", "merge check", { gate: true, rank: 0 });
    level = "ok";
    slots.pump();
    // Two checks may run: the two ranked ones; the agent's command, then the unranked check, follow in arrival order.
    expect(slots.snapshot().holders).toHaveLength(3);
    expect(slots.request("gate:p0", "merge check").grant).toBeDefined();
    expect(slots.request("gate:p5", "merge check").grant).toBeDefined();
    expect(slots.request("shim:1", "godot").grant).toBeDefined();
    expect(slots.request("gate:late", "merge check").grant).toBeUndefined();
  });

  it("reads a check's rank when it hands out a slot, so a revised priority list reorders checks already waiting", () => {
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 10 * GB, softBytes: 80 * GB, maxGates: 1 }));
    let priority = ["leaf", "unblocker"];
    const rank = (task: string) => () => {
      const index = priority.indexOf(task);
      return index >= 0 ? index : undefined;
    };
    const running = slots.request("gate:running", "merge check", { gate: true, rank: 0 }).grant!;
    slots.request("gate:leaf", "merge check", { gate: true, rank: rank("leaf") });
    slots.request("gate:unblocker", "merge check", { gate: true, rank: rank("unblocker") });
    slots.request("gate:dropped", "merge check", { gate: true, rank: rank("dropped") });
    priority = ["unblocker", "leaf"];
    slots.release(running.id);
    expect(slots.request("gate:unblocker", "merge check").grant).toBeDefined();
    expect(slots.request("gate:leaf", "merge check").grant).toBeUndefined();
    expect(slots.request("gate:dropped", "merge check").grant).toBeUndefined();
  });

  it("defaults maxGates to a quarter of the cores, at least 2; 0 lifts the limit", () => {
    expect(gateFloor(undefined, 56)).toBe(14);
    expect(gateFloor(undefined, 4)).toBe(2);
    expect(new GateLimit({ maxGates: 6, gateCpuPercent: 85, gateStepSeconds: 60 }).current(56)).toBe(6);
    expect(new GateLimit({ maxGates: 0, gateCpuPercent: 85, gateStepSeconds: 60 }).current(56)).toBe(0);
  });

  it("learns per-command peaks from what ran, and frees the slots of shims that died", () => {
    const slots = new HeavySlots(2 * GB, budget(10));
    const holder = slots.request("shim:1", "blender", { pid: 101 }).grant!;
    slots.observe(() => ({ bytes: 3 * GB, pids: [101, 102] }), () => true);
    expect(slots.snapshot().holders[0]?.rssBytes).toBe(3 * GB);
    slots.release(holder.id);
    expect(slots.estimate("blender")).toBe(3 * GB);
    expect(slots.estimate("godot")).toBe(2 * GB);

    slots.request("shim:2", "blender", { pid: 201 });
    slots.observe(() => undefined, () => false);
    expect(slots.snapshot().running).toBe(0);
  });

  it("estimates from a high percentile of the last few peaks, so one outlier fades and a new pattern shows within a few runs", () => {
    expect(peakEstimate([])).toBeUndefined();
    expect(peakEstimate([3 * GB])).toBe(3 * GB);
    expect(peakEstimate([GB, 10 * GB, GB, GB, GB, GB])).toBe(GB);
    const slots = new HeavySlots(2 * GB, budget(10));
    const run = (bytes: number) => {
      const holder = slots.request(`shim:${bytes}:${Math.random()}`, "godot", { pid: 1 }).grant!;
      slots.observe(() => ({ bytes, pids: [1] }), () => true);
      slots.release(holder.id);
    };
    for (let index = 0; index < 6; index++) run(10 * GB);
    expect(slots.estimate("godot")).toBe(10 * GB);
    for (let index = 0; index < 5; index++) run(GB);
    expect(slots.estimate("godot")).toBe(GB);
    run(12 * GB);
    expect(slots.estimate("godot")).toBe(GB);
  });

  it("learns a check's peak from the commands it attaches under its identity, so a changed command starts from the default", () => {
    const slots = new HeavySlots(2 * GB, budget(10));
    const old = slots.request("gate:1", "merge check", { gate: true, estimateKey: "merge check: heavy #aaaa" }).grant!;
    slots.attach(old.id, 501);
    slots.observe(() => ({ bytes: 9 * GB, pids: [501, 502] }), () => true);
    // Between its commands a check's slot stays held: it is released by its caller.
    slots.observe(() => undefined, () => false);
    expect(slots.snapshot().running).toBe(1);
    slots.release(old.id);
    expect(slots.estimate("merge check: heavy #aaaa")).toBe(9 * GB);
    expect(slots.estimate("merge check: fast #bbbb")).toBe(2 * GB);
    expect(slots.estimate("merge check")).toBe(2 * GB);
    const fast = slots.request("gate:2", "merge check", { gate: true, estimateKey: "merge check: fast #bbbb" }).grant!;
    expect(slots.snapshot().estimates).toEqual({ "merge check: heavy #aaaa": 9 * GB, "merge check: fast #bbbb": 2 * GB });
    slots.attach(fast.id, 601);
    slots.observe(() => ({ bytes: GB / 2, pids: [601] }), () => true);
    slots.release(fast.id);
    expect(slots.estimate("merge check: fast #bbbb")).toBe(GB / 2);
  });

  it("guarantees minGates checks while the memory they use is really free, whatever others may still grow into", () => {
    const tight: HeavyBudget = { level: "ok", usedBytes: 40 * GB, softBytes: 80 * GB, maxGates: 20, minGates: 3 };
    let budgetNow = tight;
    const learned = (peakGb: number) => {
      const slots = new HeavySlots(4 * GB, () => budgetNow);
      const learn = slots.request("learn", "godot", { pid: 1 }).grant!;
      slots.observe(() => ({ bytes: peakGb * GB, pids: [1] }), () => true);
      slots.release(learn.id);
      return slots;
    };
    const slots = learned(12);
    for (let index = 0; index < 3; index++) expect(slots.request(`shim:${index}`, "godot", { pid: 100 + index }).grant).toBeDefined();
    // The working set grew: 50 used + 36 the agents' commands may still grow into + 4 leaves no room by estimate.
    budgetNow = { ...tight, usedBytes: 50 * GB };
    slots.request("shim:late", "godot", { pid: 300 });
    for (let index = 0; index < 5; index++) slots.request(`gate:${index}`, "merge check", { gate: true });
    // The agent's command first in line waits; three checks start past it.
    expect(slots.gateCounts()).toEqual({ running: 3, waiting: 2 });
    expect(slots.request("shim:late", "godot").grant).toBeUndefined();
    expect(slots.request("gate:0", "merge check").grant).toBeDefined();
    expect(slots.request("gate:3", "merge check").grant).toBeUndefined();

    const checksStarted = (budget: HeavyBudget) => {
      budgetNow = budget;
      const other = learned(50);
      other.request("shim:big", "godot", { pid: 2 });
      for (let index = 0; index < 3; index++) other.request(`gate:${index}`, "merge check", { gate: true });
      return other.gateCounts().running;
    };
    expect(checksStarted(tight)).toBe(3);
    expect(checksStarted({ ...tight, usedBytes: 77 * GB })).toBe(0);
    expect(checksStarted({ ...tight, level: "soft" })).toBe(0);
    expect(checksStarted({ ...tight, stalled: true })).toBe(0);
    expect(checksStarted({ ...tight, diskLow: true })).toBe(0);
    expect(checksStarted({ ...tight, maxGates: 2 })).toBe(2);
    expect(checksStarted({ ...tight, minGates: undefined })).toBe(0);
  });

  it("starts a waiting promotion before agents' heavy commands that queued ahead of it", () => {
    const slots = new HeavySlots(30 * GB, budget(55));
    const godot = slots.request("shim:import", "godot", { pid: 1 }).grant!;
    slots.request("shim:export", "godot", { pid: 2 });
    slots.request("gate:merge", "merge check", { gate: true, rank: 0 });
    slots.request("gate:promote", "integration check", { gate: true, lane: "integration", critical: "promotion" });
    slots.request("shim:late", "godot", { pid: 3 });
    // 55 GB in use + its ~30 GB is over the 80 GB soft mark: nothing starts while the import runs.
    expect(slots.snapshot()).toMatchObject({ running: 1, waiting: 4 });
    slots.release(godot.id);
    expect(slots.request("gate:promote", "integration check").grant).toBeDefined();
    expect(slots.request("shim:export", "godot").grant).toBeUndefined();
    expect(slots.request("gate:merge", "merge check").grant).toBeUndefined();
  });

  it("admits a promotion, integration or completion check whenever its own memory fits, past blocked agents' commands and without minGates", () => {
    const started = (budgetNow: HeavyBudget, owner: Parameters<HeavySlots["request"]>[2]) => {
      const slots = new HeavySlots(30 * GB, () => budgetNow);
      slots.request("shim:import", "godot", { pid: 1 });
      slots.request("shim:export", "godot", { pid: 2 });
      if (budgetNow.maxGates) slots.request("gate:running", "merge check", { gate: true });
      const grant = slots.request("gate:critical", "check", { gate: true, ...owner }).grant !== undefined;
      expect(slots.request("shim:export", "godot").grant).toBeUndefined();
      return grant;
    };
    // 40 GB in use + 30 the import may still grow into + 30 for the export is over the soft mark; 40 + 30 for the check is not.
    const tight: HeavyBudget = { level: "ok", usedBytes: 40 * GB, softBytes: 80 * GB };
    const promotion = { lane: "integration" as const, critical: "promotion" as const };
    expect(started(tight, promotion)).toBe(true);
    expect(started(tight, { lane: "integration", critical: "integration" })).toBe(true);
    expect(started({ ...tight, level: "soft" }, promotion)).toBe(true);
    // A completion check is not held by maxGates either.
    expect(started({ ...tight, maxGates: 1 }, { critical: "completion" })).toBe(true);
    expect(started(tight, { lane: "integration" })).toBe(false);
    expect(started(tight, {})).toBe(false);
    expect(started({ ...tight, usedBytes: 51 * GB }, promotion)).toBe(false);
    expect(started({ ...tight, level: "hard" }, promotion)).toBe(false);
    expect(started({ ...tight, stalled: true }, promotion)).toBe(false);
    expect(started({ ...tight, diskLow: true }, promotion)).toBe(false);
  });

  it("holds agents' heavy commands back while a promotion starves for memory, and lets them go once it starts", () => {
    const MIN = 60_000;
    let budgetNow: HeavyBudget = { level: "ok", usedBytes: 20 * GB, softBytes: 80 * GB };
    const slots = new HeavySlots(30 * GB, () => budgetNow, 60 * MIN, 10 * MIN);
    // The last promotion still holds the integration lane; the next waits for it.
    const previous = slots.request("gate:previous", "integration check", { gate: true, lane: "integration", critical: "promotion" }).grant!;
    slots.request("gate:next", "integration check", { gate: true, lane: "integration", critical: "promotion" });
    const t0 = Date.now();
    expect(slots.checkStarvation(t0)).toEqual({});
    // Agents' commands keep starting past it while there is room, until memory is past the soft mark.
    const first = slots.request("shim:1", "godot", { pid: 1 }).grant!;
    expect(first).toBeDefined();
    budgetNow = { ...budgetNow, usedBytes: 60 * GB };
    expect(slots.checkStarvation(t0 + MIN)).toEqual({});
    expect(slots.checkStarvation(t0 + 10 * MIN)).toEqual({});
    expect(slots.agentsHeld()).toBe(false);
    const { paused } = slots.checkStarvation(t0 + 11 * MIN);
    expect(paused).toMatchObject({ gate: "promotion", usedBytes: 60 * GB, softBytes: 80 * GB, estimateBytes: 30 * GB, agentCommandsRunning: 1, agentCommandsWaiting: 0 });
    expect(slots.agentsHeld()).toBe(true);
    // Room for an agent's command by estimate, but it waits; nothing running is stopped.
    budgetNow = { ...budgetNow, usedBytes: 10 * GB };
    expect(slots.request("shim:2", "godot", { pid: 2 }).grant).toBeUndefined();
    expect(slots.snapshot().holders.map((holder) => holder.name)).toEqual(["integration check", "godot"]);
    expect(slots.checkStarvation(t0 + 12 * MIN)).toEqual({});

    slots.release(previous.id);
    expect(slots.request("gate:next", "integration check").grant).toBeDefined();
    expect(slots.agentsHeld()).toBe(false);
    // Now it waits for memory only: the promotion and the first command may still grow 60 GB.
    expect(slots.request("shim:2", "godot").grant).toBeUndefined();
    slots.release(first.id);
    expect(slots.request("shim:2", "godot").grant).toBeDefined();
    expect(slots.checkStarvation(t0 + 13 * MIN).resumed).toMatchObject({ gate: "promotion", agentCommandsRunning: 1, agentCommandsWaiting: 1 });
    expect(slots.checkStarvation(t0 + 14 * MIN)).toEqual({});
  });

  it("never holds agents back with starvedGateMinutes 0, or for checks that are not critical", () => {
    const busy: HeavyBudget = { level: "ok", usedBytes: 60 * GB, softBytes: 80 * GB };
    const off = new HeavySlots(30 * GB, () => busy, 60_000, 0);
    off.request("gate:previous", "integration check", { gate: true, lane: "integration", critical: "promotion" });
    off.request("gate:next", "integration check", { gate: true, lane: "integration", critical: "promotion" });
    off.checkStarvation(Date.now());
    expect(off.checkStarvation(Date.now() + 3_600_000)).toEqual({});
    const plain = new HeavySlots(30 * GB, () => busy, 60_000, 60_000);
    plain.request("shim:1", "godot", { pid: 1 });
    plain.request("gate:merge", "merge check", { gate: true });
    plain.checkStarvation(Date.now());
    expect(plain.checkStarvation(Date.now() + 3_600_000)).toEqual({});
    expect(plain.agentsHeld()).toBe(false);
  });

  it("long-polls until a slot frees, and gives up its wait (keeping its place) at the timeout", async () => {
    const slots = new HeavySlots(GB, budget(10));
    const first = slots.request("a", "godot").grant!;
    slots.request("x", "godot");
    const slow = new HeavySlots(GB, budget(79));
    slow.request("held", "godot");
    expect(await slow.acquire("late", "godot", {}, 20)).toBeUndefined();
    expect(slow.snapshot().waiting).toBe(1);
    const waiting = slots.acquire("x", "godot", {}, 5_000);
    slots.release(first.id);
    expect((await waiting)?.key).toBe("x");
  });

  it("keeps a ticket's place while its shim is away, skips it meanwhile, and resumes it on retry", () => {
    let level: HeavyBudget["level"] = "hard";
    const slots = new HeavySlots(GB, () => ({ level, usedBytes: 10 * GB, softBytes: 80 * GB }), 60_000);
    slots.request("ticket:a1:godot:1", "godot", { pid: 11, ticket: true });
    slots.request("shim:12", "blender", { pid: 12 });
    slots.request("ticket:a3:godot:3", "godot", { pid: 13, ticket: true });
    expect(slots.park("ticket:a1:godot:1").waiter).toBeDefined();
    // A shim without a ticket that gives up leaves the line.
    slots.park("shim:12");
    // A ticket's shim killed by its tool call's timeout is parked, not dropped.
    slots.observe(() => undefined, (pid) => pid !== 13);
    expect(slots.snapshot().queue).toEqual([
      expect.objectContaining({ name: "godot", parked: true }),
      expect.objectContaining({ name: "godot", parked: true }),
    ]);
    expect(slots.queuedText("ticket:a1:godot:1", 200, 200)).toMatch(/^queued: godot did not run \(exit code 75\) after waiting 200 s for memory\. Position 1 of 2, no estimate yet; 0 heavy commands running\. Your place is kept for 1 minute: run the same command again/);

    // Slots go to whoever is present; the parked ticket keeps position 1 for when it is back.
    level = "ok";
    slots.request("shim:14", "ffmpeg", { pid: 14 });
    expect(slots.snapshot().running).toBe(1);
    expect(slots.snapshot().queue.map((item) => item.name)).toEqual(["godot", "godot"]);
    const back = slots.request("ticket:a1:godot:1", "godot", { pid: 21, ticket: true });
    expect(back.grant?.pid).toBe(21);
    expect(slots.claimant("ticket:a1:godot:1")).toBe(21);
  });

  it("drops a parked place after its hold time, and estimates the wait from measured run times", () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const slots = new HeavySlots(GB, budget(79), 60_000);
      const first = slots.request("a", "godot", { pid: 1 }).grant!;
      clock.mockReturnValue(now + 120_000);
      slots.release(first.id);
      const second = slots.request("b", "godot", { pid: 2 }).grant!;
      slots.request("ticket:x:godot:9", "godot", { pid: 3, ticket: true });
      slots.request("ticket:y:godot:9", "godot", { pid: 4, ticket: true });
      clock.mockReturnValue(now + 150_000);
      // b has ~90 s of a typical 120 s run left, then x runs for 120 s before y starts.
      expect(slots.waitEstimateMs("ticket:x:godot:9")).toBe(90_000);
      expect(slots.waitEstimateMs("ticket:y:godot:9")).toBe(210_000);
      expect(slots.queuedText("ticket:y:godot:9", 200, 200)).toContain("Position 2 of 2, about 4 min to go; 1 heavy command running (godot ~1.0 GB).");
      slots.park("ticket:x:godot:9");
      clock.mockReturnValue(now + 150_000 + 60_001);
      slots.release(second.id);
      expect(slots.snapshot().queue).toEqual([]);
      expect(slots.snapshot().running).toBe(1);
    } finally {
      clock.mockRestore();
    }
  });
});

describe("resources config", () => {
  it("accepts a boolean or partial settings and rejects contradictions", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { resources: false }).resources.enabled).toBe(false);
    const tuned = mergeConfig(DEFAULT_CONFIG, { resources: { enabled: true, softPercent: 75, heavy: { commands: ["blender", "ffmpeg"], defaultEstimateMB: 3072 } } }).resources;
    expect(tuned).toMatchObject({ enabled: true, softPercent: 75, hardPercent: 90, resumePercent: 72, heavy: { commands: ["blender", "ffmpeg"], defaultEstimateMB: 3072, gates: true } });
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { softPercent: 70 } })).toThrow(/resumePercent must be below softPercent/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { hardPercent: 120 } })).toThrow(/percentage/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { budgetGb: 10 } })).toThrow(/not a setting/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { commands: ["rm -rf"] } } })).toThrow(/executable names/);
    expect(DEFAULT_CONFIG.resources.heavy.maxGates).toBeUndefined();
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxGates: 6 } } }).resources.heavy.maxGates).toBe(6);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxGates: -1 } } })).toThrow(/maxGates/);
  });

  it("watches free disk space by default, and takes a boolean or partial disk settings", () => {
    expect(DEFAULT_CONFIG.resources.disk).toEqual({ enabled: true, minFreeGB: 5, minFreePercent: 2, paths: [] });
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { disk: false } }).resources.disk.enabled).toBe(false);
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { disk: { minFreeGB: 50, paths: ["/mnt/cache"] } } }).resources.disk).toEqual({ enabled: true, minFreeGB: 50, minFreePercent: 2, paths: ["/mnt/cache"] });
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { disk: { minFreePercent: 150 } } })).toThrow(/percentage/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { disk: { floorGB: 5 } } })).toThrow(/not a setting/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { disk: { paths: [""] } } })).toThrow(/list of paths/);
  });
});

describe("resource service", () => {
  function service(files: Record<string, string>, host: Partial<ResourceHost> = {}) {
    const dir = tempDir("octo-res-");
    const log = new EventLog(join(dir, "events.jsonl"));
    const state = createRunState();
    log.subscribe((event) => applyEvent(state, event));
    const resources = new ResourceService(config, log, join(dir, "heavy"), { ...fakeHost(files), ...host });
    resources.counts = () => ({ runningAgents: 27, queuedTasks: 1, queuedSpawns: 2 });
    return { resources, log, state, dir };
  }

  it("pauses admission near the limit, says so to agents and the planner, and resumes below the resume mark", async () => {
    const files = sliceFiles(40);
    const { resources, state, dir } = service(files);
    const levels: string[] = [];
    resources.onLevel = (_previous, level) => levels.push(level);
    await resources.tick();
    expect(resources.level).toBe("ok");
    expect(resources.admits(27)).toBe(true);
    expect(resources.warning()).toBeUndefined();

    files["/sys/fs/cgroup/octo.slice/memory.current"] = `${51 * GB}\n`;
    await resources.tick();
    expect(resources.level).toBe("soft");
    expect(resources.admits(27)).toBe(false);
    expect(resources.admits(0)).toBe(true);
    expect(resources.warning()).toBe("Machine at 84% memory (48/57 GB), 2,900 of 240,000 processes; new spawns are queued until usage drops. Prefer finishing your current work or doing it sequentially.");
    expect(resources.headroom()).toMatchObject({ memory: "48 of 57 GB (84%)", processes: "2,900 of 240,000 processes", runningAgents: 27, queuedSpawns: 2, admission: "paused" });
    expect(resources.plannerNote()).toContain("Admission: paused (soft)");

    const calm = files["/sys/fs/cgroup/octo.slice/memory.pressure"]!;
    files["/sys/fs/cgroup/octo.slice/memory.current"] = `${55 * GB}\n`;
    files["/sys/fs/cgroup/octo.slice/memory.pressure"] = "some avg10=6.00 avg60=2.00 avg300=0.50 total=200\nfull avg10=1.00 avg60=0.50 avg300=0.10 total=60\n";
    await resources.tick();
    expect(resources.level).toBe("hard");
    expect(resources.admits(0)).toBe(false);

    files["/sys/fs/cgroup/octo.slice/memory.current"] = `${30 * GB}\n`;
    files["/sys/fs/cgroup/octo.slice/memory.pressure"] = calm;
    await resources.tick();
    expect(resources.level).toBe("ok");
    expect(levels).toEqual(["soft", "hard", "ok"]);
    expect(state.resources?.admissions.map((change) => [change.previous, change.level, change.paused])).toEqual([
      ["ok", "soft", true],
      ["soft", "hard", true],
      ["hard", "ok", false],
    ]);
    expect(state.resources?.latest?.memory.limitBytes).toBe(57 * GB);
    expect(readEvents(join(dir, "events.jsonl")).filter((event) => event.type === "resource_status").length).toBeGreaterThan(0);
  });

  /** octo.slice on the GHOSTLINE box: MemoryMax 61.2 GB, MemoryHigh 58 GB, 32 cores. */
  const ghostline = (stat: string, current: number, pressure: string) =>
    sliceFiles(0, {
      "/sys/fs/cgroup/octo.slice/memory.max": "61203283968\n",
      "/sys/fs/cgroup/octo.slice/memory.high": "57982058496\n",
      "/sys/fs/cgroup/octo.slice/memory.current": `${current}\n`,
      "/sys/fs/cgroup/octo.slice/memory.stat": stat,
      "/sys/fs/cgroup/octo.slice/memory.pressure": pressure,
    });

  it("GHOSTLINE 07:50Z: 37.5 GB of active file cache is not memory in use, so the 79 queued heavy commands start", async () => {
    const files = ghostline(
      "anon 10700000000\nactive_file 37500000000\ninactive_file 8300000000\n",
      57_700_000_000,
      "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n",
    );
    const { resources, state } = service(files, { load1: () => 0.5 });
    // The old formula (memory.current - inactive_file) read 49.4 of 61.2 GB, 81%: soft, nothing fit.
    resources.level = "soft";
    await resources.tick();
    expect(state.resources?.latest?.memory).toMatchObject({ usedBytes: 11_900_000_000, currentBytes: 57_700_000_000, limitBytes: 61_203_283_968 });
    expect(resources.level).toBe("ok");
    expect(resources.headroom()).toMatchObject({ memory: "11 of 57 GB (19%)", cpu: "load 0.5 on 30 cores (quota)", admission: "open" });

    // 2 running and 79 waiting, each expected to peak at the 2 GB default: as many start as fit
    // under the soft mark (80% of 61.2 GB = 49.0 GB): 11.9 + 17 x 2.15 = 48.4 GB.
    const heavy = resources.heavy!;
    for (let index = 0; index < 81; index++) heavy.request(`k${index}`, "godot");
    expect(heavy.snapshot()).toMatchObject({ running: 17, waiting: 64 });
  });

  it("GHOSTLINE 08:00Z: real stalls hold heavy commands although the working set is small", async () => {
    const stat = "anon 10373545984\nshmem 4617904128\nfile_dirty 1206906880\nfile_writeback 0\nactive_file 28108693504\ninactive_file 13775683584\nslab_reclaimable 706667592\nslab_unreclaimable 60042168\n";
    const files = ghostline(stat, 57_978_003_456, "some avg10=28.04 avg60=15.03 avg300=4.87 total=93082053\nfull avg10=26.63 avg60=12.87 avg300=3.75 total=77150609\n");
    const { resources, state } = service(files);
    await resources.tick();
    // anon + shmem + kernel - reclaimable slab + dirty: 16.6 GB, 27% of the limit.
    expect(state.resources?.latest?.memory.usedBytes).toBe(16_593_865_656);
    expect(resources.level).toBe("hard");
    const heavy = resources.heavy!;
    for (let index = 0; index < 5; index++) heavy.request(`k${index}`, "godot");
    expect(heavy.snapshot()).toMatchObject({ running: 0, waiting: 5 });

    // Stalls ease to the soft PSI mark: one heavy command runs, the rest wait for the stalls to clear.
    files["/sys/fs/cgroup/octo.slice/memory.pressure"] = "some avg10=22.00 avg60=15.00 avg300=4.87 total=93082053\nfull avg10=1.50 avg60=12.87 avg300=3.75 total=77150609\n";
    await resources.tick();
    heavy.pump();
    expect(resources.level).toBe("soft");
    expect(heavy.snapshot()).toMatchObject({ running: 1, waiting: 4 });
    files["/sys/fs/cgroup/octo.slice/memory.pressure"] = "some avg10=0.50 avg60=5.00 avg300=4.00 total=93082053\nfull avg10=0.20 avg60=3.00 avg300=3.00 total=77150609\n";
    await resources.tick();
    heavy.pump();
    expect(resources.level).toBe("ok");
    expect(heavy.snapshot()).toMatchObject({ running: 5, waiting: 0 });
  });

  it("a genuinely full working set (anon) is soft without stalls and hard with them", async () => {
    const calm = "some avg10=0.00 avg60=0.00 avg300=0.00 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=1\n";
    const files = ghostline("anon 50000000000\nactive_file 5000000000\ninactive_file 2700000000\n", 57_700_000_000, calm);
    const { resources } = service(files);
    await resources.tick();
    expect(resources.level).toBe("soft");
    files["/sys/fs/cgroup/octo.slice/memory.stat"] = "anon 56000000000\nactive_file 1000000000\ninactive_file 700000000\n";
    await resources.tick();
    expect(resources.level).toBe("soft");
    files["/sys/fs/cgroup/octo.slice/memory.pressure"] = "some avg10=8.00 avg60=2.00 avg300=0.50 total=2\nfull avg10=3.00 avg60=1.00 avg300=0.10 total=2\n";
    await resources.tick();
    expect(resources.level).toBe("hard");
  });

  it("a filling disk queues new agents, then heavy commands, with memory fine, and lets them go once space is back", async () => {
    // A 581 GB root disk holding the repository, worktrees and run directory: floor 20 GB, hard under 10 GB.
    let free = 300 * GB;
    const { resources, state } = service(sliceFiles(20), { disk: () => ({ device: 1, freeBytes: free, totalBytes: 581 * GB }) });
    resources.diskPaths = ["/srv/repo", "/srv/repo/.octoswarm/worktrees/run", "/srv/repo/.octoswarm/runs/run"];
    const levels: string[] = [];
    resources.onLevel = (_previous, level, reason) => levels.push(`${level}: ${reason}`);
    await resources.tick();
    expect(resources.level).toBe("ok");
    expect(resources.headroom()).toMatchObject({ disk: "300 GB free of 581 GB (52%) on /srv/repo", admission: "open" });
    expect(state.resources?.latest?.disk).toEqual([{ path: "/srv/repo", freeBytes: 300 * GB, totalBytes: 581 * GB, floorBytes: 20 * GB }]);

    free = 18 * GB;
    await resources.tick();
    expect(resources.level).toBe("soft");
    expect(resources.admits(27)).toBe(false);
    expect(resources.warning()).toBe(
      "Machine at 30% memory (17/57 GB), 2,900 of 240,000 processes, disk 18 GB free of 581 GB on /srv/repo (floor 20 GB); new spawns are queued until usage drops. Prefer finishing your current work or doing it sequentially. Delete build outputs, exports and caches you no longer need to free disk space.",
    );
    expect(resources.plannerNote()).toContain("paused (soft): new workers and spawns wait until 25 GB of disk are free on /srv/repo");
    expect(resources.plannerNote()).toContain("- Disk-bound:");
    expect(resources.plannerNote()).not.toContain("- Memory-bound:");
    const heavy = resources.heavy!;
    const first = heavy.request("k0", "godot").grant!;
    heavy.request("k1", "godot");
    expect(heavy.snapshot()).toMatchObject({ running: 1, waiting: 1 });

    free = 8 * GB;
    await resources.tick();
    expect(resources.level).toBe("hard");
    expect(resources.memoryLevel).toBe("ok");
    expect(resources.admits(0)).toBe(false);
    heavy.release(first.id);
    expect(heavy.snapshot()).toMatchObject({ running: 0, waiting: 1 });

    free = 40 * GB;
    await resources.tick();
    heavy.pump();
    expect(resources.level).toBe("ok");
    expect(heavy.snapshot()).toMatchObject({ running: 1, waiting: 0 });
    expect(levels).toEqual([
      "soft: disk 18 GB free of 581 GB on /srv/repo (floor 20 GB)",
      "hard: disk 8.0 GB free of 581 GB on /srv/repo (floor 20 GB)",
      "ok: machine at 30% memory (17/57 GB), disk 40 GB free of 581 GB on /srv/repo (floor 20 GB)",
    ]);
  });

  it("admits more merge checks on each sample while the CPU has room, takes reloaded settings at once, and logs the limit", async () => {
    const dir = tempDir("octo-res-");
    const log = new EventLog(join(dir, "events.jsonl"));
    const state = createRunState();
    log.subscribe((event) => applyEvent(state, event));
    let load = 4;
    const heavy = { ...config.heavy, gateStepSeconds: 0, minGates: 2 };
    const resources = new ResourceService({ ...config, heavy }, log, join(dir, "heavy"), { ...fakeHost(sliceFiles(10)), load1: () => load });
    await resources.tick();
    const checks = [0, 1, 2, 3].map(() => resources.hold("merge check", () => new Promise<void>(() => undefined)));
    expect(checks).toHaveLength(4);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(resources.heavy!.gateCounts()).toEqual({ running: 2, waiting: 2 });
    await resources.tick();
    expect(resources.heavy!.gateCounts()).toEqual({ running: 3, waiting: 1 });
    load = 31;
    await resources.tick();
    expect(resources.heavy!.gateCounts()).toEqual({ running: 3, waiting: 1 });
    resources.configureGates({ ...heavy, maxGates: 4 });
    expect(resources.heavy!.gateCounts()).toEqual({ running: 4, waiting: 0 });
    expect(state.resources?.latest?.gates).toEqual({ running: 4, waiting: 0, limit: 4, auto: false });
    expect(resources.headroom().heavyCommands).toContain("merge checks: 4 running, 0 waiting, limit 4");
  });

  it("keeps minGates merge checks running when estimates alone would hold them, and learns each check under its identity", async () => {
    const dir = tempDir("octo-res-");
    const started = async (minGates: number | undefined) => {
      const heavy = { ...config.heavy, gateStepSeconds: 0, maxGates: 10, minGates, defaultEstimateMB: 20 * 1024 };
      const resources = new ResourceService({ ...config, heavy }, new EventLog(join(dir, `events-${minGates}.jsonl`)), join(dir, `heavy-${minGates}`), fakeHost(sliceFiles(10)));
      await resources.tick();
      const attaches: unknown[] = [];
      for (let index = 0; index < 4; index++) {
        void resources.hold("merge check", (attach) => (attaches.push(attach), new Promise<void>(() => undefined)), undefined, { estimateKey: `merge check: fast #${index % 2}` });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
      return { counts: resources.heavy!.gateCounts(), attaches, estimates: resources.heavy!.snapshot().estimates };
    };
    expect((await started(undefined)).counts).toEqual({ running: 1, waiting: 3 });
    const floor = await started(3);
    expect(floor.counts).toEqual({ running: 3, waiting: 1 });
    expect(floor.attaches.every((attach) => typeof attach === "function")).toBe(true);
    expect(Object.keys(floor.estimates).sort()).toEqual(["merge check: fast #0", "merge check: fast #1"]);
  });

  it("records promotion_starved when a promotion waits too long for memory, and again when it starts", async () => {
    const dir = tempDir("octo-res-");
    const log = new EventLog(join(dir, "events.jsonl"));
    const events: RunEvent[] = [];
    log.subscribe((event) => events.push(event));
    // 37 GB in use of 57 (soft mark 45.6 GB); a check is expected to need 20 GB.
    const heavy = { ...config.heavy, defaultEstimateMB: 20 * 1024, starvedGateMinutes: 0.0005 };
    const resources = new ResourceService({ ...config, heavy }, log, join(dir, "heavy"), fakeHost(sliceFiles(40)));
    await resources.tick();
    const godot = resources.heavy!.request("shim:import", "godot", { pid: process.pid }).grant!;
    let started = false;
    const promotion = resources.hold("integration check", async () => {
      started = true;
    }, undefined, { lane: "integration", critical: "promotion" });
    await resources.tick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await resources.tick();
    expect(started).toBe(false);
    expect(resources.heavy!.agentsHeld()).toBe(true);
    expect(resources.heavy!.request("shim:export", "godot", { pid: process.pid }).grant).toBeUndefined();
    const paused = events.find((event) => event.type === "promotion_starved");
    expect(paused).toMatchObject({ phase: "paused", gate: "promotion", name: "integration check", estimateBytes: 20 * GB, agentCommandsRunning: 1, agentCommandsWaiting: 0 });
    expect(paused).toMatchObject({ usedBytes: expect.any(Number), softBytes: expect.any(Number), limitBytes: expect.any(Number) });
    expect(runEventLines(paused!)[0]?.text).toMatch(/^the promotion check has waited 1 min for memory \(37 GB in use \+ ~20 GB it needs, soft mark 46 of 57 GB\): agents' heavy commands wait until it starts \(1 command still running, 0 waiting\)$/);

    resources.heavy!.release(godot.id);
    await promotion;
    expect(started).toBe(true);
    await resources.tick();
    const resumed = events.filter((event) => event.type === "promotion_starved").at(-1);
    expect(resumed).toMatchObject({ phase: "resumed", gate: "promotion" });
    expect(runEventLines(resumed!)[0]?.text).toMatch(/^the promotion check is no longer waiting for memory \(1 min\); agents' heavy commands start again/);
  });

  it("ignores disk when resources.disk is off", async () => {
    const dir = tempDir("octo-res-");
    const host = { ...fakeHost(sliceFiles(20)), disk: () => ({ device: 1, freeBytes: GB, totalBytes: 581 * GB }) };
    const resources = new ResourceService({ ...config, disk: { ...config.disk, enabled: false } }, new EventLog(join(dir, "events.jsonl")), join(dir, "heavy"), host);
    resources.diskPaths = ["/srv/repo"];
    await resources.tick();
    expect(resources.level).toBe("ok");
    expect(resources.headroom().disk).toBeUndefined();
  });

  it("records new OOM kills from memory.events and wakes waiters on level changes", async () => {
    const files = sliceFiles(40);
    const { resources, state } = service(files);
    await resources.tick();
    expect(state.resources?.oomKills ?? []).toHaveLength(0);
    files["/sys/fs/cgroup/octo.slice/memory.events"] = "oom 3\noom_kill 3\n";
    await resources.tick();
    expect(state.resources?.oomKills).toMatchObject([{ count: 2 }]);
    expect(resources.recentOomKill(60_000)).toBe(true);

    const change = resources.nextChange();
    files["/sys/fs/cgroup/octo.slice/memory.current"] = `${52 * GB}\n`;
    await resources.tick();
    await expect(change).resolves.toBeUndefined();
    const cancelled = new AbortController();
    const waiting = resources.nextChange(cancelled.signal);
    cancelled.abort();
    await expect(waiting).resolves.toBeUndefined();
  });

  it("folds an agent's OOM kill into its node so its next attempt can resume the session", () => {
    const state = createRunState();
    const event = (body: Record<string, unknown>, seq: number) => ({ seq, ts: new Date(seq * 1000).toISOString(), ...body }) as unknown as RunEvent;
    applyEvent(state, event({ type: "agent_spawned", agentId: "t-a1", role: "worker", backend: "claude-code", model: "m", title: "t", taskId: "t" }, 1));
    applyEvent(state, event({ type: "resource_oom_kill", count: 1, agentId: "t-a1" }, 2));
    expect(state.agents["t-a1"]?.oomKilled).toBe(true);
    expect(state.resources?.oomKills).toHaveLength(1);
  });
});

describe.skipIf(process.platform === "win32")("heavy-command shims", () => {
  async function hasCurl(): Promise<boolean> {
    try {
      await run("sh", ["-c", "command -v curl"]);
      return true;
    } catch {
      return false;
    }
  }

  it("run the real command through a slot, pass its arguments and exit code, and fail open without the endpoint", async () => {
    if (!(await hasCurl())) return;
    const dir = tempDir("octo-shim-");
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    const real = join(realDir, "fakeheavy");
    writeFileSync(real, '#!/bin/sh\necho "ran $* held=${OCTOSWARM_HEAVY_HELD:-}"\nexit 3\n');
    chmodSync(real, 0o755);
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 0, softBytes: 100 * GB }));
    const token = newToken();
    const released: (number | undefined)[] = [];
    const endpoint = await startHeavyEndpoint(slots, token, { waiting: () => "waiting", queued: () => "queued", released: (_holder, rc) => (released.push(rc), undefined), changed: () => undefined });
    const shims = installShims(join(dir, "heavy"), ["fakeheavy", "not-installed-anywhere"], `${realDir}:/usr/bin:/bin`, endpoint.url, token);
    expect(Object.keys(shims.installed)).toEqual(["fakeheavy"]);
    expect(shims.missing).toEqual(["not-installed-anywhere"]);
    expect(readFileSync(join(dir, "heavy", "header"), "utf8")).toContain("Authorization: Bearer");
    const env = { ...process.env, PATH: `${shims.binDir}:${realDir}:/usr/bin:/bin` };
    const result = await run("sh", ["-c", "fakeheavy one 'two words'; echo rc=$?"], { env });
    expect(result.stdout).toBe("ran one two words held=1\nrc=3\n");
    expect(released).toEqual([3]);
    expect(slots.snapshot().running).toBe(0);

    const wrapped = await run("sh", ["-c", `octoswarm-heavy ${real} via-wrapper; echo rc=$?`], { env });
    expect(wrapped.stdout).toBe("ran via-wrapper held=1\nrc=3\n");

    await endpoint.close();
    const open = await run("sh", ["-c", "fakeheavy offline; echo rc=$?"], { env });
    expect(open.stdout).toBe("ran offline held=\nrc=3\n");
    removeShims(join(dir, "heavy"));
    expect(existsSync(shims.binDir)).toBe(false);
  });

  it("stop waiting after the bounded wait with exit code 75, and a retry of the same command keeps its place", async () => {
    if (!(await hasCurl())) return;
    const dir = tempDir("octo-shim-");
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "fakeheavy"), '#!/bin/sh\necho "ran $*"\nexit 3\n');
    chmodSync(join(realDir, "fakeheavy"), 0o755);
    let level: HeavyBudget["level"] = "hard";
    const slots = new HeavySlots(GB, () => ({ level, usedBytes: 0, softBytes: 100 * GB }));
    const token = newToken();
    const endpoint = await startHeavyEndpoint(slots, token, {
      waiting: () => "waiting",
      queued: (key, waited) => slots.queuedText(key, waited, 1),
      released: () => undefined,
      changed: () => undefined,
    });
    try {
      const shims = installShims(join(dir, "heavy"), ["fakeheavy"], `${realDir}:/usr/bin:/bin`, endpoint.url, token, 1);
      const env = (agent: string) => ({ ...process.env, PATH: `${shims.binDir}:${realDir}:/usr/bin:/bin`, OCTOSWARM_AGENT_ID: agent });
      const started = Date.now();
      const first = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env: env("a1"), cwd: dir });
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(first.stdout).toMatch(/octoswarm: queued: fakeheavy did not run \(exit code 75\) after waiting [12] s for memory\. Position 1 of 1/);
      expect(first.stdout).toMatch(/rc=75\n$/);
      expect(first.stdout).not.toContain("ran");

      // Another agent queues behind it; a1's retry still finds position 1.
      const other = run("sh", ["-c", "fakeheavy other 2>/dev/null; echo rc=$?"], { env: { ...env("a2"), OCTOSWARM_HEAVY_MAX_WAIT: "0" }, cwd: dir });
      await expect.poll(() => slots.snapshot().queue.length).toBe(2);
      const retry = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env: env("a1"), cwd: dir });
      expect(retry.stdout).toContain("Position 1 of 2");

      level = "ok";
      const done = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env: env("a1"), cwd: dir });
      expect(done.stdout).toBe("ran scene.tscn\nrc=3\n");
      expect((await other).stdout).toBe("ran other\nrc=3\n");
      expect(slots.snapshot()).toMatchObject({ running: 0, waiting: 0 });
    } finally {
      await endpoint.close();
    }
  });

  it("refuse a command stopped as a runaway maxRepeats times unchanged, with exit code 77; other arguments still run", async () => {
    if (!(await hasCurl())) return;
    const dir = tempDir("octo-shim-");
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    const gate = join(dir, "go");
    writeFileSync(join(realDir, "fakeheavy"), `#!/bin/sh\nwhile [ ! -e ${gate} ]; do sleep 0.05; done\necho "ran $*"\n`);
    chmodSync(join(realDir, "fakeheavy"), 0o755);
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 0, softBytes: 100 * GB }));
    const token = newToken();
    const endpoint = await startHeavyEndpoint(slots, token, {
      waiting: () => "waiting",
      queued: () => "queued",
      released: () => undefined,
      changed: () => undefined,
      refused: (key) => refusalText(slots, key, 2),
    });
    try {
      const shims = installShims(join(dir, "heavy"), ["fakeheavy"], `${realDir}:/usr/bin:/bin`, endpoint.url, token);
      const env = { ...process.env, PATH: `${shims.binDir}:${realDir}:/usr/bin:/bin`, OCTOSWARM_AGENT_ID: "a1" };
      const stoppedRun = async (): Promise<string> => {
        rmSync(gate, { force: true });
        const running = run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env, cwd: dir });
        await expect.poll(() => slots.running().length).toBe(1);
        slots.markReaped(slots.running()[0]!.id, "killed by Octoswarm: fakeheavy ran 31 min, past its 30 min limit (resources.heavy.maxCommandMinutes). Don't run it again unchanged: split it.");
        writeFileSync(gate, "");
        return (await running).stdout;
      };
      expect(await stoppedRun()).toContain("ran scene.tscn");
      expect(await stoppedRun()).toContain("ran scene.tscn");

      const refused = await run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env, cwd: dir });
      expect(refused.stdout).toMatch(/^octoswarm: refused: fakeheavy did not run\. Octoswarm stopped this exact command \(same directory and arguments\) 2 times; the last time: fakeheavy ran 31 min, past its 30 min limit \(resources\.heavy\.maxCommandMinutes\)\. Change it/);
      expect(refused.stdout).not.toContain("ran scene.tscn");
      expect(refused.stdout).toMatch(/rc=77\n$/);
      expect(slots.snapshot()).toMatchObject({ running: 0, waiting: 0 });

      const changed = await run("sh", ["-c", "fakeheavy scene.tscn --small 2>&1; echo rc=$?"], { env, cwd: dir });
      expect(changed.stdout).toBe("ran scene.tscn --small\nrc=0\n");
    } finally {
      await endpoint.close();
    }
  });
});

describe("runaway repeats", () => {
  const budget = (): HeavyBudget => ({ level: "ok", usedBytes: 0, softBytes: 100 * GB });

  it("count stops per ticket, forget them after a run that ends on its own, and never refuse with maxRepeats 0", () => {
    const slots = new HeavySlots(GB, budget);
    const key = "ticket:a1:godot:123";
    const stop = (): void => {
      const holder = slots.request(key, "godot", { agentId: "a1", pid: 10, ticket: true }).grant!;
      slots.markReaped(holder.id, "killed by Octoswarm: godot used 15.0 GB, over the 14.0 GB limit for one heavy command (resources.heavy.maxCommandGB). Don't run it again unchanged: x.");
      slots.release(holder.id);
    };
    stop();
    expect(slots.stoppedRuns(key)).toMatchObject({ name: "godot", count: 1 });
    expect(refusalText(slots, key, 2)).toBeUndefined();
    stop();
    expect(refusalText(slots, key, 2)).toContain("godot used 15.0 GB, over the 14.0 GB limit for one heavy command (resources.heavy.maxCommandGB). Change it");
    expect(refusalText(slots, key, 0)).toBeUndefined();
    expect(refusalText(slots, "ticket:a1:godot:456", 2)).toBeUndefined();

    const clean = slots.request(key, "godot", { agentId: "a1", pid: 11, ticket: true }).grant!;
    slots.release(clean.id);
    expect(slots.stoppedRuns(key)).toBeUndefined();

    const untracked = slots.request("shim:12", "godot", { pid: 12 }).grant!;
    slots.markReaped(untracked.id, "killed by Octoswarm: x");
    slots.release(untracked.id);
    expect(slots.stoppedRuns("shim:12")).toBeUndefined();
  });
});
