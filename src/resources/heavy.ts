/**
 * Heavy-process slots: Blender, Godot, ffmpeg and the merge checks each take hundreds of MB to
 * several GB, so thirty agents starting them at once is what runs a machine out of memory. A
 * slot is granted while the working set (page cache excluded), plus what running heavy commands
 * are still expected to grow into, plus the new command's estimate stays under the soft mark, and
 * tasks are not stalling on memory. Estimates come from the recent peaks observed for each command
 * (anonymous memory, the part that adds to the working set), keyed by what ran: an agent's command
 * by name, a check by its identity (its command), so a changed check starts again from the default.
 * There is no fixed slot count; one heavy command may always run unless the machine is past the
 * hard mark, and `minGates` checks may run whenever the memory they would use is really free.
 *
 * Critical checks (a promotion, an integration or completion check: what advances the base branch
 * and lets the run finish) go first in line and start whenever the memory they would use is free.
 * One that waits `starvedMs` without room holds agents' heavy commands back until it starts.
 *
 * Agents meet this through shims on their PATH (`blender`, `godot`, ...) that ask the run's
 * loopback endpoint for a slot, run the real command, and give the slot back. The shims fail
 * open: when the endpoint is unreachable the command runs at once.
 *
 * An agent's shim waits at most `maxWaitSeconds`, then exits with code 75 and its place in line,
 * so the agent's tool call ends while its prompt cache is still warm (5 minutes). The place is a
 * ticket (agent, command, directory and arguments): running the same command again resumes it.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { delimiter, join, resolve } from "node:path";
import { gb, type PressureLevel } from "./governor.js";
import { alive as pidAlive } from "./procs.js";

/** Recent runs an estimate is drawn from; older ones are forgotten, so a change in behavior shows within a few runs. */
const PEAKS_KEPT = 6;
/** The estimate is this nearest-rank percentile of the kept peaks: of 6, the second largest, so one outlier does not hold it up. */
const PEAK_PERCENTILE = 0.8;
const LONG_POLL_MS = 25_000;
/** Exit code of a shim that gave up waiting (EX_TEMPFAIL): the command did not run. */
export const QUEUED_EXIT = 75;
/** Exit code of a shim whose command was refused (EX_NOPERM): stopped as a runaway too often unchanged; it did not run. */
export const REFUSED_EXIT = 77;
const TICKET_PATTERN = /^[0-9]{1,12}$/;
const SHIM_MARKER = "Octoswarm heavy-process shim";
export const WRAPPER_NAME = "octoswarm-heavy";
const NAME_PATTERN = /^[A-Za-z0-9._+-]{1,64}$/;

export interface HeavyHolder {
  id: string;
  key: string;
  name: string;
  /** What its estimate is learned under; `name` when unset. */
  estimateKey?: string;
  agentId?: string;
  /** The shim's pid, or a check's first command once it started (`attach`); its process tree is the command's. */
  pid?: number;
  since: number;
  /** What it uses now: its process tree plus `externalBytes`. */
  rssBytes: number;
  peakBytes: number;
  /** Its process tree alone, as last measured. */
  treeBytes?: number;
  /** Memory it is answerable for outside its process tree: containers it started, processes that detached (runaway.ts). */
  externalBytes?: number;
  /** Processes last seen in the tree, so a command that outlives its shim still counts. */
  pids: number[];
  /** A merge or final check (counted against `maxGates`). */
  gate?: boolean;
  /** An integration check: its own lane of one slot, outside `maxGates`, so merge checks never wait behind it. */
  lane?: "integration";
  critical?: CriticalGate;
  /** Octoswarm stopped it as a runaway: what its shim tells the agent when the command returns. */
  reaped?: string;
}

/** A check the run cannot advance without: it goes first in line and has a floor of its own. */
export type CriticalGate = "promotion" | "integration" | "completion";

interface Waiter {
  key: string;
  name: string;
  estimateKey?: string;
  agentId?: string;
  pid?: number;
  since: number;
  grant?: HeavyHolder;
  notify: Set<() => void>;
  /** A retry ticket: when its shim leaves, the place is kept for the same command to come back to. */
  ticket?: boolean;
  /** Its shim left; the place is kept until then, and skipped when slots are handed out. */
  parkedUntil?: number;
  gate?: boolean;
  lane?: "integration";
  critical?: CriticalGate;
  /**
   * Lower goes first (a check's place in the run's priority list); unranked waiters keep arrival order
   * after ranked ones. A function is read each time slots are handed out, so a check already waiting
   * follows a priority list the planner revised after it joined the queue.
   */
  rank?: Rank;
}

export type Rank = number | (() => number | undefined);

function rankOf(waiter: Waiter): number {
  const rank = typeof waiter.rank === "function" ? waiter.rank() : waiter.rank;
  return rank ?? Number.POSITIVE_INFINITY;
}

/** Who asks for a slot: an agent's shim (agent, pid, retry ticket) or a check (`gate`, ranked by priority). */
export interface HeavyOwner {
  /** What the estimate is learned under (a check's identity); the command's name when unset. */
  estimateKey?: string;
  agentId?: string;
  pid?: number;
  ticket?: boolean;
  gate?: boolean;
  lane?: "integration";
  rank?: Rank;
  critical?: CriticalGate;
}

