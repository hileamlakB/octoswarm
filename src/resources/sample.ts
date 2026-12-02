/**
 * Reads the machine limits that actually apply to this run: the cgroup v2 hierarchy the process
 * lives in (systemd slices and scopes, containers), or the host when there is none. Memory use
 * is the working set: what the kernel cannot drop when it needs room (see `workingSet`). Page
 * cache from builds, assets and git, active or inactive, is reclaimable and does not count; when
 * evicting it does hurt, the refaults show up as memory pressure (PSI), which the governor
 * weighs on its own. Disk is the space left on each filesystem the run writes to (repository,
 * worktrees, run directory): builds and exports in many worktrees can fill it in minutes.
 *
 * All file access goes through `ResourceHost`, so tests feed a fake cgroup tree.
 */
import { execFile } from "node:child_process";
import { readFileSync, readdirSync, statSync, statfsSync } from "node:fs";
import { availableParallelism, freemem, loadavg, totalmem } from "node:os";
import { dirname } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const CGROUP_ROOT = "/sys/fs/cgroup";

export interface ResourceHost {
  platform: NodeJS.Platform;
  read(path: string): string | undefined;
  /** Entries of a directory, or none when it cannot be read. */
  list(path: string): string[];
  cores(): number;
  load1(): number;
  totalmem(): number;
  freemem(): number;
  /** Bytes the OS could hand out now on macOS (free, inactive, purgeable and speculative pages). */
  darwinAvailable?(): Promise<number | undefined>;
  /** The filesystem holding `path` (its nearest existing ancestor): device id, bytes free to this user, size. */
  disk?(path: string): { device: number; freeBytes: number; totalBytes: number } | undefined;
}

/** One filesystem the run writes to. */
export interface DiskSample {
  /** The watched paths on it (repository, worktrees, run directory). */
  paths: string[];
  /** Bytes an unprivileged process can still write (`f_bavail`), not counting root's reserve. */
  freeBytes: number;
  totalBytes: number;
}

export interface ResourceSample {
  at: number;
  /** Where the numbers come from: the run's cgroup, or the whole host. */
  source: "cgroup" | "host";
  /** The cgroup whose memory limit binds (e.g. /octo.slice), when there is one. */
  cgroup?: string;
  memory: {
    /** Working set: what counts against the limit and cannot be dropped as cache (`workingSet`, or host total minus MemAvailable). */
    usedBytes: number;
    /** memory.current (or host total minus available), cache included. */
    currentBytes: number;
    limitBytes: number;
    /** memory.high, where the kernel starts throttling, when set below the limit. */
    highBytes?: number;
    swapBytes?: number;
  };
  /** Pressure stall information, percent of the last 10 seconds. */
  pressure?: { memorySome: number; memoryFull: number; cpuSome?: number };
  cpu: { cores: number; quotaCores?: number; load1: number };
  /** Tasks (processes and threads) against the pids limit. */
  pids: { current?: number; limit?: number };
  /** Cumulative OOM kills in the binding cgroup (or the host), for spotting new ones. */
  oomKills?: number;
  /** Each distinct filesystem holding a watched path; absent when none could be read. */
  disk?: DiskSample[];
}

export const nodeHost: ResourceHost = {
  platform: process.platform,
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  list(path) {
    try {
      return readdirSync(path);
    } catch {
      return [];
    }
  },
  cores: () => availableParallelism(),
  load1: () => loadavg()[0] ?? 0,
  totalmem,
  freemem,
  async darwinAvailable() {
    try {
      const { stdout } = await run("vm_stat", [], { timeout: 2_000 });
      const page = Number(/page size of (\d+) bytes/.exec(stdout)?.[1] ?? 4096);
      const pages = (label: string): number => Number(new RegExp(`${label}:\\s+(\\d+)`).exec(stdout)?.[1] ?? 0);
      return (pages("Pages free") + pages("Pages inactive") + pages("Pages purgeable") + pages("Pages speculative")) * page;
    } catch {
      return undefined;
    }
  },
  disk(path) {
    for (let at = path; ; at = dirname(at)) {
      try {
        const device = statSync(at).dev;
        const fs = statfsSync(at);
        return { device, freeBytes: fs.bavail * fs.bsize, totalBytes: fs.blocks * fs.bsize };
      } catch {
        if (dirname(at) === at) return undefined;
      }
    }
  },
};

/** Free space on each filesystem holding one of `paths`, one entry per device. */
export function sampleDisks(host: ResourceHost, paths: readonly string[]): DiskSample[] {
  const byDevice = new Map<number, DiskSample>();
  for (const path of paths) {
    const disk = host.disk?.(path);
    if (!disk || disk.totalBytes <= 0) continue;
    const seen = byDevice.get(disk.device);
    if (seen) seen.paths.push(path);
    else byDevice.set(disk.device, { paths: [path], freeBytes: disk.freeBytes, totalBytes: disk.totalBytes });
  }
  return [...byDevice.values()];
}

