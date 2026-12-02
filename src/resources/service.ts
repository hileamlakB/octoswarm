/**
 * The run's view of its machine: samples the real limits and free disk space every few seconds,
 * holds admission of new agents and spawns under pressure (never stopping running ones), brokers heavy-process
 * slots, notices OOM kills, and phrases headroom for agents, the planner and the dashboard.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { ResourcesConfig } from "../config/config.js";
import type { EventLog } from "../events/log.js";
import { logger } from "../log.js";
import { assess, assessDisk, diskFloor, diskText, gb, maxLevel, type DiskPressure, type Pressure, type PressureLevel } from "./governor.js";
import { GateLimit, type GateLimitSettings } from "./gate-limit.js";
import type { AgentFootprints } from "./admission.js";
import { HeavySlots, installShims, newToken, refusalText, removeShims, startHeavyEndpoint, taskEstimateKey, WRAPPER_NAME, type CriticalGate, type HeavyBudget, type HeavyEndpoint, type HeavyHolder, type Rank, type Starvation } from "./heavy.js";
import { alive, linuxTreeRss, processTable, treeSizes } from "./procs.js";
import type { PressureView } from "./runaway.js";
import { nodeHost, sampleResources, type ResourceHost, type ResourceSample } from "./sample.js";

/** A status line is logged at most this often while numbers move, and at least this often otherwise. */
const STATUS_MIN_MS = 30_000;
const STATUS_MAX_MS = 5 * 60_000;
/** A SIGKILLed heavy command this close to a new OOM kill is named as its victim. */
const KILL_WINDOW_MS = 60_000;
const SIGKILL_EXIT = 137;
/** The working set this close to memory.high counts as at the high mark (the kernel throttles there). */
const HIGH_MARK_SHARE = 0.95;

export interface ResourceCounts {
  runningAgents: number;
  queuedTasks: number;
  queuedSpawns: number;
}

/** What agents see in tool results: plain numbers and, near the limits, what to do. */
export interface Headroom {
  memory: string;
  processes?: string;
  /** Free space on the tightest filesystem the run writes to. */
  disk?: string;
  cpu: string;
  runningAgents: number;
  queuedTasks: number;
  queuedSpawns: number;
  admission: "open" | "paused";
  heavyCommands?: string;
  warning?: string;
}

const count = (value: number): string => value.toLocaleString("en-US");

/** How a check asks for a heavy slot (see `ResourceService.hold`). */
export interface HoldOptions {
  rank?: Rank;
  lane?: "integration";
  estimateKey?: string;
  critical?: CriticalGate;
}

export class ResourceService {
  readonly heavy?: HeavySlots;
  /** The run's level: the worse of memory (and processes) and disk. */
  level: PressureLevel = "ok";
  /** Set by the orchestrator: what is running and waiting. */
  counts: () => ResourceCounts = () => ({ runningAgents: 0, queuedTasks: 0, queuedSpawns: 0 });
  /** Set by the orchestrator: where the run writes (repository, worktrees, run directory), for free disk space. */
  diskPaths: string[] = [];
  /** Called after the level changes. */
  onLevel?: (previous: PressureLevel, level: PressureLevel, reason: string) => void;
  /**
   * Set by the run: whether a ticketed heavy command must not run again unchanged
   * (`resources.reaper.maxRepeats`); `stopped` is the refusal its own stops since its last clean run call for.
   */
  refuse?: (key: string, name: string, agentId: string | undefined, stopped: string | undefined) => string | undefined;
  /** Set by the run: a ticketed heavy command ran to its end without being stopped. */
  ranClean?: (key: string, agentId: string | undefined) => void;
  /** Set by the run: an agent's task, so its heavy commands are estimated per task. */
  taskOf?: (agentId: string) => string | undefined;
  /** Set by the run: agents' measured footprints, so one more agent starts only while it fits (`resources.admission.fit`). */
  footprints?: AgentFootprints;
  private latest?: ResourceSample;
  private pressure?: Pressure;
  /** Memory and processes alone, without disk. */
  memoryLevel: PressureLevel = "ok";
  private disk?: DiskPressure;
  private timer?: NodeJS.Timeout;
  private endpoint?: HeavyEndpoint;
  private binDir?: string;
  private basePath?: string;
  private shims: Record<string, string> = {};
  private readonly waiters = new Set<() => void>();
  private lastLogged?: { at: number; memoryPercent: number; pids?: number; diskPercent?: number; key: string };
  private oomBaseline?: number;
  private lastOomAt = 0;
  private oomTotal = 0;
  private readonly recentKills: { at: number; name: string; agentId?: string }[] = [];
  private ticking?: Promise<void>;
  private warned = false;
  private readonly gateLimit: GateLimit;
  /** Since when the working set has been at memory.high (or memory at the hard level), for severe pressure. */
  private highSince?: number;