/** A critical check that waited past `starvedMs` for memory, with the numbers that held it. */
export interface Starvation {
  gate: CriticalGate;
  name: string;
  /** How long the check has waited so far (paused) or waited in all (resumed). */
  waitedMs: number;
  usedBytes: number;
  softBytes: number;
  estimateBytes: number;
  /** Agents' heavy commands running, and waiting (held back while the check starves). */
  agentCommandsRunning: number;
  agentCommandsWaiting: number;
}

export interface HeavyBudget {
  level: PressureLevel;
  /** The working set: memory the kernel cannot drop (page cache excluded). */
  usedBytes: number;
  /** The soft mark in bytes: heavy commands start only while they fit under it. */
  softBytes: number;
  /** Tasks are stalling on memory (PSI): no more heavy commands while one runs, fit or not. */
  stalled?: boolean;
  /** Free disk space is under its floor: one heavy command at a time, since their outputs are what fills it. */
  diskLow?: boolean;
  /** Most checks holding a slot at once; undefined or 0: no limit. */
  maxGates?: number;
  /**
   * Checks that may hold a slot whatever the other commands are expected to grow into (`minGates`,
   * within `maxGates`): one starts while the level is ok, nothing stalls, disk is not low and the
   * working set plus its own estimate fits under the soft mark.
   */
  minGates?: number;
}

/**
 * What the shim of the ticketed command `key` prints instead of running it: it was stopped as a
 * runaway `maxRepeats` times unchanged. Undefined while it may run (`maxRepeats` 0: always).
 */
export function refusalText(slots: HeavySlots, key: string, maxRepeats: number): string | undefined {
  const stopped = slots.stoppedRuns(key);
  if (!maxRepeats || !stopped || stopped.count < maxRepeats) return undefined;
  const last = stopped.message.replace(/^killed by Octoswarm:\s*/, "").replace(/\.?\s*Don't run it again unchanged:.*$/s, "");
  return `refused: ${stopped.name} did not run. Octoswarm stopped this exact command (same directory and arguments) ${stopped.count} times; the last time: ${last}. Change it before running it again (a smaller scene or input, a lower resolution, one heavy process at a time, or split the work), or ask for help (resources.reaper.maxRepeats).`;
}

/** What `item`'s estimate is learned and looked up under. */
/**
 * What counts as the same command for repeated reaps: the task (an agent's attempts share it), the
 * command and the shim's ticket (a checksum of its directory and arguments). Undefined for slots
 * without a ticket.
 */
export function reapSignature(key: string, taskId?: string): string | undefined {
  const match = /^ticket:(.+):([A-Za-z0-9._+-]{1,64}):([0-9]{1,12})$/.exec(key);
  return match ? `${taskId ?? match[1]}:${match[2]}:${match[3]}` : undefined;
}

/** An agent's heavy command is estimated per task: `godot@task-a`. */
export const TASK_KEY_SEPARATOR = "@";

export function taskEstimateKey(name: string, taskId: string): string {
  return `${name}${TASK_KEY_SEPARATOR}${taskId}`;
}

function commandOfKey(key: string): string {
  return key.slice(0, key.indexOf(TASK_KEY_SEPARATOR));
}

export function estimateKeyOf(item: { name: string; estimateKey?: string }): string {
  return item.estimateKey ?? item.name;
}

/** The nearest-rank `PEAK_PERCENTILE` of `peaks`; undefined without any. */
export function peakEstimate(peaks: readonly number[]): number | undefined {
  if (peaks.length === 0) return undefined;
  const sorted = [...peaks].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(PEAK_PERCENTILE * sorted.length) - 1)];
}

export interface HeavySnapshot {
  running: number;
  waiting: number;
  /** Bytes each command is expected to peak at, by name (a check: by its identity). */
  estimates: Record<string, number>;
  holders: { name: string; agentId?: string; rssBytes: number; since: number }[];
  /** `parked`: its shim gave up waiting and the place is kept for the same command's retry. */
  queue: { name: string; agentId?: string; since: number; parked?: boolean }[];
}

export class HeavySlots {
  private readonly holders = new Map<string, HeavyHolder>();
  private readonly queue: Waiter[] = [];
  private readonly peaks = new Map<string, number[]>();
  private readonly durations = new Map<string, number[]>();
  /** Ticketed commands stopped as runaways, by key, until one of their runs ends on its own. */
  private readonly stops = new Map<string, { name: string; count: number; message: string }>();
  /** Since when a waiting critical check has had no room under the soft mark. */
  private overSince?: number;
  /** A critical check starved: agents' heavy commands wait until no critical check is waiting. */
  private starved?: { info: Starvation; since: number };
  /** A starvation that ended, until `checkStarvation` reports it. */
  private resumed?: Starvation;

  constructor(
    private readonly defaultEstimateBytes: number,
    private readonly budget: () => HeavyBudget | undefined,
    /** How long a ticket's place is kept after its shim leaves. */
    private readonly holdMs = 10 * 60_000,
    /** How long a critical check waits without room before agents' heavy commands are held back; 0: never. */
    private readonly starvedMs = 10 * 60_000,
  ) {}

  /**
   * Expected peak for one run of `key` (a command's name, or a check's identity): a high percentile
   * of its last few peaks, or the default before any.
   */
  estimate(key: string): number {
    return this.learnedEstimate(key) ?? this.defaultEstimateBytes;
  }