/** A cgroup limit file: a byte count, or undefined for "max" or a missing file. */
export function parseLimit(text: string | undefined): number | undefined {
  const value = text?.trim();
  if (!value || value === "max") return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

/** `key value` lines (memory.stat, memory.events, /proc/vmstat) as a map. */
export function parseKeyed(text: string | undefined): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of text?.split("\n") ?? []) {
    const [key, value] = line.trim().split(/\s+/);
    if (key && value !== undefined && Number.isFinite(Number(value))) map.set(key, Number(value));
  }
  return map;
}

/** `some avg10=1.23 ...` / `full avg10=...` from a PSI file. */
export function parsePressure(text: string | undefined): { some: number; full: number } | undefined {
  if (!text) return undefined;
  const avg = (kind: string): number => Number(new RegExp(`^${kind} avg10=([\\d.]+)`, "m").exec(text)?.[1] ?? 0);
  return { some: avg("some"), full: avg("full") };
}

/**
 * The cgroup's working set from memory.current and memory.stat: everything except clean page cache
 * on the file LRU lists (active_file + inactive_file) and reclaimable slab (dentries, inodes),
 * with dirty and writeback file pages added back since they must be written before they can go.
 * That leaves anon, shmem/tmpfs (swap-backed, on the anon lists), kernel stacks, page tables,
 * unreclaimable slab, percpu, sockets, zswap and anything the kernel adds later. It is the
 * per-cgroup counterpart of MemAvailable, which also counts file LRU pages and reclaimable slab
 * as available. Mapped file pages (executables, mmapped assets) are not counted either; when
 * evicting them causes refaults, that is memory PSI.
 */
export function workingSet(current: number, stat: Map<string, number>): number {
  const fileLru = (stat.get("active_file") ?? 0) + (stat.get("inactive_file") ?? 0);
  const unwritten = Math.min(fileLru, (stat.get("file_dirty") ?? 0) + (stat.get("file_writeback") ?? 0));
  return Math.max(0, current - fileLru - (stat.get("slab_reclaimable") ?? 0) + unwritten);
}

/** `/proc/meminfo` in bytes, keys as written ("MemAvailable", "Active(file)"). */
export function parseMeminfo(text: string | undefined): Map<string, number> {
  const map = new Map<string, number>();
  for (const line of text?.split("\n") ?? []) {
    const match = /^([\w()]+):\s+(\d+)\s*kB/.exec(line);
    if (match) map.set(match[1]!, Number(match[2]) * 1024);
  }
  return map;
}

/** The cgroup v2 path of this process ("/octo.slice/run-x.scope"), or undefined without cgroup v2. */
export function ownCgroup(host: ResourceHost): string | undefined {
  if (host.read(`${CGROUP_ROOT}/cgroup.controllers`) === undefined) return undefined;
  const line = host.read("/proc/self/cgroup")?.split("\n").find((entry) => entry.startsWith("0::"));
  return line ? line.slice(3).trim() || "/" : undefined;
}

/** "/a/b/c" -> ["/a/b/c", "/a/b", "/a"]: every level below the root, innermost first. */
export function cgroupChain(path: string): string[] {
  const parts = path.split("/").filter(Boolean);
  return parts.map((_, index) => `/${parts.slice(0, parts.length - index).join("/")}`);
}

function hostPidLimit(host: ResourceHost): number | undefined {
  const candidates = [parseLimit(host.read("/proc/sys/kernel/pid_max")), parseLimit(host.read("/proc/sys/kernel/threads-max"))];
  const nproc = /^Max processes\s+(\S+)/m.exec(host.read("/proc/self/limits") ?? "")?.[1];
  candidates.push(nproc && nproc !== "unlimited" ? Number(nproc) : undefined);
  const finite = candidates.filter((value): value is number => value !== undefined && Number.isFinite(value) && value > 0);
  return finite.length > 0 ? Math.min(...finite) : undefined;
}

function cpuQuota(host: ResourceHost, chain: string[]): number | undefined {
  let quota: number | undefined;
  for (const level of chain) {
    const [max, period] = (host.read(`${CGROUP_ROOT}${level}/cpu.max`) ?? "").trim().split(/\s+/);
    if (!max || max === "max" || !period) continue;
    const cores = Number(max) / Number(period);
    if (Number.isFinite(cores) && cores > 0) quota = quota === undefined ? cores : Math.min(quota, cores);
  }
  return quota;
}