  constructor(
    readonly config: ResourcesConfig,
    private readonly log: EventLog,
    private readonly dir: string,
    private readonly host: ResourceHost = nodeHost,
  ) {
    this.gateLimit = new GateLimit(config.heavy);
    if (config.heavy.enabled) this.heavy = new HeavySlots(config.heavy.defaultEstimateMB * 1024 * 1024, () => this.budget(), heavyHoldMs(config.heavy.maxWaitSeconds), config.heavy.starvedGateMinutes * 60_000);
  }

  /** Takes the first sample, installs the heavy-command shims and starts sampling. */
  async start(pathEnv: string | undefined): Promise<void> {
    await this.tick();
    if (this.heavy && pathEnv && process.platform !== "win32") {
      try {
        const token = newToken();
        this.endpoint = await startHeavyEndpoint(this.heavy, token, {
          waiting: (key) => `${this.heavy!.waitingText(key)} ${[this.memoryText(), this.diskLow() ? this.diskText() : undefined].filter(Boolean).join("; ")}.`,
          queued: (key, waited) => this.heavy!.queuedText(key, waited, this.config.heavy.maxWaitSeconds),
          released: (holder, exitCode) => this.released(holder, exitCode),
          changed: () => this.logStatus(false),
          refused: (key, name, agentId) => {
            const stopped = refusalText(this.heavy!, key, this.config.reaper.maxRepeats);
            return this.refuse ? this.refuse(key, name, agentId, stopped) : stopped;
          },
          estimateKey: (name, agentId) => {
            const taskId = agentId ? this.taskOf?.(agentId) : undefined;
            return taskId ? taskEstimateKey(name, taskId) : undefined;
          },
        });
        const shims = installShims(this.dir, this.config.heavy.commands, pathEnv, this.endpoint.url, token, this.config.heavy.maxWaitSeconds);
        this.binDir = shims.binDir;
        this.basePath = pathEnv;
        this.shims = shims.installed;
        logger.info("Heavy commands wait for memory through shims on agents' PATH", { shims: Object.keys(shims.installed).join(",") || "none", notFound: shims.missing.join(",") || undefined });
      } catch (error) {
        logger.warn("Could not set up heavy-command slots; heavy commands run without waiting", { error: error instanceof Error ? error.message : String(error) });
      }
    }
    this.timer = setInterval(() => void this.tick(), this.config.sampleSeconds * 1000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const wake of [...this.waiters]) wake();
    await this.endpoint?.close();
    this.endpoint = undefined;
    if (this.binDir) removeShims(this.dir);
    this.binDir = undefined;
  }

  /** Environment for one agent process: the shims first on its PATH (default: the orchestrator's), and who it is. */
  envFor(agentId: string, path = this.basePath): Record<string, string> {
    return { OCTOSWARM_AGENT_ID: agentId, ...(this.binDir && path !== undefined ? { PATH: `${this.binDir}:${path}` } : {}) };
  }

  /** Shimmed command names with the executables they run. */
  shimmed(): Record<string, string> {
    return { ...this.shims };
  }

  /** Samples now (also what the timer does). Concurrent calls share one sample. */
  tick(): Promise<void> {
    this.ticking ??= this.sample().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }

  private async sample(): Promise<void> {
    let sample: ResourceSample;
    try {
      sample = await sampleResources(this.host, Date.now(), this.config.disk.enabled ? [...this.diskPaths, ...this.config.disk.paths] : []);
    } catch (error) {
      if (!this.warned) logger.warn("Could not read memory and process limits", { error: error instanceof Error ? error.message : String(error) });
      this.warned = true;
      return;
    }
    this.latest = sample;
    const previous = this.level;
    this.pressure = assess(this.memoryLevel, sample, this.config);
    this.memoryLevel = this.pressure.level;
    this.disk = this.config.disk.enabled ? assessDisk(this.disk?.level ?? "ok", sample.disk ?? [], this.config.disk) : undefined;
    this.level = maxLevel(this.memoryLevel, this.disk?.level ?? "ok");
    const high = sample.memory.highBytes;
    const atHigh = this.memoryLevel === "hard" || (high !== undefined && sample.memory.usedBytes >= high * HIGH_MARK_SHARE);
    this.highSince = atHigh ? (this.highSince ?? sample.at) : undefined;
    this.checkOom(sample);
    this.stepGateLimit(sample);
    this.measureHeavy();
    this.checkStarvation();
    if (previous !== this.level) {
      const reasons = [...(this.memoryLevel !== "ok" ? this.pressure.reasons : []), ...(this.disk?.reasons ?? [])];
      const reason = reasons.join("; ") || [this.memoryText(), this.diskText()].filter(Boolean).join(", ");
      this.log.append({ type: "resource_admission", level: this.level, previous, paused: this.level !== "ok", reason });
      logger.info(this.level === "ok" ? "Resources recovered; starting queued agents again" : this.level === "soft" ? "Near the machine's limits; new agents and spawns wait" : "At the machine's limits; heavy commands wait too", { level: this.level, reason });
      this.onLevel?.(previous, this.level, reason);
      for (const wake of [...this.waiters]) wake();
    }
    this.logStatus(previous !== this.level);
  }

  /** Applies changed gate-slot settings (a reloaded config) without a restart. */
  configureGates(settings: GateLimitSettings): void {
    const before = this.gateLimitNow();
    Object.assign(this.config.heavy, { gateCpuPercent: settings.gateCpuPercent, gateStepSeconds: settings.gateStepSeconds });
    for (const key of ["maxGates", "minGates"] as const) {
      if (settings[key] === undefined) delete this.config.heavy[key];
      else this.config.heavy[key] = settings[key];
    }
    this.gateLimit.configure(this.config.heavy);
    logger.info("Gate slot settings changed", { maxGates: settings.maxGates ?? "auto", minGates: settings.minGates, gateCpuPercent: settings.gateCpuPercent, limit: this.gateLimitNow(), before });
    this.heavy?.pump();
    this.logStatus(true);
  }

  private gateLimitNow(): number | undefined {
    return this.latest ? this.gateLimit.current(this.latest.cpu.quotaCores ?? this.latest.cpu.cores) : undefined;
  }

  private stepGateLimit(sample: ResourceSample): void {
    if (!this.heavy || !this.config.heavy.gates) return;
    const before = this.gateLimit.current(sample.cpu.quotaCores ?? sample.cpu.cores);
    const ok = this.level === "ok" && !(this.pressure?.stalled ?? false);
    const after = this.gateLimit.update({ cores: sample.cpu.quotaCores ?? sample.cpu.cores, loadCores: sample.cpu.cores, load1: sample.cpu.load1, ok }, this.heavy.gateCounts(), Date.now());
    if (after === before) return;
    logger.info(after > before ? "Admitting another merge check" : "Admitting fewer merge checks", { limit: after, before, reason: this.gateLimit.reason });
    this.heavy.pump();
  }

  private measureHeavy(): void {
    const heavy = this.heavy;
    const snapshot = heavy?.snapshot();
    if (!heavy || !snapshot || (snapshot.running === 0 && snapshot.waiting === 0)) return;
    if (process.platform === "linux") {
      heavy.observe((holder) => {
        for (const pid of holder.pids.length > 0 ? holder.pids : holder.pid ? [holder.pid] : []) {
          const size = linuxTreeRss(pid);
          if (size) return size;
        }
        return undefined;
      }, alive);
      return;
    }
    void processTable().then((table) => {
      heavy.observe((holder) => {
        const root = holder.pids.find((pid) => table.has(pid));
        return root === undefined ? undefined : { bytes: treeSizes(table, [root]).get(root) ?? 0, pids: [root] };
      }, alive);
    });
  }