  /** The estimate from measured runs only; undefined before one finished. A task's own runs (`name@task`) count first, then the command's. */
  learnedEstimate(key: string): number | undefined {
    return peakEstimate(this.peaks.get(key) ?? []) ?? (key.includes(TASK_KEY_SEPARATOR) ? peakEstimate(this.peaks.get(commandOfKey(key)) ?? []) : undefined);
  }

  /** Commands holding a slot now. */
  running(): HeavyHolder[] {
    return [...this.holders.values()];
  }

  /**
   * Memory `id` is answerable for outside its process tree (containers, detached processes), and
   * everything it uses (`totalBytes`), as the runaway watch measured them. Both count toward its peak.
   */
  setExternal(id: string, bytes: number, totalBytes = 0): void {
    const holder = this.holders.get(id);
    if (!holder) return;
    holder.externalBytes = bytes;
    holder.rssBytes = Math.max((holder.treeBytes ?? 0) + bytes, totalBytes);
    holder.peakBytes = Math.max(holder.peakBytes, holder.rssBytes);
  }

  /** Octoswarm is stopping `id` as a runaway; `message` goes to the agent when its shim returns. */
  markReaped(id: string, message: string): void {
    const holder = this.holders.get(id);
    if (!holder) return;
    holder.reaped = message;
    if (holder.key.startsWith("ticket:")) this.stops.set(holder.key, { name: holder.name, count: (this.stops.get(holder.key)?.count ?? 0) + 1, message });
  }

  /** How often the ticketed command `key` (same agent, directory and arguments) was stopped as a runaway since it last ran to the end. */
  stoppedRuns(key: string): { name: string; count: number; message: string } | undefined {
    return this.stops.get(key);
  }

  /** Memory running heavy commands are still expected to grow into. */
  reserved(): number {
    let total = 0;
    for (const holder of this.holders.values()) total += Math.max(0, this.estimate(estimateKeyOf(holder)) - holder.rssBytes);
    return total;
  }

  /** Whether a run of `item` (a name, or what is waiting) fits now, counting what running commands are expected to grow into. */
  canGrant(item: string | { name: string; estimateKey?: string }): boolean {
    const budget = this.budget();
    if (!budget) return true;
    if (budget.level === "hard") return false;
    if (this.holders.size === 0) return true;
    if (budget.stalled || budget.diskLow) return false;
    return budget.usedBytes + this.reserved() + this.estimate(typeof item === "string" ? item : estimateKeyOf(item)) <= budget.softBytes;
  }

  /**
   * Whether `waiter`, a merge or final check, may start under the `minGates` guarantee: fewer than
   * that many hold slots, and the memory it would use is really free (level ok, no stall, disk not
   * low, the working set plus its estimate under the soft mark), whatever others may still grow into.
   */
  private floorAdmits(waiter: Waiter, budget: HeavyBudget | undefined): boolean {
    if (waiter.critical) return this.criticalFits(waiter, budget);
    if (!budget?.minGates || !waiter.gate || waiter.lane) return false;
    if (budget.level !== "ok" || budget.stalled || budget.diskLow) return false;
    if (this.gateCounts().running >= budget.minGates) return false;
    return budget.usedBytes + this.estimate(estimateKeyOf(waiter)) <= budget.softBytes;
  }

  /**
   * A critical check's floor, whatever merge checks hold and others may still grow into: not past
   * the hard mark, nothing stalls, disk is not low, and the working set plus its estimate fits under
   * the soft mark.
   */
  private criticalFits(waiter: Waiter, budget: HeavyBudget | undefined): boolean {
    if (!budget) return true;
    if (budget.level === "hard" || budget.stalled || budget.diskLow) return false;
    return budget.usedBytes + this.estimate(estimateKeyOf(waiter)) <= budget.softBytes;
  }

  /** A check's command started: its process tree is measured from now on, so its peak is learned. */
  attach(id: string, pid: number): void {
    const holder = this.holders.get(id);
    if (!holder || !Number.isInteger(pid) || pid <= 0) return;
    holder.pid ??= pid;
    if (!holder.pids.includes(pid)) holder.pids.push(pid);
  }

  /** Joins the queue, or finds this key's place in it (a shim polling again, or a ticket's retry, keeps its turn). */
  request(key: string, name: string, owner: HeavyOwner = {}): { grant?: HeavyHolder; waiter?: Waiter } {
    const held = [...this.holders.values()].find((holder) => holder.key === key);
    if (held) return { grant: held };
    let waiter = this.queue.find((item) => item.key === key);
    if (waiter) {
      if (owner.pid !== undefined) waiter.pid = owner.pid;
      if (waiter.parkedUntil !== undefined) {
        waiter.parkedUntil = undefined;
        this.pump();
      }
    } else {
      waiter = {
        key,
        name,
        ...(owner.estimateKey ? { estimateKey: owner.estimateKey } : {}),
        agentId: owner.agentId || undefined,
        pid: owner.pid,
        since: Date.now(),
        notify: new Set(),
        ...(owner.ticket ? { ticket: true } : {}),
        ...(owner.gate ? { gate: true } : {}),
        ...(owner.lane ? { lane: owner.lane } : {}),
        ...(owner.rank !== undefined ? { rank: owner.rank } : {}),
        ...(owner.critical ? { critical: owner.critical } : {}),
      };
      this.queue.push(waiter);
      this.pump();
    }
    return waiter.grant ? { grant: waiter.grant } : { waiter };
  }