function cgroupSample(host: ResourceHost, own: string, at: number): ResourceSample | undefined {
  const chain = cgroupChain(own);
  let binding: { level: string; max?: number; high?: number } | undefined;
  for (const level of chain) {
    const max = parseLimit(host.read(`${CGROUP_ROOT}${level}/memory.max`));
    const high = parseLimit(host.read(`${CGROUP_ROOT}${level}/memory.high`));
    const limit = max ?? high;
    if (limit === undefined) continue;
    const current = binding ? (binding.max ?? binding.high)! : Number.POSITIVE_INFINITY;
    if (limit < current) binding = { level, max, high };
  }
  if (!binding) return undefined;
  const dir = `${CGROUP_ROOT}${binding.level}`;
  const current = parseLimit(host.read(`${dir}/memory.current`));
  if (current === undefined) return undefined;
  const stat = parseKeyed(host.read(`${dir}/memory.stat`));
  const usedBytes = workingSet(current, stat);
  const limitBytes = Math.min(binding.max ?? binding.high!, host.totalmem());
  let pidsLimit: { level: string; limit: number } | undefined;
  for (const level of chain) {
    const limit = parseLimit(host.read(`${CGROUP_ROOT}${level}/pids.max`));
    if (limit !== undefined && (!pidsLimit || limit < pidsLimit.limit)) pidsLimit = { level, limit };
  }
  const pidsLevel = pidsLimit?.level ?? binding.level;
  const memory = parsePressure(host.read(`${dir}/memory.pressure`));
  const cpu = parsePressure(host.read(`${dir}/cpu.pressure`));
  const swap = parseLimit(host.read(`${dir}/memory.swap.current`));
  return {
    at,
    source: "cgroup",
    cgroup: binding.level,
    memory: {
      usedBytes,
      currentBytes: current,
      limitBytes,
      ...(binding.high !== undefined && binding.max !== undefined && binding.high < binding.max ? { highBytes: binding.high } : {}),
      ...(swap ? { swapBytes: swap } : {}),
    },
    ...(memory ? { pressure: { memorySome: memory.some, memoryFull: memory.full, ...(cpu ? { cpuSome: cpu.some } : {}) } } : {}),
    cpu: { cores: host.cores(), quotaCores: cpuQuota(host, chain), load1: host.load1() },
    pids: { current: parseLimit(host.read(`${CGROUP_ROOT}${pidsLevel}/pids.current`)), limit: pidsLimit?.limit ?? hostPidLimit(host) },
    oomKills: parseKeyed(host.read(`${dir}/memory.events`)).get("oom_kill"),
  };
}

/**
 * What the kernel could hand out without swapping: MemAvailable (Linux 3.14+), else the same
 * estimate built from its parts (free, clean file LRU pages, reclaimable slab).
 */
export function memAvailable(info: Map<string, number>): number | undefined {
  const available = info.get("MemAvailable");
  if (available !== undefined) return available;
  const free = info.get("MemFree");
  if (free === undefined) return undefined;
  const fileLru = (info.get("Active(file)") ?? 0) + (info.get("Inactive(file)") ?? 0);
  const unwritten = Math.min(fileLru, (info.get("Dirty") ?? 0) + (info.get("Writeback") ?? 0));
  return free + fileLru - unwritten + (info.get("SReclaimable") ?? 0);
}

async function hostSample(host: ResourceHost, at: number): Promise<ResourceSample> {
  const cpu = { cores: host.cores(), load1: host.load1() };
  if (host.platform === "linux") {
    const info = parseMeminfo(host.read("/proc/meminfo"));
    const total = info.get("MemTotal") ?? host.totalmem();
    const available = Math.min(total, memAvailable(info) ?? host.freemem());
    const memory = parsePressure(host.read("/proc/pressure/memory"));
    const cpuPressure = parsePressure(host.read("/proc/pressure/cpu"));
    const swap = Math.max(0, (info.get("SwapTotal") ?? 0) - (info.get("SwapFree") ?? 0));
    return {
      at,
      source: "host",
      memory: { usedBytes: Math.max(0, total - available), currentBytes: Math.max(0, total - (info.get("MemFree") ?? available)), limitBytes: total, ...(swap > 0 ? { swapBytes: swap } : {}) },
      ...(memory ? { pressure: { memorySome: memory.some, memoryFull: memory.full, ...(cpuPressure ? { cpuSome: cpuPressure.some } : {}) } } : {}),
      cpu,
      pids: { current: host.list("/proc").filter((name) => /^\d+$/.test(name)).length, limit: hostPidLimit(host) },
      oomKills: parseKeyed(host.read("/proc/vmstat")).get("oom_kill"),
    };
  }
  const total = host.totalmem();
  const available = (host.platform === "darwin" ? await host.darwinAvailable?.() : undefined) ?? host.freemem();
  return { at, source: "host", memory: { usedBytes: Math.max(0, total - available), currentBytes: Math.max(0, total - host.freemem()), limitBytes: total }, cpu, pids: {} };
}

/** One reading of the limits and usage that apply to this process, and free space where `diskPaths` live. */
export async function sampleResources(host: ResourceHost = nodeHost, at = Date.now(), diskPaths: readonly string[] = []): Promise<ResourceSample> {
  const own = host.platform === "linux" ? ownCgroup(host) : undefined;
  const sample = (own && own !== "/" ? cgroupSample(host, own, at) : undefined) ?? (await hostSample(host, at));
  const disk = sampleDisks(host, diskPaths);
  return disk.length > 0 ? { ...sample, disk } : sample;
}