  /** Records a critical check that starved for memory (agents' heavy commands are held back), and its start. */
  private checkStarvation(): void {
    const { paused, resumed } = this.heavy?.checkStarvation() ?? {};
    const limitBytes = this.latest?.memory.limitBytes ?? 0;
    const record = (phase: "paused" | "resumed", starvation: Starvation): void => {
      this.log.append({ type: "promotion_starved", phase, ...starvation, limitBytes });
    };
    if (resumed) {
      logger.info("The starving check started; agents' heavy commands start again", { gate: resumed.gate, waitedMinutes: Math.round(resumed.waitedMs / 60_000) });
      record("resumed", resumed);
    }
    if (paused) {
      logger.warn("A check the run needs has waited too long for memory; agents' heavy commands wait until it starts", {
        gate: paused.gate,
        waitedMinutes: Math.round(paused.waitedMs / 60_000),
        memory: this.memoryText(),
        needsGb: gb(paused.estimateBytes),
        softGb: gb(paused.softBytes),
        agentCommandsRunning: paused.agentCommandsRunning,
      });
      record("paused", paused);
    }
  }

  private checkOom(sample: ResourceSample): void {
    if (sample.oomKills === undefined) return;
    if (this.oomBaseline === undefined || sample.oomKills < this.oomBaseline) {
      this.oomBaseline = sample.oomKills;
      return;
    }
    const delta = sample.oomKills - this.oomBaseline;
    if (delta <= 0) return;
    this.oomBaseline = sample.oomKills;
    this.oomTotal += delta;
    this.lastOomAt = Date.now();
    const processes = this.recentKills.filter((kill) => Date.now() - kill.at <= KILL_WINDOW_MS).map(({ name, agentId }) => ({ name, ...(agentId ? { agentId } : {}) }));
    this.recentKills.length = 0;
    logger.warn("The kernel's OOM killer killed processes; the run continues", { count: delta, cgroup: sample.cgroup, processes: processes.map((item) => item.name).join(",") || undefined });
    this.log.append({ type: "resource_oom_kill", count: delta, total: sample.oomKills, ...(sample.cgroup ? { cgroup: sample.cgroup } : {}), ...(processes.length > 0 ? { processes } : {}) });
  }

  /** An OOM kill was seen in the last `withinMs`. */
  recentOomKill(withinMs: number): boolean {
    return this.lastOomAt > 0 && Date.now() - this.lastOomAt <= withinMs;
  }

  /**
   * Memory pressure for the runaway watch: pressure while memory is past the soft mark or tasks
   * stall on it; severe once the working set has stayed at memory.high (or the level hard) for
   * `reaper.pressureGraceMinutes`. Undefined before the first sample.
   */
  pressureView(now = Date.now()): PressureView | undefined {
    const sample = this.latest;
    if (!sample) return undefined;
    const graceMs = this.config.reaper.pressureGraceMinutes * 60_000;
    return {
      pressure: this.memoryLevel !== "ok" || (this.pressure?.stalled ?? false),
      severe: this.highSince !== undefined && now - this.highSince >= graceMs,
      limitBytes: sample.memory.limitBytes,
    };
  }

  private released(holder: HeavyHolder, exitCode: number | undefined): string | undefined {
    if (holder.reaped) return holder.reaped;
    if (holder.key.startsWith("ticket:")) this.ranClean?.(holder.key, holder.agentId);
    if (exitCode !== SIGKILL_EXIT) return undefined;
    this.recentKills.push({ at: Date.now(), name: holder.name, agentId: holder.agentId });
    return `${holder.name} was killed (SIGKILL), most likely by the kernel's out-of-memory killer; ${this.memoryText()}. Retry once memory frees up, or make the job lighter (lower resolution or samples, fewer objects at once).`;
  }

  private budget(): HeavyBudget | undefined {
    if (!this.latest) return undefined;
    return {
      level: this.level,
      usedBytes: this.latest.memory.usedBytes,
      softBytes: (this.latest.memory.limitBytes * this.config.softPercent) / 100,
      stalled: this.pressure?.stalled ?? false,
      diskLow: this.diskLow(),
      maxGates: this.gateLimit.current(this.latest.cpu.quotaCores ?? this.latest.cpu.cores),
      ...(this.config.heavy.minGates ? { minGates: this.config.heavy.minGates } : {}),
    };
  }

  /** Most merge checks that may hold a heavy slot at once right now; undefined without a limit or before the first sample. */
  mergeCheckLimit(): number | undefined {
    if (!this.heavy || !this.config.heavy.gates) return undefined;
    return this.gateLimitNow() || undefined;
  }

  /** Free disk space is under its floor somewhere the run writes. */
  diskLow(): boolean {
    return (this.disk?.level ?? "ok") !== "ok";
  }

  /** Whether a new agent may start with `running` agents of this run already running. */
  admits(running: number): boolean {
    if (this.level === "ok") return running === 0 || this.fit().fits;
    return this.level === "soft" && running === 0;
  }