  /** The process now holding or polling for `key`, if any (a ticket shared by two runs of one command). */
  claimant(key: string): number | undefined {
    const held = [...this.holders.values()].find((holder) => holder.key === key);
    if (held) return held.pid;
    const waiter = this.queue.find((item) => item.key === key);
    return waiter && waiter.parkedUntil === undefined ? waiter.pid : undefined;
  }

  /**
   * The shim stops waiting: a ticket keeps its place for `holdMs`, anything else leaves the queue.
   * Returns the slot instead when it was granted in the meantime.
   */
  park(key: string): { grant?: HeavyHolder; waiter?: Waiter } {
    const held = [...this.holders.values()].find((holder) => holder.key === key);
    if (held) return { grant: held };
    const waiter = this.queue.find((item) => item.key === key);
    if (!waiter) return {};
    if (!waiter.ticket) {
      this.cancel(key);
      return {};
    }
    waiter.parkedUntil = Date.now() + this.holdMs;
    this.pump();
    return { waiter };
  }

  /** Resolves with the slot once granted, or undefined after `timeoutMs` (the request keeps its place). */
  acquire(key: string, name: string, owner: HeavyOwner = {}, timeoutMs = LONG_POLL_MS, signal?: AbortSignal): Promise<HeavyHolder | undefined> {
    const { grant, waiter } = this.request(key, name, owner);
    if (grant || !waiter) return Promise.resolve(grant);
    return new Promise((resolveGrant) => {
      const done = (): void => {
        clearTimeout(timer);
        waiter.notify.delete(done);
        signal?.removeEventListener("abort", done);
        resolveGrant(waiter.grant);
      };
      const timer = setTimeout(done, timeoutMs);
      waiter.notify.add(done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** Leaves the queue (a gate whose run was cancelled). */
  cancel(key: string): void {
    const index = this.queue.findIndex((item) => item.key === key);
    if (index >= 0) this.queue.splice(index, 1);
    this.pump();
  }

  release(id: string): HeavyHolder | undefined {
    const holder = this.holders.get(id);
    if (!holder) return undefined;
    this.holders.delete(id);
    if (!holder.reaped) this.stops.delete(holder.key);
    const key = estimateKeyOf(holder);
    // A task's run also teaches the command's estimate, which other tasks start from.
    for (const learned of key.includes(TASK_KEY_SEPARATOR) ? [key, commandOfKey(key)] : [key]) {
      if (holder.peakBytes > 0) this.peaks.set(learned, [...(this.peaks.get(learned) ?? []), holder.peakBytes].slice(-PEAKS_KEPT));
      this.durations.set(learned, [...(this.durations.get(learned) ?? []), Date.now() - holder.since].slice(-PEAKS_KEPT));
    }
    this.pump();
    return holder;
  }

  /** Frees every slot and queue place of an agent whose attempt ended (its processes were stopped). */
  releaseAgent(agentId: string): HeavyHolder[] {
    const released = [...this.holders.values()].filter((holder) => holder.agentId === agentId);
    for (const holder of released) this.release(holder.id);
    for (let index = this.queue.length - 1; index >= 0; index--) if (this.queue[index]!.agentId === agentId) this.queue.splice(index, 1);
    this.pump();
    return released;
  }

  /**
   * Grants slots from the head of the queue while they fit: critical checks first, then ranked
   * waiters (lowest rank), then first come, first served. Parked places are skipped, and so are
   * checks while `maxGates` of them hold slots, so the commands behind them still start, and agents'
   * commands while a critical check starves. When the head does not fit, the best-placed check its
   * floor admits (a critical check's, or the `minGates` guarantee) starts instead.
   */
  pump(): void {
    const now = Date.now();
    for (const waiter of [...this.queue]) {
      if (waiter.parkedUntil !== undefined && waiter.parkedUntil <= now) this.queue.splice(this.queue.indexOf(waiter), 1);
    }
    for (;;) {
      if (this.starved && !this.queue.some((item) => item.critical)) this.endStarvation(now);
      const head = this.present();
      if (!head) break;
      const budget = this.budget();
      const waiter = this.canGrant(head) ? head : this.present((item) => this.floorAdmits(item, budget));
      if (!waiter) break;
      this.queue.splice(this.queue.indexOf(waiter), 1);
      const holder: HeavyHolder = {
        id: randomUUID().slice(0, 8),
        key: waiter.key,
        name: waiter.name,
        ...(waiter.estimateKey ? { estimateKey: waiter.estimateKey } : {}),
        agentId: waiter.agentId,
        pid: waiter.pid,
        since: Date.now(),
        rssBytes: 0,
        peakBytes: 0,
        pids: waiter.pid ? [waiter.pid] : [],
        ...(waiter.gate ? { gate: true } : {}),
        ...(waiter.lane ? { lane: waiter.lane } : {}),
        ...(waiter.critical ? { critical: waiter.critical } : {}),
      };
      this.holders.set(holder.id, holder);
      waiter.grant = holder;
      for (const notify of [...waiter.notify]) notify();
    }
  }

  /**
   * The waiter next in line (among those `filter` accepts): the first critical check, else the best
   * ranked. Skips parked places, checks with no room under `maxGates` (critical ones are not held
   * by it), a busy integration lane, and agents' commands while a critical check starves.
   */
  private present(filter?: (waiter: Waiter) => boolean): Waiter | undefined {
    const gatesFull = !this.gateRoom();
    const laneFull = [...this.holders.values()].some((holder) => holder.lane === "integration");
    let best: { waiter: Waiter; rank: number } | undefined;
    for (const item of this.queue) {
      if (item.parkedUntil !== undefined) continue;
      if (item.lane === "integration" ? laneFull : gatesFull && item.gate && !item.critical) continue;
      if (this.starved && !item.gate) continue;
      if (filter && !filter(item)) continue;
      const rank = item.critical ? Number.NEGATIVE_INFINITY : rankOf(item);
      if (!best || rank < best.rank) best = { waiter: item, rank };
    }
    return best?.waiter;
  }

  /**
   * Checks whether a critical check is starving: it has waited `starvedMs` while the working set
   * plus its estimate did not fit under the soft mark. Then agents' heavy commands are held back
   * (running ones keep going) until it starts. Returns the starvation that began or ended since the
   * last call, for the caller to record; called on each resource sample.
   */
  checkStarvation(now = Date.now()): { paused?: Starvation; resumed?: Starvation } {
    const resumed = this.resumed;
    this.resumed = undefined;
    const done = (paused?: Starvation) => ({ ...(paused ? { paused } : {}), ...(resumed ? { resumed } : {}) });
    const waiter = this.queue.find((item) => item.critical && item.parkedUntil === undefined);
    const budget = this.budget();
    if (!waiter || !budget || this.starvedMs <= 0 || this.starved) return done();
    if (budget.usedBytes + this.estimate(estimateKeyOf(waiter)) <= budget.softBytes) {
      this.overSince = undefined;
      return done();
    }
    this.overSince ??= now;
    if (now - Math.max(this.overSince, waiter.since) < this.starvedMs) return done();
    this.starved = { info: this.starvation(waiter, budget, now), since: waiter.since };
    return done({ ...this.starved.info });
  }

  /** Whether agents' heavy commands are held back for a starving critical check. */
  agentsHeld(): boolean {
    return this.starved !== undefined;
  }

  private starvation(waiter: Waiter, budget: HeavyBudget, now: number): Starvation {
    return {
      gate: waiter.critical!,
      name: waiter.name,
      waitedMs: now - waiter.since,
      usedBytes: budget.usedBytes,
      softBytes: budget.softBytes,
      estimateBytes: this.estimate(estimateKeyOf(waiter)),
      ...this.agentCommands(),
    };
  }

  private agentCommands(): Pick<Starvation, "agentCommandsRunning" | "agentCommandsWaiting"> {
    return {
      agentCommandsRunning: [...this.holders.values()].filter((holder) => !holder.gate).length,
      agentCommandsWaiting: this.queue.filter((item) => !item.gate && item.parkedUntil === undefined).length,
    };
  }

  /** The starving check started (or left): agents' commands may start again. */
  private endStarvation(now: number): void {
    const { info, since } = this.starved!;
    const budget = this.budget();
    this.starved = undefined;
    this.overSince = undefined;
    this.resumed = { ...info, waitedMs: now - since, ...(budget ? { usedBytes: budget.usedBytes, softBytes: budget.softBytes } : {}), ...this.agentCommands() };
  }

  /** Merge and final checks holding a slot, and those waiting for one (integration checks have their own lane). */
  gateCounts(): { running: number; waiting: number } {
    let running = 0;
    for (const holder of this.holders.values()) if (holder.gate && !holder.lane) running++;
    return { running, waiting: this.queue.filter((item) => item.gate && !item.lane).length };
  }

  /** Whether another merge or final check may take a slot under `maxGates` (integration checks have their own lane). */
  private gateRoom(): boolean {
    const max = this.budget()?.maxGates;
    if (!max) return true;
    let running = 0;
    for (const holder of this.holders.values()) if (holder.gate && !holder.lane) running++;
    return running < max;
  }

  /**
   * Updates sizes and peaks, and frees slots and queue places of shims that died without
   * releasing (killed by a timeout, for example). A command still alive after its shim keeps its
   * slot. A check's slot is its caller's to release: between its commands it measures nothing.
   */
  observe(measure: (holder: HeavyHolder) => { bytes: number; pids: number[] } | undefined, isAlive: (pid: number) => boolean): void {
    for (const holder of [...this.holders.values()]) {
      if (holder.pid === undefined) continue;
      const size = measure(holder);
      if (size) {
        holder.treeBytes = size.bytes;
        holder.rssBytes = size.bytes + (holder.externalBytes ?? 0);
        holder.peakBytes = Math.max(holder.peakBytes, holder.rssBytes);
        holder.pids = size.pids;
      } else if (holder.gate) {
        holder.treeBytes = 0;
        holder.rssBytes = holder.externalBytes ?? 0;
      } else if (!holder.pids.some(isAlive)) {
        this.release(holder.id);
      }
    }
    for (const waiter of [...this.queue]) {
      if (waiter.pid === undefined || waiter.parkedUntil !== undefined || isAlive(waiter.pid)) continue;
      // A ticket's shim killed by its tool call's timeout keeps the place, as if it had given up.
      if (waiter.ticket) waiter.parkedUntil = Date.now() + this.holdMs;
      else this.cancel(waiter.key);
    }
    this.pump();
  }

  /** Typical run time of `key` from its recent runs, once one has finished. */
  typicalMs(key: string): number | undefined {
    const own = this.durations.get(key) ?? [];
    const seen = [...(own.length > 0 || !key.includes(TASK_KEY_SEPARATOR) ? own : (this.durations.get(commandOfKey(key)) ?? []))].sort((a, b) => a - b);
    return seen.length > 0 ? seen[Math.floor(seen.length / 2)] : undefined;
  }

  /**
   * Rough time until `key` starts: the soonest running command to finish, then the typical run of
   * each one ahead of it, spread over as many slots as are running. Undefined with nothing running or
   * before a run of each command involved finished.
   */
  waitEstimateMs(key: string): number | undefined {
    const index = this.queue.findIndex((item) => item.key === key);
    if (index < 0) return undefined;
    const now = Date.now();
    const running = [...this.holders.values()];
    // With nothing running, the wait is for memory used outside heavy commands: no way to tell.
    if (running.length === 0) return undefined;
    const left = running.map((holder) => {
      const typical = this.typicalMs(estimateKeyOf(holder));
      return typical === undefined ? undefined : Math.max(0, typical - (now - holder.since));
    });
    if (left.some((value) => value === undefined)) return undefined;
    const first = Math.min(...(left as number[]));
    let ahead = 0;
    for (const waiter of this.queue.slice(0, index)) {
      const typical = this.typicalMs(estimateKeyOf(waiter));
      if (typical === undefined) return undefined;
      ahead += typical;
    }
    return first + ahead / running.length;
  }

  /** What a shim that stopped waiting tells its agent: its place, the estimate, and how to keep the place. */
  queuedText(key: string, waitedSeconds: number, maxWaitSeconds: number): string {
    const index = this.queue.findIndex((item) => item.key === key);
    const name = this.queue[index]?.name ?? "this command";
    const running = [...this.holders.values()];
    const names = this.runningText(running);
    const estimate = this.waitEstimateMs(key);
    const eta = estimate === undefined ? "no estimate yet" : `about ${Math.max(1, Math.round(estimate / 60_000))} min to go`;
    const keep = Math.round(this.holdMs / 60_000);
    return [
      `queued: ${name} did not run (exit code ${QUEUED_EXIT}) after waiting ${waitedSeconds} s for memory.`,
      `Position ${index + 1} of ${this.queue.length}, ${eta}; ${running.length} heavy ${running.length === 1 ? "command" : "commands"} running${names ? ` (${names})` : ""}.`,
      `Your place is kept for ${keep} ${keep === 1 ? "minute" : "minutes"}: run the same command again from the same directory to keep waiting (each try waits up to ${maxWaitSeconds} s), retrying within ~3 minutes, or run it in the background with OCTOSWARM_HEAVY_MAX_WAIT=0 and check its log every few minutes.`,
    ].join(" ");
  }

  /** Where a waiting request stands, in a sentence for the agent that is waiting. */
  waitingText(key: string): string {
    const index = this.queue.findIndex((item) => item.key === key);
    const name = this.queue[index]?.name ?? "this command";
    const running = [...this.holders.values()];
    const names = this.runningText(running);
    const waiter = this.queue[index];
    return `waiting for memory before starting ${name} (needs ~${gb(this.estimate(waiter ? estimateKeyOf(waiter) : name))} GB): ${running.length} heavy ${running.length === 1 ? "command" : "commands"} running${names ? ` (${names})` : ""}, ${Math.max(0, index)} ahead in line. It starts by itself when there is room.`;
  }

  /** Running commands by what they are estimated as, with the estimate. */
  private runningText(running: HeavyHolder[]): string {
    return [...new Set(running.map(estimateKeyOf))].map((key) => `${key} ~${gb(this.estimate(key))} GB`).join(", ");
  }

  snapshot(): HeavySnapshot {
    const estimates: Record<string, number> = {};
    for (const key of new Set([...this.peaks.keys(), ...[...this.holders.values()].map(estimateKeyOf), ...this.queue.map(estimateKeyOf)])) estimates[key] = this.estimate(key);
    return {
      running: this.holders.size,
      waiting: this.queue.length,
      estimates,
      holders: [...this.holders.values()].map((holder) => ({ name: holder.name, agentId: holder.agentId, rssBytes: holder.rssBytes, since: holder.since })),
      queue: this.queue.map((item) => ({ name: item.name, agentId: item.agentId, since: item.since, ...(item.parkedUntil !== undefined ? { parked: true } : {}) })),
    };
  }
}

export interface HeavyEndpoint {
  url: string;
  close(): Promise<void>;
}

/**
 * Loopback HTTP for the shims, plain text so a shell script can read it:
 *   GET /acquire?name=blender&pid=123&agent=a1&ticket=<n>&within=<s> -> "granted <id>" | "wait <message>" (long poll)
 *   GET /park?name=blender&pid=123&agent=a1&ticket=<n>&waited=<s>    -> "granted <id>" | "queued <message>" | ""
 *   GET /release?id=<id>&rc=<exit code>                                -> a line to show the agent, or nothing
 * `ticket` (a checksum of the command, its arguments and directory) with `agent` names the place
 * in line, so a retry of the same command finds it; without them the shim's pid does. A ticket
 * `hooks.refused` turns down gets "refused <message>" from either and does not run.
 */
export async function startHeavyEndpoint(
  slots: HeavySlots,
  token: string,
  hooks: {
    waiting: (key: string) => string;
    queued: (key: string, waitedSeconds: number) => string;
    released: (holder: HeavyHolder, exitCode: number | undefined) => string | undefined;
    changed: () => void;
    /** Why the ticketed command `key` must not start again as it is; undefined lets it queue. */
    refused?: (key: string, name: string, agentId: string | undefined) => string | undefined;
    /** What an agent's command's estimate is learned under (its task's), when not its name. */
    estimateKey?: (name: string, agentId: string | undefined) => string | undefined;
  },
  isAlive: (pid: number) => boolean = pidAlive,
): Promise<HeavyEndpoint> {
  const server: Server = createServer((request, response) => {
    const reply = (status: number, body: string): void => {
      if (!response.headersSent) response.writeHead(status, { "content-type": "text/plain" }).end(body ? `${body}\n` : "");
    };
    if (request.headers.authorization !== `Bearer ${token}`) return reply(401, "unauthorized");
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname === "/acquire" || url.pathname === "/park") {
      const name = url.searchParams.get("name") ?? "";
      const pid = Number(url.searchParams.get("pid"));
      if (!NAME_PATTERN.test(name) || !Number.isInteger(pid) || pid <= 0) return reply(400, "bad request");
      const agentId = url.searchParams.get("agent") || undefined;
      const ticket = url.searchParams.get("ticket") ?? "";
      const ticketed = Boolean(agentId && TICKET_PATTERN.test(ticket));
      let key = ticketed ? `ticket:${agentId}:${name}:${ticket}` : `shim:${pid}`;
      const other = ticketed ? slots.claimant(key) : undefined;
      // The same command already running or waiting in another process: this run is a separate one.
      if (other !== undefined && other !== pid && isAlive(other)) key = `shim:${pid}`;
      const estimateKey = hooks.estimateKey?.(name, agentId);
      const owner = { agentId, pid, ticket: key.startsWith("ticket:"), ...(estimateKey ? { estimateKey } : {}) };
      const refusal = owner.ticket ? hooks.refused?.(key, name, agentId) : undefined;
      if (refusal) {
        slots.cancel(key);
        return reply(200, `refused ${refusal.replace(/\s+/g, " ")}`);
      }
      if (url.pathname === "/park") {
        const { grant, waiter } = slots.park(key);
        if (grant) {
          grant.pid = pid;
          grant.pids = [pid];
          hooks.changed();
          return reply(200, `granted ${grant.id}`);
        }
        if (waiter) hooks.changed();
        const waited = Math.max(0, Math.round(Number(url.searchParams.get("waited")) || 0));
        return reply(200, waiter ? `queued ${hooks.queued(key, waited).replace(/\s+/g, " ")}` : "");
      }
      const within = Number(url.searchParams.get("within"));
      const pollMs = Number.isFinite(within) && within >= 1 ? Math.min(LONG_POLL_MS, within * 1000) : LONG_POLL_MS;
      const closed = new AbortController();
      response.on("close", () => closed.abort());
      void slots.acquire(key, name, owner, pollMs, closed.signal).then((holder) => {
        if (holder) {
          holder.pid = pid;
          if (!holder.pids.includes(pid)) holder.pids = [pid];
          hooks.changed();
        }
        reply(200, holder ? `granted ${holder.id}` : `wait ${hooks.waiting(key).replace(/\s+/g, " ")}`);
      });
      return;
    }
    if (url.pathname === "/release") {
      const rc = url.searchParams.get("rc");
      const holder = slots.release(url.searchParams.get("id") ?? "");
      if (holder) hooks.changed();
      const note = holder ? hooks.released(holder, rc === null || rc === "" ? undefined : Number(rc)) : undefined;
      return reply(200, note?.replace(/\s+/g, " ") ?? "");
    }
    reply(404, "not found");
  });
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolveClose) => {
        server.closeAllConnections();
        server.close(() => resolveClose());
      }),
  };
}

