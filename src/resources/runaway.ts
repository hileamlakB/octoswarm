/**
 * Runaway processes. Heavy-command slots decide what may start; this watches what is running. A
 * heavy command (one holding a slot) is a runaway when it:
 *
 * - uses more than `heavy.maxCommandGB` (processes and containers together),
 * - runs past `heavy.maxCommandMinutes`,
 * - makes no progress (no CPU) for `reaper.hungMinutes` while memory is under pressure, or
 * - uses more than `reaper.estimateFactor` times its learned estimate while pressure is severe
 *   (the working set at memory.high, or the hard level, for `reaper.pressureGraceMinutes`).
 *
 * An agent is a runaway when its processes and containers together use more than
 * `reaper.maxAgentGB`; then its largest tool is stopped (never the agent's own CLI). A tool in
 * uninterruptible sleep with no CPU for `hungMinutes` while memory is under pressure is stopped
 * too. Gates and other checks holding slots are never stopped here: their own timeout does that.
 *
 * Memory is attributed without cgroups (which need a delegated subtree the run's user rarely has):
 * the anonymous RSS of each process in the owner's tree, found by the markers every agent, gate and
 * heavy command carries in its environment (scan.ts), plus the working set of containers labelled
 * for the owner or started by a `docker run --name` in its tree (containers.ts). The same numbers
 * feed the heavy commands' estimates, so admission learns what a command really costs.
 *
 * Stopping: SIGTERM, `processes.graceSeconds`, SIGKILL; containers get `docker stop -t 10`, then
 * `docker kill`. The agent is told why: a heavy command's shim prints the reason when it returns
 * (SIGUSR1 makes it return when the command is stuck in the kernel), and the agent gets a message.
 */
import { readFileSync } from "node:fs";
import type { HeavyConfig, ReaperConfig } from "../config/config.js";
import type { EventLog } from "../events/log.js";
import type { ProcessReapedEvent, RunawayReason } from "../events/types.js";
import { logger } from "../log.js";
import { ContainerProbe, type ContainerInfo, type ContainerUsage } from "../processes/containers.js";
import { formatBytes } from "../processes/describe.js";
import type { ProcessReaper } from "../processes/reaper.js";
import { ancestry, childrenOf, dockerRunName, scanProcesses, type ProcInfo, type ProcTable } from "../processes/scan.js";
import { estimateKeyOf, reapSignature, type HeavyHolder, type HeavySlots } from "./heavy.js";

const GB = 1024 ** 3;
const MINUTE_MS = 60_000;
/** A command stopped for its estimate uses at least this much; small ones are never worth it. */
const ESTIMATE_FLOOR_BYTES = GB;
/** Less CPU than this share of one core over the window counts as no progress. */
const HUNG_CPU_SHARE = 0.01;
/** Before a command finished once, its time limit; then five typical runs, at least 30 minutes. */
const FIRST_RUN_MINUTES = 120;
const MIN_TIMEOUT_MINUTES = 30;
const TYPICAL_RUNS = 5;
const PAGE_BYTES = 4096;

/** Memory pressure as the runaway rules see it. */
export interface PressureView {
  /** Memory is above the soft mark or tasks stall on it. */
  pressure: boolean;
  /** The working set has been at memory.high (or the level hard) for `pressureGraceMinutes`. */
  severe: boolean;
  /** The memory limit the run lives under. */
  limitBytes: number;
}

/** The default heavy command limit: an eighth of memory, or half of it up to 8 GB on small machines. */
export function autoCommandLimitBytes(limitBytes: number): number {
  return Math.max(Math.min(limitBytes / 2, 8 * GB), limitBytes / 8);
}

/** Bytes one heavy command may use; 0: no limit. */
export function commandLimitBytes(heavy: Pick<HeavyConfig, "maxCommandGB">, limitBytes: number): number {
  return heavy.maxCommandGB === undefined ? autoCommandLimitBytes(limitBytes) : heavy.maxCommandGB * GB;
}