  /** Whether one more agent fits by agents' measured footprints; always while none were measured. */
  fit(): { fits: boolean; reason?: string } {
    const budget = this.budget();
    return this.footprints && budget ? this.footprints.fits(budget.usedBytes, budget.softBytes) : { fits: true };
  }

  paused(): boolean {
    return this.level !== "ok";
  }

  /** Resolves on the next level change, when the service stops, or when `signal` aborts. */
  nextChange(signal?: AbortSignal): Promise<undefined> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve(undefined);
      const wake = (): void => {
        this.waiters.delete(wake);
        signal?.removeEventListener("abort", wake);
        resolve(undefined);
      };
      this.waiters.add(wake);
      signal?.addEventListener("abort", wake, { once: true });
    });
  }

  /**
   * Runs `work` (a check) once a heavy slot is free; at once when slots are off or `signal` aborts.
   * `rank`: the check's task's place in the run's priority list (lower goes first); pass a function
   * to have the queue read the current list each time it hands out a slot. `estimateKey`: the
   * check's identity, which its memory estimate is learned under (`name` when unset). `critical`:
   * a promotion, integration or completion check, which goes first in line. `work` gets `attach`,
   * to call with the pid of each command it starts so the slot measures it.
   */
  async hold<T>(name: string, work: (attach: (pid: number) => void) => Promise<T>, signal?: AbortSignal, { rank, lane, estimateKey, critical }: HoldOptions = {}): Promise<T> {
    const heavy = this.heavy;
    const detached = (): void => undefined;
    if (!heavy || !this.config.heavy.gates) return work(detached);
    const key = `gate:${randomUUID()}`;
    let holder: HeavyHolder | undefined;
    const owner = { gate: true, ...(rank !== undefined ? { rank } : {}), ...(lane ? { lane } : {}), ...(estimateKey ? { estimateKey } : {}), ...(critical ? { critical } : {}) };
    while (!holder && !signal?.aborted) holder = await heavy.acquire(key, name, owner, 60_000, signal);
    if (!holder) {
      heavy.cancel(key);
      return work(detached);
    }
    this.logStatus(false);
    const id = holder.id;
    try {
      return await work((pid) => heavy.attach(id, pid));
    } finally {
      heavy.release(holder.id);
      this.logStatus(false);
    }
  }

  private memoryText(): string {
    const sample = this.latest;
    if (!sample) return "memory unknown";
    const percent = (sample.memory.usedBytes / sample.memory.limitBytes) * 100;
    return `machine at ${percent.toFixed(0)}% memory (${gb(sample.memory.usedBytes)}/${gb(sample.memory.limitBytes)} GB)`;
  }

  private diskText(): string | undefined {
    const tightest = this.disk?.tightest;
    return tightest ? diskText(tightest) : undefined;
  }

  private processText(): string | undefined {
    const pids = this.latest?.pids;
    if (pids?.current === undefined) return undefined;
    return pids.limit ? `${count(pids.current)} of ${count(pids.limit)} processes` : `${count(pids.current)} processes`;
  }

  private heavyText(): string | undefined {
    const snapshot = this.heavy?.snapshot();
    if (!snapshot) return undefined;
    const sizes = Object.entries(snapshot.estimates).map(([name, bytes]) => `${name} ~${gb(bytes)} GB`).join(", ");
    const gates = this.config.heavy.gates ? this.heavy!.gateCounts() : undefined;
    const limit = this.gateLimitNow();
    const checks = gates && limit !== undefined ? `; merge checks: ${gates.running} running, ${gates.waiting} waiting, limit ${limit === 0 ? "none" : limit}${this.gateLimit.auto ? " (auto)" : ""}` : "";
    return `${snapshot.running} running, ${snapshot.waiting} waiting for memory${sizes ? ` (peaks: ${sizes})` : ""}${checks}`;
  }

  /** How long a wrapped heavy command waits for a slot before it exits with 75; undefined without shims or without a limit. */
  heavyWaitSeconds(): number | undefined {
    return Object.keys(this.shims).length > 0 && this.config.heavy.maxWaitSeconds > 0 ? this.config.heavy.maxWaitSeconds : undefined;
  }

  /** The sentence agents get near or past the limits; undefined while there is plenty of room. */
  warning(): string | undefined {
    const sample = this.latest;
    if (!sample) return undefined;
    const percent = (sample.memory.usedBytes / sample.memory.limitBytes) * 100;
    const diskLow = this.diskLow();
    const where = [this.memoryText().replace(/^machine/, "Machine"), this.processText(), diskLow ? this.diskText() : undefined].filter(Boolean).join(", ");
    const heavy = Object.keys(this.shims).join(", ");
    const freeDisk = diskLow ? " Delete build outputs, exports and caches you no longer need to free disk space." : "";
    if (this.level === "hard") {
      return `${where}; new spawns are queued and heavy commands${heavy ? ` (${heavy})` : ""} wait until usage drops. Don't start more heavy processes, close what you no longer need, and finish your current work sequentially.${freeDisk}`;
    }
    if (this.level === "soft") return `${where}; new spawns are queued until usage drops. Prefer finishing your current work or doing it sequentially.${freeDisk}`;
    if (percent >= this.config.resumePercent) return `${where}: close to the ${this.config.softPercent}% mark where new spawns queue. Prefer sequential work over fanning out.`;
    return undefined;
  }

  headroom(): Headroom {
    const sample = this.latest;
    const counts = this.counts();
    const cpu = sample ? `load ${sample.cpu.load1.toFixed(1)} on ${sample.cpu.quotaCores !== undefined ? `${+sample.cpu.quotaCores.toFixed(1)} cores (quota)` : `${sample.cpu.cores} cores`}` : "unknown";
    const memory = sample ? `${gb(sample.memory.usedBytes)} of ${gb(sample.memory.limitBytes)} GB (${((sample.memory.usedBytes / sample.memory.limitBytes) * 100).toFixed(0)}%)` : "unknown";
    const warning = this.warning();
    const heavy = this.heavyText();
    const processes = this.processText();
    const tightest = this.disk?.tightest;
    const disk = tightest ? `${gb(tightest.freeBytes)} GB free of ${gb(tightest.totalBytes)} GB (${((tightest.freeBytes / tightest.totalBytes) * 100).toFixed(0)}%) on ${tightest.paths[0]}` : undefined;
    return {
      memory,
      ...(processes ? { processes } : {}),
      ...(disk ? { disk } : {}),
      cpu,
      ...counts,
      admission: this.paused() ? "paused" : "open",
      ...(heavy ? { heavyCommands: heavy } : {}),
      ...(warning ? { warning } : {}),
    };
  }

  /** The planner's view, for its pass inputs. */
  plannerNote(): string {
    const sample = this.latest;
    if (!sample) return "";
    const room = this.headroom();
    const tightest = this.disk?.tightest;
    const until = [this.memoryLevel !== "ok" ? `memory is below ${this.config.resumePercent}%` : undefined, this.diskLow() && tightest ? `${gb(tightest.floorBytes * 1.25)} GB of disk are free on ${tightest.paths[0]}` : undefined].filter(Boolean).join(" and ");
    const lines = [
      `- Memory: ${room.memory} of the ${sample.source === "cgroup" ? `run's cgroup limit (${sample.cgroup})` : "host"}${sample.memory.swapBytes ? `, ${gb(sample.memory.swapBytes)} GB in swap` : ""}. CPU: ${room.cpu}.${room.processes ? ` Processes: ${room.processes}.` : ""}${room.disk ? ` Disk: ${room.disk}.` : ""}`,
      `- Admission: ${this.level === "ok" ? "open" : `paused (${this.level}): new workers and spawns wait until ${until || "usage drops"}`}. ${room.runningAgents} agents running, ${room.queuedTasks} ready tasks and ${room.queuedSpawns} spawns waiting.`,
    ];
    const fit = this.fit();
    if (this.level === "ok" && !fit.fits && fit.reason) lines.push(`- Admission waits by measured footprint: ${fit.reason}.`);
    if (room.heavyCommands) lines.push(`- Heavy commands (${Object.keys(this.shims).join(", ") || "merge checks"}): ${room.heavyCommands}.`);
    if (this.oomTotal > 0) lines.push(`- The kernel killed ${this.oomTotal} ${this.oomTotal === 1 ? "process" : "processes"} for memory this session; the run continued.`);
    if (this.memoryLevel !== "ok" || (sample.memory.usedBytes / sample.memory.limitBytes) * 100 >= this.config.resumePercent) {
      lines.push("- Memory-bound: prefer fewer parallel heavy tasks (Blender, Godot, renders), sequential steps inside a task, smaller fan-out and lighter models. Running agents are never stopped for memory (only runaway heavy commands and tools are); queued work starts by itself as memory frees.");
    }
    if (this.diskLow()) {
      lines.push("- Disk-bound: free space is low where the run writes. Prefer fewer parallel tasks that build or export large outputs, and have workers delete build outputs and caches they no longer need. Queued work starts by itself as space frees.");
    }
    return lines.join("\n");
  }

  /** Logs a resource_status line when something moved (at most every few seconds) or a while passed. */
  logStatus(force: boolean): void {
    const sample = this.latest;
    if (!sample) return;
    const now = Date.now();
    const counts = this.counts();
    const heavy = this.heavy?.snapshot();
    const gates = this.heavy && this.config.heavy.gates ? { ...this.heavy.gateCounts(), limit: this.gateLimitNow() ?? 0, auto: this.gateLimit.auto } : undefined;
    const memoryPercent = (sample.memory.usedBytes / sample.memory.limitBytes) * 100;
    const disks = this.config.disk.enabled ? (sample.disk ?? []).map((disk) => ({ path: disk.paths[0]!, freeBytes: disk.freeBytes, totalBytes: disk.totalBytes, floorBytes: diskFloor(disk.totalBytes, this.config.disk) })) : [];
    const tightest = this.disk?.tightest;
    const diskPercent = tightest ? (tightest.freeBytes / tightest.totalBytes) * 100 : undefined;
    const key = `${this.level}|${heavy?.running ?? ""}|${heavy?.waiting ?? ""}|${gates?.limit ?? ""}|${counts.queuedSpawns}|${counts.queuedTasks}|${counts.runningAgents}`;
    const last = this.lastLogged;
    const moved =
      !last ||
      Math.abs(memoryPercent - last.memoryPercent) >= 2 ||
      key !== last.key ||
      (sample.pids.current !== undefined && last.pids !== undefined && Math.abs(sample.pids.current - last.pids) >= Math.max(50, last.pids * 0.05)) ||
      (diskPercent !== undefined && last.diskPercent !== undefined && Math.abs(diskPercent - last.diskPercent) >= 1);
    const due = !last || force || (moved && now - last.at >= STATUS_MIN_MS) || now - last.at >= STATUS_MAX_MS;
    if (!due) return;
    this.lastLogged = { at: now, memoryPercent, pids: sample.pids.current, diskPercent, key };
    this.log.append({
      type: "resource_status",
      level: this.level,
      source: sample.source,
      ...(sample.cgroup ? { cgroup: sample.cgroup } : {}),
      memory: {
        usedBytes: sample.memory.usedBytes,
        limitBytes: sample.memory.limitBytes,
        currentBytes: sample.memory.currentBytes,
        ...(sample.memory.highBytes !== undefined ? { highBytes: sample.memory.highBytes } : {}),
        ...(sample.memory.swapBytes ? { swapBytes: sample.memory.swapBytes } : {}),
      },
      ...(sample.pressure ? { pressure: sample.pressure } : {}),
      cpu: sample.cpu.quotaCores !== undefined ? sample.cpu : { cores: sample.cpu.cores, load1: sample.cpu.load1 },
      pids: sample.pids,
      ...(disks.length > 0 ? { disk: disks } : {}),
      ...counts,
      ...(heavy ? { heavy: { running: heavy.running, waiting: heavy.waiting } } : {}),
      ...(gates ? { gates } : {}),
    });
  }

  /** The `n` running agents with the largest process trees, from their recorded pids. */
  async heaviest(agents: { agentId: string; pid: number }[], n: number): Promise<{ agentId: string; bytes: number }[]> {
    if (n <= 0 || agents.length === 0) return [];
    const table = await processTable();
    const sizes = treeSizes(table, agents.map((agent) => agent.pid));
    return agents
      .map((agent) => ({ agentId: agent.agentId, bytes: sizes.get(agent.pid) ?? 0 }))
      .filter((item) => item.bytes > 0)
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, n);
  }
}

/** A place in line is kept for three tries' worth of waiting, at least 10 minutes. */
export function heavyHoldMs(maxWaitSeconds: number): number {
  return Math.max(10 * 60_000, 3 * maxWaitSeconds * 1000);
}

export function heavyBinDir(runDir: string): string {
  return join(runDir, "heavy");
}

export { WRAPPER_NAME };