const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * Body shared by the shims and the wrapper: `real` and `name` are set before it. Waits at most
 * `maxWait` seconds (OCTOSWARM_HEAVY_MAX_WAIT overrides it; 0 waits as long as it takes), then
 * parks its ticket and exits with QUEUED_EXIT. A refused ticket exits with REFUSED_EXIT.
 *
 * Once granted it runs the command with OCTOSWARM_HEAVY_ID set to the slot (for container labels
 * and detached processes) and waits for it. INT, TERM and HUP are passed on as TERM. SIGUSR1, sent
 * by the runaway watch when the command it stopped does not die (stuck in the kernel), ends the
 * wait, so the agent's tool call returns with the reason instead of hanging with it.
 */
function shimBody(url: string, headerFile: string, maxWaitSeconds: number): string {
  return `url=${quote(url)}
hdr=${quote(headerFile)}
if [ -n "\${OCTOSWARM_HEAVY_HELD:-}" ] || [ ! -r "$hdr" ] || ! command -v curl >/dev/null 2>&1; then exec "$real" "$@"; fi
max=\${OCTOSWARM_HEAVY_MAX_WAIT:-${Math.max(0, Math.floor(maxWaitSeconds))}}
case $max in ''|*[!0-9]*) max=${Math.max(0, Math.floor(maxWaitSeconds))} ;; esac
t=
[ -n "\${OCTOSWARM_AGENT_ID:-}" ] && t=$(printf '%s\\n' "$PWD" "$real" "$@" | cksum | cut -d' ' -f1)
q="name=$name&pid=$$&agent=\${OCTOSWARM_AGENT_ID:-}&ticket=$t"
start=$(date +%s)
n=0
id=
while [ -z "$id" ]; do
  w=25
  if [ "$max" -gt 0 ]; then
    left=$((start + max - $(date +%s)))
    if [ "$left" -le 0 ]; then
      r=$(curl -fsS --max-time 5 -H "@$hdr" "$url/park?$q&waited=$(($(date +%s) - start))" 2>/dev/null) || exec "$real" "$@"
      case $r in
        granted\\ *) id=\${r#granted }; break ;;
        queued\\ *) printf 'octoswarm: %s\\n' "\${r#queued }" >&2; exit ${QUEUED_EXIT} ;;
        refused\\ *) printf 'octoswarm: %s\\n' "\${r#refused }" >&2; exit ${REFUSED_EXIT} ;;
        *) exec "$real" "$@" ;;
      esac
    fi
    [ "$left" -lt "$w" ] && w=$left
  fi
  r=$(curl -fsS --max-time $((w + 15)) -H "@$hdr" "$url/acquire?$q&within=$w" 2>/dev/null) || exec "$real" "$@"
  case $r in
    granted\\ *) id=\${r#granted } ;;
    wait\\ *) [ $((n % 4)) -eq 0 ] && printf 'octoswarm: %s\\n' "\${r#wait }" >&2; n=$((n + 1)) ;;
    refused\\ *) printf 'octoswarm: %s\\n' "\${r#refused }" >&2; exit ${REFUSED_EXIT} ;;
    *) exec "$real" "$@" ;;
  esac
done
exec 3<&0
OCTOSWARM_HEAVY_HELD=1 OCTOSWARM_HEAVY_ID=$id "$real" "$@" <&3 3<&- &
child=$!
exec 3<&-
stopped=
trap 'stopped=1' USR1
trap 'kill -TERM "$child" 2>/dev/null' INT TERM HUP
while :; do
  wait "$child"
  rc=$?
  if [ -n "$stopped" ]; then rc=137; break; fi
  kill -0 "$child" 2>/dev/null || break
done
trap - USR1 INT TERM HUP
m=$(curl -fsS --max-time 5 -H "@$hdr" "$url/release?id=$id&rc=$rc" 2>/dev/null)
[ -n "$m" ] && printf 'octoswarm: %s\\n' "$m" >&2
exit $rc
`;
}