/** Bytes one agent's processes and containers may use together; 0: no limit. */
export function agentLimitBytes(reaper: Pick<ReaperConfig, "maxAgentGB">, heavy: Pick<HeavyConfig, "maxCommandGB">, limitBytes: number): number {
  if (reaper.maxAgentGB !== undefined) return reaper.maxAgentGB * GB;
  return 1.5 * (commandLimitBytes(heavy, limitBytes) || autoCommandLimitBytes(limitBytes));
}

/** How long a heavy command may run, given its typical run; 0: no limit. */
export function commandTimeoutMs(heavy: Pick<HeavyConfig, "maxCommandMinutes">, typicalMs: number | undefined): number {
  if (heavy.maxCommandMinutes !== undefined) return heavy.maxCommandMinutes * MINUTE_MS;
  return typicalMs === undefined ? FIRST_RUN_MINUTES * MINUTE_MS : Math.max(MIN_TIMEOUT_MINUTES * MINUTE_MS, TYPICAL_RUNS * typicalMs);
}

/** CPU samples per subject, to tell how long it has made no progress. */
export class ProgressTracker {
  private readonly samples = new Map<string, { at: number; cpu: number; d: boolean }[]>();

  /**
   * Records a sample and returns how long `key` has gone without progress: under 1% of a core
   * since then (and, with `requireD`, in uninterruptible sleep at every sample since). 0 when it
   * progressed or its CPU is unknown.
   */
  record(key: string, at: number, cpuSeconds: number | undefined, d: boolean, requireD: boolean, keepMs: number): number {
    if (cpuSeconds === undefined) {
      this.samples.delete(key);
      return 0;
    }
    const list = this.samples.get(key) ?? [];
    list.push({ at, cpu: cpuSeconds, d });
    while (list.length > 2 && list[1]!.at <= at - keepMs) list.shift();
    this.samples.set(key, list);
    let stalled = 0;
    for (let index = list.length - 2; index >= 0; index--) {
      const sample = list[index]!;
      if (requireD && !list[index + 1]!.d) break;
      if (cpuSeconds - sample.cpu > (HUNG_CPU_SHARE * (at - sample.at)) / 1000) break;
      if (requireD && !sample.d) break;
      stalled = at - sample.at;
    }
    return stalled;
  }

  /** Forgets every key not in `live`. */
  keep(live: Set<string>): void {
    for (const key of [...this.samples.keys()]) if (!live.has(key)) this.samples.delete(key);
  }
}

export interface RunawayDeps {
  /** Every process, with the run's markers. */
  scan(): Promise<ProcTable>;
  /** Anonymous resident memory of a process (what it adds to the working set). */
  anonBytes(info: ProcInfo): number;
  signal(pid: number, signal: NodeJS.Signals): boolean;
  now(): number;
  /** Clock ticks per second of `cpuTicks`. */
  clockTicks: number;
  selfPid: number;
}

function linuxAnon(pid: number): number | undefined {
  try {
    const [, resident, shared] = readFileSync(`/proc/${pid}/statm`, "utf8").split(" ").map(Number);
    return Math.max(0, (resident ?? 0) - (shared ?? 0)) * PAGE_BYTES;
  } catch {
    return undefined;
  }
}

export const nodeRunawayDeps: RunawayDeps = {
  scan: () => scanProcesses(true),
  anonBytes: (info) => (process.platform === "linux" ? (linuxAnon(info.pid) ?? info.rssBytes) : info.rssBytes),
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
      return true;
    } catch {
      return false;
    }
  },
  now: () => Date.now(),
  clockTicks: 100,
  selfPid: process.pid,
};

/** One thing that may be stopped: a heavy command, or one tool (process subtree or container) of an agent. */
interface Subject {
  key: string;
  kind: "heavy" | "agent";
  owner: string;
  agentId?: string;
  name: string;
  since: number;
  bytes: number;
  cpuSeconds?: number;
  dState: boolean;
  /** Selects its processes again from a fresh table, for the stop. */
  select: (table: ProcTable) => ProcInfo[];
  containers: string[];
  holder?: HeavyHolder;
}

interface Runaway {
  subject: Subject;
  reason: RunawayReason;
  limitBytes?: number;
  limitMs?: number;
  /** For an agent over its limit: the agent's total. */
  agentBytes?: number;
}

export interface RunawayOptions {
  reaper: ReaperConfig;
  heavy: HeavyConfig;
  slots?: HeavySlots;
  processes: ProcessReaper;
  log: EventLog;
  view: () => PressureView | undefined;
  /** Measure and stop containers (`processes.docker`). */
  docker: boolean;
  probe?: ContainerProbe;
  deps?: RunawayDeps;
  taskOf?: (agentId: string) => string | undefined;
  /** Tells an agent (its inbox) why one of its tools was stopped. */
  notify?: (agentId: string, subject: string, body: string) => void;
  /** Times a heavy command's signature (`reapSignature`) was stopped before in this run. */
  repeats?: (signature: string) => number;
  /** Each look: every agent's memory (processes and containers) without its heavy commands (`resources.admission.fit`). */
  onFootprints?: (base: Map<string, number>) => void;
}

export class RunawayWatch {
  private readonly progress = new ProgressTracker();
  private readonly firstSeen = new Map<string, number>();
  /** Subjects being stopped, or stopped and still around (a command stuck in the kernel is not stopped twice). */
  private readonly reaping = new Set<string>();
  private readonly probe: ContainerProbe;
  private readonly deps: RunawayDeps;
  private timer?: NodeJS.Timeout;
  private ticking?: Promise<void>;

  constructor(private readonly options: RunawayOptions) {
    this.probe = options.probe ?? new ContainerProbe();
    this.deps = options.deps ?? nodeRunawayDeps;
  }