export function shimScript(name: string, real: string, url: string, headerFile: string, maxWaitSeconds = 0): string {
  return `#!/bin/sh
# ${SHIM_MARKER} for ${name} (generated by the run; see docs/resources.md).
# Waits while the machine is short of memory, then runs the real command with its exit code.
real=${quote(real)}
name=${quote(name)}
${shimBody(url, headerFile, maxWaitSeconds)}`;
}

export function wrapperScript(url: string, headerFile: string, maxWaitSeconds = 0): string {
  return `#!/bin/sh
# ${SHIM_MARKER}: ${WRAPPER_NAME} <command> [args...] runs any heavy command through a slot.
[ $# -gt 0 ] || { echo "usage: ${WRAPPER_NAME} <command> [args...]" >&2; exit 2; }
real=$1
shift
name=$(basename "\${OCTOSWARM_HEAVY_NAME:-$real}" | tr -c 'A-Za-z0-9._+\\n-' _ | cut -c1-64)
${shimBody(url, headerFile, maxWaitSeconds)}`;
}

function isShim(path: string): boolean {
  try {
    return readFileSync(path, "utf8").slice(0, 200).includes(SHIM_MARKER);
  } catch {
    return false;
  }
}

/** The first executable named `name` on `pathEnv`, skipping `skipDir` and other runs' shims. */
export function findExecutable(name: string, pathEnv: string, skipDir: string): string | undefined {
  for (const entry of pathEnv.split(delimiter)) {
    if (!entry || resolve(entry) === resolve(skipDir)) continue;
    const candidate = join(entry, name);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
    } catch {
      continue;
    }
    if (!isShim(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Writes `<dir>/bin/<command>` shims for every heavy command found on PATH, the wrapper, and the
 * 0600 header file holding the endpoint's credential. Returns the real paths and what was missing.
 */
export function installShims(dir: string, commands: readonly string[], pathEnv: string, url: string, token: string, maxWaitSeconds = 0): { binDir: string; installed: Record<string, string>; missing: string[] } {
  const binDir = join(dir, "bin");
  rmSync(binDir, { recursive: true, force: true });
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const headerFile = join(dir, "header");
  writeFileSync(headerFile, `Authorization: Bearer ${token}\n`, { mode: 0o600 });
  chmodSync(headerFile, 0o600);
  const installed: Record<string, string> = {};
  const missing: string[] = [];
  for (const name of commands) {
    if (!NAME_PATTERN.test(name)) continue;
    const real = findExecutable(name, pathEnv, binDir);
    if (!real) {
      missing.push(name);
      continue;
    }
    writeFileSync(join(binDir, name), shimScript(name, real, url, headerFile, maxWaitSeconds), { mode: 0o755 });
    installed[name] = real;
  }
  writeFileSync(join(binDir, WRAPPER_NAME), wrapperScript(url, headerFile, maxWaitSeconds), { mode: 0o755 });
  return { binDir, installed, missing };
}

export function newToken(): string {
  return randomBytes(24).toString("hex");
}

export function removeShims(dir: string): void {
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
}