  start(periodMs: number): void {
    if (!this.options.reaper.enabled || this.timer) return;
    this.timer = setInterval(() => void this.tick(), periodMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One look at everything running (what the timer does). Concurrent calls share one look. */
  tick(): Promise<void> {
    this.ticking ??= this.look()
      .catch((error) => logger.warn("Could not check running processes for runaways", { error: error instanceof Error ? error.message : String(error) }))
      .finally(() => {
        this.ticking = undefined;
      });
    return this.ticking;
  }

  private async look(): Promise<void> {
    const { slots, processes, reaper } = this.options;
    const holders = slots?.running() ?? [];
    const agents = processes.tracked().filter((owner) => !owner.startsWith("gate:"));
    if (holders.length === 0 && agents.length === 0) return;
    const now = this.deps.now();
    const table = await this.deps.scan();
    const shielded = ancestry(table, this.deps.selfPid);
    const children = childrenOf(table);
    const containers = this.options.docker && this.probe.usable() ? await this.probe.list() : [];

    // Each holder's processes: the shim's descendants (a check's whole trees) and what carries its slot id.
    const holderPids = new Map<string, ProcInfo[]>();
    const holderOf = new Map<number, HeavyHolder>();
    for (const holder of holders) {
      const members = this.holderMembers(table, children, shielded, holder);
      holderPids.set(holder.id, members);
      for (const info of members) holderOf.set(info.pid, holder);
    }

    // Each agent's processes, cut into tools: subtrees under its CLI, and processes that detached.
    const agentMembers = new Map<string, ProcInfo[]>();
    const unitOf = new Map<number, string>();
    const units = new Map<string, { owner: string; top: ProcInfo; pids: ProcInfo[]; containers: string[] }>();
    for (const owner of agents) {
      const members = processes.membersOf(table, owner).filter((info) => !shielded.has(info.pid));
      agentMembers.set(owner, members);
      const byPid = new Map(members.map((info) => [info.pid, info]));
      const roots = new Set(processes.rootsOf(owner));
      for (const info of members) {
        if (roots.has(info.pid)) continue;
        let top = info;
        while (byPid.has(top.ppid) && !roots.has(top.ppid)) top = byPid.get(top.ppid)!;
        const key = `tool:${owner}:${top.pid}:${top.start}`;
        const unit = units.get(key) ?? { owner, top, pids: [], containers: [] };
        unit.pids.push(info);
        units.set(key, unit);
        unitOf.set(info.pid, key);
      }
    }

    // Containers: by label, else by the `docker run --name` that started them.
    const runId = processes.runId;
    const named = new Map<string, number>();
    for (const info of table.values()) {
      const name = info.argv ? dockerRunName(info.argv) : undefined;
      if (name && (holderOf.has(info.pid) || unitOf.has(info.pid))) named.set(name, info.pid);
    }
    const holderContainers = new Map<string, ContainerInfo[]>();
    const agentContainers = new Map<string, ContainerInfo[]>();
    const add = <K>(map: Map<K, ContainerInfo[]>, key: K, item: ContainerInfo): void => void map.set(key, [...(map.get(key) ?? []), item]);
    for (const container of containers) {
      const ours = container.run === runId;
      const holder = ours && container.heavy ? holders.find((item) => item.id === container.heavy) : undefined;
      if (holder) {
        add(holderContainers, holder.id, container);
        continue;
      }
      if (ours && container.owner) {
        if (container.owner.startsWith("gate:")) {
          const gate = holders.find((item) => item.gate && item.pids.some((pid) => table.get(pid)?.owner === container.owner));
          if (gate) add(holderContainers, gate.id, container);
          continue;
        }
        const own = holders.filter((item) => !item.gate && item.agentId === container.owner);
        if (own.length === 1) {
          add(holderContainers, own[0]!.id, container);
          continue;
        }
        if (agents.includes(container.owner)) {
          add(agentContainers, container.owner, container);
          continue;
        }
      }
      const starter = named.get(container.name);
      if (starter === undefined) continue;
      const byName = holderOf.get(starter);
      if (byName) add(holderContainers, byName.id, container);
      else {
        const unit = units.get(unitOf.get(starter)!);
        if (unit) {
          unit.containers.push(container.id);
          add(agentContainers, unit.owner, container);
        }
      }
    }
    const measured = [...holderContainers.values(), ...agentContainers.values()].flat();
    const usage = measured.length > 0 ? await this.probe.usage(measured.map((item) => item.id)) : new Map<string, ContainerUsage>();
    const containerSum = (items: readonly ContainerInfo[]): { bytes: number; cpu?: number; d: boolean } => {
      let bytes = 0;
      let cpu: number | undefined = 0;
      let d = false;
      for (const item of items) {
        const used = usage.get(item.id);
        bytes += used?.bytes ?? 0;
        cpu = cpu === undefined || used?.cpuSeconds === undefined ? undefined : cpu + used.cpuSeconds;
        d ||= used?.dState ?? false;
      }
      return { bytes, cpu, d };
    };
    const processSum = (items: readonly ProcInfo[]): { bytes: number; cpu?: number; d: boolean } => {
      let bytes = 0;
      let cpu: number | undefined = 0;
      let d = false;
      for (const info of items) {
        bytes += this.deps.anonBytes(info);
        cpu = cpu === undefined || info.cpuTicks === undefined ? undefined : cpu + info.cpuTicks / this.deps.clockTicks;
        d ||= info.state === "D";
      }
      return { bytes, cpu, d };
    };

    const subjects: Subject[] = [];
    for (const holder of holders) {
      const members = holderPids.get(holder.id) ?? [];
      const own = holderContainers.get(holder.id) ?? [];
      const procs = processSum(members);
      const boxed = containerSum(own);
      const roots = holder.gate ? holder.pids : holder.pid !== undefined ? [holder.pid] : [];
      const inTree = new Set(roots.flatMap((pid) => [pid, ...this.descendants(children, pid)]));
      const detached = processSum(members.filter((info) => !inTree.has(info.pid))).bytes;
      // Admission feedback: what the command costs outside its own tree counts toward its peak and estimate.
      slots?.setExternal(holder.id, boxed.bytes + detached, procs.bytes + boxed.bytes);
      if (holder.gate) continue;
      subjects.push({
        key: `heavy:${holder.id}`,
        kind: "heavy",
        owner: holder.agentId ?? `heavy:${holder.id}`,
        ...(holder.agentId ? { agentId: holder.agentId } : {}),
        name: holder.name,
        since: holder.since,
        bytes: procs.bytes + boxed.bytes,
        ...(procs.cpu !== undefined && boxed.cpu !== undefined ? { cpuSeconds: procs.cpu + boxed.cpu } : {}),
        dState: procs.d || boxed.d,
        select: (fresh) => this.holderMembers(fresh, childrenOf(fresh), ancestry(fresh, this.deps.selfPid), holder),
        containers: own.map((item) => item.id),
        holder,
      });
    }
    const agentTotals = new Map<string, number>();
    const tools: Subject[] = [];
    for (const [key, unit] of units) {
      if (unit.pids.some((info) => holderOf.has(info.pid))) continue;
      const procs = processSum(unit.pids);
      const boxed = containerSum(containers.filter((item) => unit.containers.includes(item.id)));
      const heaviest = [...unit.pids].sort((a, b) => this.deps.anonBytes(b) - this.deps.anonBytes(a))[0] ?? unit.top;
      const top = unit.top;
      tools.push({
        key,
        kind: "agent",
        owner: unit.owner,
        agentId: unit.owner,
        name: heaviest.name,
        since: this.seen(key, now),
        bytes: procs.bytes + boxed.bytes,
        ...(procs.cpu !== undefined && boxed.cpu !== undefined ? { cpuSeconds: procs.cpu + boxed.cpu } : {}),
        dState: procs.d || boxed.d,
        select: (fresh) => {
          const current = fresh.get(top.pid);
          return current && current.start === top.start ? [top.pid, ...this.descendants(childrenOf(fresh), top.pid)].flatMap((pid) => fresh.get(pid) ?? []) : [];
        },
        containers: unit.containers,
      });
    }
    for (const [owner, list] of agentContainers) {
      for (const container of list) {
        if (tools.some((tool) => tool.containers.includes(container.id))) continue;
        const key = `container:${owner}:${container.id}`;
        const used = usage.get(container.id);
        tools.push({ key, kind: "agent", owner, agentId: owner, name: container.name, since: this.seen(key, now), bytes: used?.bytes ?? 0, ...(used?.cpuSeconds !== undefined ? { cpuSeconds: used.cpuSeconds } : {}), dState: used?.dState ?? false, select: () => [], containers: [container.id] });
      }
    }
    for (const owner of agents) {
      const own = holders.filter((holder) => !holder.gate && holder.agentId === owner).flatMap((holder) => holderContainers.get(holder.id) ?? []);
      agentTotals.set(owner, processSum(agentMembers.get(owner) ?? []).bytes + containerSum([...own, ...(agentContainers.get(owner) ?? [])]).bytes);
    }

    if (this.options.onFootprints) {
      const base = new Map<string, number>();
      for (const [owner, total] of agentTotals) base.set(owner, Math.max(0, total - subjects.filter((item) => item.agentId === owner).reduce((sum, item) => sum + item.bytes, 0)));
      this.options.onFootprints(base);
    }
    const view = this.options.view();
    const live = new Set<string>();
    const runaways: Runaway[] = [];
    const hungMs = reaper.hungMinutes * MINUTE_MS;
    const keepMs = hungMs + 2 * MINUTE_MS;
    for (const subject of [...subjects, ...tools]) {
      live.add(subject.key);
      const stalled = this.progress.record(subject.key, now, subject.cpuSeconds, subject.dState, subject.kind === "agent", keepMs);
      if (this.reaping.has(subject.key)) continue;
      const found = this.judge(subject, stalled, view, now);
      if (found) runaways.push(found);
    }
    for (const [owner, total] of agentTotals) {
      const limit = view ? agentLimitBytes(reaper, this.options.heavy, view.limitBytes) : 0;
      if (limit <= 0 || total <= limit) continue;
      const largest = [...subjects.filter((item) => item.agentId === owner), ...tools.filter((item) => item.owner === owner)].sort((a, b) => b.bytes - a.bytes)[0];
      if (!largest || this.reaping.has(largest.key) || runaways.some((item) => item.subject.key === largest.key)) continue;
      runaways.push({ subject: largest, reason: "memory", limitBytes: limit, agentBytes: total });
    }
    this.progress.keep(live);
    for (const key of [...this.firstSeen.keys()]) if (!live.has(key)) this.firstSeen.delete(key);
    for (const key of [...this.reaping]) if (!live.has(key)) this.reaping.delete(key);
    if (runaways.length === 0) return;

    const pressure: ProcessReapedEvent["pressure"] = view?.severe ? "severe" : view?.pressure ? "pressure" : "none";
    if (view?.severe) {
      // Largest first, one at a time: freeing one may be enough. A runaway only by estimate waits for the next look.
      runaways.sort((a, b) => b.subject.bytes - a.subject.bytes);
      let byEstimate = 0;
      for (const runaway of runaways) {
        if (runaway.reason === "estimate" && byEstimate++ > 0) continue;
        await this.reap(runaway, pressure);
      }
      return;
    }
    await Promise.all(runaways.map((runaway) => this.reap(runaway, pressure)));
  }

  /** Why `subject` is a runaway, if it is. */
  private judge(subject: Subject, stalledMs: number, view: PressureView | undefined, now: number): Runaway | undefined {
    const { reaper, heavy, slots } = this.options;
    if (subject.kind === "heavy" && subject.holder) {
      const limit = view ? commandLimitBytes(heavy, view.limitBytes) : 0;
      if (limit > 0 && subject.bytes > limit) return { subject, reason: "memory", limitBytes: limit };
      const key = estimateKeyOf(subject.holder);
      const timeout = commandTimeoutMs(heavy, slots?.typicalMs(key));
      if (timeout > 0 && now - subject.since > timeout) return { subject, reason: "timeout", limitMs: timeout };
      if (reaper.hungMinutes > 0 && view?.pressure && stalledMs >= reaper.hungMinutes * MINUTE_MS) return { subject, reason: "hung", limitMs: stalledMs };
      const estimate = slots?.learnedEstimate(key);
      if (view?.severe && estimate !== undefined && subject.bytes > Math.max(estimate * reaper.estimateFactor, ESTIMATE_FLOOR_BYTES)) return { subject, reason: "estimate", limitBytes: estimate };
      return undefined;
    }
    if (reaper.hungMinutes > 0 && view?.pressure && stalledMs >= reaper.hungMinutes * MINUTE_MS) return { subject, reason: "hung", limitMs: stalledMs };
    return undefined;
  }

  private async reap(runaway: Runaway, pressure: ProcessReapedEvent["pressure"]): Promise<void> {
    const { subject } = runaway;
    const { processes, slots, log } = this.options;
    this.reaping.add(subject.key);
    try {
      const now = this.deps.now();
      const taskId = subject.agentId ? this.options.taskOf?.(subject.agentId) : undefined;
      const signature = subject.holder ? reapSignature(subject.holder.key, taskId) : undefined;
      const repeat = signature ? (this.options.repeats?.(signature) ?? 0) + 1 : undefined;
      const limit = this.options.reaper.maxRepeats;
      const again = repeat !== undefined && limit > 0 && repeat >= limit ? ` This exact command has now been stopped ${repeat} times in this task (most memory: ${formatBytes(subject.bytes)}); running it again unchanged will be refused. Change it first: smaller inputs, fewer threads or parallel jobs, a lighter mode, or split the work.` : "";
      const message = `${runawayMessage(runaway, this.options.reaper.estimateFactor, now - subject.since)}${again}`;
      if (subject.holder) slots?.markReaped(subject.holder.id, message);
      logger.warn("Stopping a runaway process", { owner: subject.owner, name: subject.name, reason: runaway.reason, used: formatBytes(subject.bytes), pressure });
      const [report, containers] = await Promise.all([processes.terminate(subject.owner, subject.select), this.probe.stop(subject.containers)]);
      const shim = subject.holder?.pid;
      // The command would not die (stuck in the kernel): its shim stops waiting so the agent's tool call returns.
      if (shim !== undefined && report.survivors > 0) this.deps.signal(shim, "SIGUSR1");
      log.append({
        type: "process_reaped",
        owner: subject.owner,
        ...(subject.agentId ? { agentId: subject.agentId } : {}),
        ...(taskId ? { taskId } : {}),
        kind: subject.kind,
        name: subject.name,
        reason: runaway.reason,
        bytes: subject.bytes,
        ...(runaway.limitBytes !== undefined ? { limitBytes: runaway.limitBytes } : {}),
        durationMs: now - subject.since,
        ...(runaway.limitMs !== undefined ? { limitMs: runaway.limitMs } : {}),
        pressure,
        message,
        processes: report.processes,
        forced: report.forced,
        survivors: report.survivors,
        ...(containers.length > 0 ? { containers } : {}),
        ...(signature ? { signature, repeat } : {}),
      });
      if (subject.agentId) {
        try {
          this.options.notify?.(subject.agentId, `Octoswarm stopped ${subject.name}`, `${message}\n\nYour tool call failed because of this, not because of your change.`);
        } catch (error) {
          logger.debug("Could not tell an agent its tool was stopped", { agent: subject.agentId, error: error instanceof Error ? error.message : String(error) });
        }
      }
    } catch (error) {
      this.reaping.delete(subject.key);
      throw error;
    }
  }

  private seen(key: string, now: number): number {
    const first = this.firstSeen.get(key) ?? now;
    this.firstSeen.set(key, first);
    return first;
  }

  /** `pid`'s descendants, `pid` excluded. */
  private descendants(children: Map<number, number[]>, pid: number): number[] {
    const out: number[] = [];
    const stack = [...(children.get(pid) ?? [])];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (seen.has(current)) continue;
      seen.add(current);
      out.push(current);
      stack.push(...(children.get(current) ?? []));
    }
    return out;
  }

  /**
   * A heavy command's processes: the descendants of its shim (the shim stays, to tell the agent),
   * or a check's whole trees, plus processes carrying its slot id and their descendants.
   */
  private holderMembers(table: ProcTable, children: Map<number, number[]>, shielded: Set<number>, holder: HeavyHolder): ProcInfo[] {
    const seeds: number[] = [];
    const runId = this.options.processes.runId;
    const sameRun = (pid: number): boolean => {
      const info = table.get(pid);
      return info !== undefined && !info.zombie && (info.run === undefined || info.run === runId);
    };
    if (holder.gate) {
      for (const pid of holder.pids) if (sameRun(pid)) seeds.push(pid, ...this.descendants(children, pid));
    } else if (holder.pid !== undefined && sameRun(holder.pid)) {
      seeds.push(...this.descendants(children, holder.pid));
    }
    for (const info of table.values()) {
      if (info.heavy === holder.id && !info.zombie && info.pid !== holder.pid) seeds.push(info.pid, ...this.descendants(children, info.pid));
    }
    const members = new Map<number, ProcInfo>();
    for (const pid of seeds) {
      const info = table.get(pid);
      if (!info || info.zombie || pid <= 1 || shielded.has(pid) || (!holder.gate && pid === holder.pid)) continue;
      members.set(pid, info);
    }
    return [...members.values()];
  }
}

const ADVICE = "Don't run it again unchanged: find out why it grew or stalled (a stuck export or import, a leak, an oversized input), make it lighter or split it, or ask for help.";

/** What the agent is told, starting "killed by Octoswarm:". */
export function runawayMessage(runaway: Runaway, estimateFactor: number, durationMs: number): string {
  const { subject, reason } = runaway;
  const used = formatBytes(subject.bytes);
  const minutes = (ms: number): string => `${Math.max(1, Math.round(ms / MINUTE_MS))} min`;
  let why: string;
  if (reason === "memory" && runaway.agentBytes !== undefined) {
    why = `your processes and containers used ${formatBytes(runaway.agentBytes)} together, over the ${formatBytes(runaway.limitBytes ?? 0)} limit per agent (resources.reaper.maxAgentGB); stopped ${subject.name} (${used}), your largest`;
  } else if (reason === "memory") {
    why = `${subject.name} used ${used}, over the ${formatBytes(runaway.limitBytes ?? 0)} limit for one heavy command (resources.heavy.maxCommandGB)`;
  } else if (reason === "estimate") {
    why = `${subject.name} used ${used}, over ${estimateFactor}x its usual ${formatBytes(runaway.limitBytes ?? 0)}, while the machine was out of memory`;
  } else if (reason === "timeout") {
    why = `${subject.name} ran ${minutes(durationMs)}, past its ${minutes(runaway.limitMs ?? 0)} limit (resources.heavy.maxCommandMinutes)`;
  } else {
    why = `${subject.name} hung ${minutes(runaway.limitMs ?? 0)} (no CPU progress${subject.dState ? ", stuck in uninterruptible I/O" : ""}) while memory was under pressure, using ${used}`;
  }
  return `killed by Octoswarm: ${why}. ${ADVICE}`;
}
