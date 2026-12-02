/**
 * Stops everything an attempt (or a gate command) started once it is over. Agent CLIs run their
 * tools in process groups of their own (Claude Code gives each Bash call one), so killing the
 * CLI's group leaves Blender, Godot, ffmpeg and dev servers running, reparented to init. The
 * reaper finds them by the marker stamped into the environment of every agent and gate command
 * (`OCTOSWARM_RUN_ID` and `OCTOSWARM_OWNER`, inherited by everything they start), by the CLI's
 * live descendants and process group, and by periodic snapshots of its tree, which also cover
 * hosts where the environment of other processes cannot be read (macOS without `ps -E`).
 *
 * A process stamped for another owner of the same run is never followed into, the orchestrator and
 * its ancestors are never touched, and other users' processes cannot be signalled at all. Members
 * get SIGTERM, then SIGKILL after the grace period; containers they started by name, or labelled
 * `octoswarm.run`/`octoswarm.owner`, are removed with `docker rm -f` where the run may use docker.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import type { EnvMap } from "../config/env.js";
import { logger } from "../log.js";
export { describeReap, formatBytes } from "./describe.js";
import { OWNER_LABEL, RUN_LABEL } from "./containers.js";
import { OWNER_ENV, RUN_ENV, ancestry, childrenOf, dockerRunName, parseStat, sameProcess, scanProcesses, type ProcInfo, type ProcTable } from "./scan.js";

/** `processes` in the config. */
export interface ProcessesConfig {
  /** Stop what an attempt or gate command left running when it ends, and orphans on resume. */
  reapOnExit: boolean;
  /** Seconds between SIGTERM and SIGKILL. */
  graceSeconds: number;
  /** Also remove containers the processes started or labelled for their owner. */
  docker: boolean;
  /** Owner-scoped `pkill` / `killall` first on agents' PATH, so agents cannot signal gate commands (see kill-guard.ts). */
  guardKills: boolean;
}

export const DEFAULT_PROCESSES: ProcessesConfig = { reapOnExit: true, graceSeconds: 10, docker: true, guardKills: true };

/** Container labels a gate or tool can set so its containers are removed with its owner (and measured as its; see containers.ts). */
export { RUN_LABEL, OWNER_LABEL, HEAVY_LABEL } from "./containers.js";

const SNAPSHOT_MS = 5_000;
const POLL_MS = 100;
const REMEMBERED_PER_OWNER = 4096;
/** A hung docker daemon must not hold up every attempt's end; the CLI may ignore SIGTERM while it waits. */
const DOCKER_TIMEOUT_MS = 5_000;
const HEAVIEST_SHOWN = 3;

export interface ReapReport {
  owner: string;
  /** Processes found and signalled. */
  processes: number;
  /** Still alive after the grace period, so killed with SIGKILL. */
  forced: number;
  /** Still alive after SIGKILL (not this user's to signal, or stuck in the kernel). */
  survivors: number;
  /** Resident memory of the processes when they were found. */
  freedBytes: number;
  heaviest: { name: string; rssBytes: number }[];
  containers: string[];
}

export interface ReaperDeps {
  scan(markers: boolean): Promise<ProcTable>;
  /** Whether `pid` is still the process that started at `start` (undefined: unknown, trust the pid). */
  same(pid: number, start: string | undefined): boolean;
  /** The start time of a live pid, if this host can tell. */
  startOf(pid: number): string | undefined;
  /** False when the process is not this user's to signal (a root `docker run` under sudo). */
  signal(pid: number, signal: NodeJS.Signals): boolean;
  sleep(ms: number): Promise<void>;
  docker(args: string[]): Promise<{ stdout: string }>;
  selfPid: number;
}

function linuxStat(pid: number): ProcInfo | undefined {
  try {
    return parseStat(pid, readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return undefined;
  }
}

function signalAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export const nodeReaperDeps: ReaperDeps = {
  scan: scanProcesses,
  same(pid, start) {
    if (process.platform !== "linux" || start === undefined) return signalAlive(pid);
    const info = linuxStat(pid);
    return info !== undefined && !info.zombie && info.start === start;
  },
  startOf: (pid) => (process.platform === "linux" ? linuxStat(pid)?.start : undefined),
  signal(pid, signal) {
    try {
      process.kill(pid, signal);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return true;
      if (code === "EPERM") return false;
      throw error;
    }
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  async docker(args) {
    // Every run in this process shares the answer to whether docker is there and answering.
    if (dockerProbe) await dockerProbe.catch(() => undefined);
    if (dockerBroken) throw dockerBroken;
    const call = runDocker(args);
    dockerProbe ??= call;
    try {
      return await call;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { killed?: boolean };
      if (failure.code === "ENOENT" || failure.killed) dockerBroken = failure;
      throw error;
    }
  },
  selfPid: process.pid,
};

let dockerProbe: Promise<unknown> | undefined;
let dockerBroken: Error | undefined;

function runDocker(args: string[]): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile("docker", args, { timeout: DOCKER_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stderr: String(stderr) }));
      else resolve({ stdout: String(stdout) });
    });
  });
}

export interface Selection {
  runId: string;
  owner: string;
  /** Agent CLI (or gate shell) pids with their start times when known; their groups count too. */
  roots: { pid: number; start?: string }[];
  /** Processes seen in the owner's tree by earlier snapshots. */
  remembered: Map<number, string>;
  selfPid: number;
  /** Pids never to include, with their descendants (the orchestrator's own live tree, for orphan sweeps). */
  exclude?: Set<number>;
}

/** The owner's processes in `table`: stamped for it, in its roots' trees or groups, or remembered; plus their descendants. */
export function selectMembers(table: ProcTable, selection: Selection): ProcInfo[] {
  const { runId, owner } = selection;
  const shielded = ancestry(table, selection.selfPid);
  const children = childrenOf(table);
  const rootPids = new Set<number>();
  const seeds: number[] = [];
  for (const root of selection.roots) {
    const info = table.get(root.pid);
    const same = info !== undefined && (root.start === undefined || info.start === root.start);
    if (same && !info.zombie) seeds.push(root.pid);
    // A pid is not reused while a group carries it as its id: a dead root's group can still be matched,
    // but a reused root pid means that group is gone.
    if (same || !info) rootPids.add(root.pid);
  }
  for (const info of table.values()) {
    if (info.zombie) continue;
    if ((info.run === runId && info.owner === owner) || rootPids.has(info.pgid)) seeds.push(info.pid);
  }
  for (const [pid, start] of selection.remembered) if (sameProcess(table, pid, start)) seeds.push(pid);
  const members = new Map<number, ProcInfo>();
  const stack = [...seeds];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    if (members.has(pid) || pid <= 1 || shielded.has(pid) || selection.exclude?.has(pid)) continue;
    const info = table.get(pid);
    if (!info || info.zombie) continue;
    if (info.run === runId && info.owner !== undefined && info.owner !== owner) continue;
    members.set(pid, info);
    stack.push(...(children.get(pid) ?? []));
  }
  return [...members.values()];
}

/** `pid` and every descendant in `table`. */
export function treeOf(table: ProcTable, pid: number): Set<number> {
  const children = childrenOf(table);
  const tree = new Set<number>();
  const stack = [pid];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (tree.has(current)) continue;
    tree.add(current);
    stack.push(...(children.get(current) ?? []));
  }
  return tree;
}

interface Owned {
  roots: { pid: number; start?: string }[];
  remembered: Map<number, string>;
}

export class ProcessReaper {
  private readonly owners = new Map<string, Owned>();
  private timer?: NodeJS.Timeout;
  private snapshotting = false;
  private dockerOff = false;

  constructor(
    readonly runId: string,
    readonly config: ProcessesConfig,
    private readonly deps: ReaperDeps = nodeReaperDeps,
  ) {}

  /** Environment that marks a process, and everything it starts, as `owner`'s within this run. */
  stamp(owner: string): EnvMap {
    return { [RUN_ENV]: this.runId, [OWNER_ENV]: owner };
  }

  /** Records a process the owner started directly (an agent CLI pass, a gate shell). */
  track(owner: string, pid: number): void {
    const owned: Owned = this.owners.get(owner) ?? { roots: [], remembered: new Map() };
    owned.roots.push({ pid, start: this.deps.startOf(pid) });
    this.owners.set(owner, owned);
    if (!this.timer) {
      this.timer = setInterval(() => void this.snapshot(), SNAPSHOT_MS);
      this.timer.unref();
    }
  }

  /** Remembers who is in each tracked owner's tree now, for processes that later detach and lose their parent. */
  async snapshot(): Promise<void> {
    if (this.snapshotting || this.owners.size === 0) return;
    this.snapshotting = true;
    try {
      const table = await this.deps.scan(false);
      for (const [owner, owned] of this.owners) {
        for (const info of selectMembers(table, { runId: this.runId, owner, roots: owned.roots, remembered: owned.remembered, selfPid: this.deps.selfPid })) {
          if (owned.remembered.size >= REMEMBERED_PER_OWNER) break;
          owned.remembered.set(info.pid, info.start);
        }
      }
    } finally {
      this.snapshotting = false;
    }
  }

  private forget(owner: string): Owned | undefined {
    const owned = this.owners.get(owner);
    this.owners.delete(owner);
    if (this.owners.size === 0 && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    return owned;
  }

  /**
   * Stops everything `owner` left running: SIGTERM, up to `graceSeconds` for it to exit, then
   * SIGKILL, then its containers. Undefined when reaping is off.
   */
  async reap(owner: string): Promise<ReapReport | undefined> {
    const owned = this.forget(owner);
    if (!this.config.reapOnExit) return undefined;
    const select = (table: ProcTable): ProcInfo[] =>
      selectMembers(table, { runId: this.runId, owner, roots: owned?.roots ?? [], remembered: owned?.remembered ?? new Map(), selfPid: this.deps.selfPid });
    return this.stop(owner, select, [{ key: OWNER_LABEL, value: owner }]);
  }

  /**
   * After a crash: every process stamped with this run belongs to an attempt or gate of an earlier
   * session (nothing of this session has started yet), so each owner's processes are reaped.
   */
  async sweep(): Promise<ReapReport[]> {
    if (!this.config.reapOnExit) return [];
    const table = await this.deps.scan(true);
    const exclude = treeOf(table, this.deps.selfPid);
    const owners = new Set<string>();
    for (const info of table.values()) if (info.run === this.runId && info.owner && !info.zombie && !exclude.has(info.pid)) owners.add(info.owner);
    for (const owner of await this.labelledOwners()) owners.add(owner);
    const orphaned = [...owners].filter((owner) => !this.owners.has(owner));
    return Promise.all(
      orphaned.map((owner) =>
        this.stop(
          owner,
          (current) => selectMembers(current, { runId: this.runId, owner, roots: [], remembered: new Map(), selfPid: this.deps.selfPid, exclude: treeOf(current, this.deps.selfPid) }),
          [{ key: OWNER_LABEL, value: owner }],
        ),
      ),
    );
  }

  /** Owners tracked now: attempts and gate commands still running. */
  tracked(): string[] {
    return [...this.owners.keys()];
  }

  /** The processes `owner` started directly (agent CLI passes, gate shells). */
  rootsOf(owner: string): number[] {
    return this.owners.get(owner)?.roots.map((root) => root.pid) ?? [];
  }

  /** `owner`'s live processes in `table` (see `selectMembers`); none when it is not tracked. */
  membersOf(table: ProcTable, owner: string): ProcInfo[] {
    const owned = this.owners.get(owner);
    if (!owned) return [];
    return selectMembers(table, { runId: this.runId, owner, roots: owned.roots, remembered: owned.remembered, selfPid: this.deps.selfPid });
  }

  /**
   * Stops part of a running owner (one runaway tool or heavy command): SIGTERM to what `select`
   * finds, SIGKILL after `graceSeconds` to what it still finds. The owner stays tracked. Runs
   * whether or not `reapOnExit` is on.
   */
  async terminate(owner: string, select: (table: ProcTable) => ProcInfo[]): Promise<Omit<ReapReport, "containers">> {
    return this.escalate(owner, select, select(await this.deps.scan(true)));
  }

  private async stop(owner: string, select: (table: ProcTable) => ProcInfo[], labels: { key: string; value: string }[]): Promise<ReapReport> {
    const candidates = select(await this.deps.scan(true));
    const names = new Set<string>();
    for (const info of candidates) {
      const name = info.argv ? dockerRunName(info.argv) : undefined;
      if (name) names.add(name);
    }
    const report = await this.escalate(owner, select, candidates);
    const containers = this.config.docker ? await this.removeContainers(names, labels) : [];
    return { ...report, containers };
  }

  private async escalate(owner: string, select: (table: ProcTable) => ProcInfo[], candidates: ProcInfo[]): Promise<Omit<ReapReport, "containers">> {
    // Others' processes (a root `docker run` under sudo) stop when their parent relays the signal or exits.
    const found = candidates.filter((info) => this.deps.signal(info.pid, "SIGTERM"));
    const deadline = Date.now() + this.config.graceSeconds * 1000;
    let left = found;
    while (left.length > 0 && Date.now() < deadline) {
      await this.deps.sleep(POLL_MS);
      left = left.filter((info) => this.deps.same(info.pid, info.start));
    }
    let forced = 0;
    let survivors = 0;
    if (left.length > 0) {
      // Look again: a process may have forked while it was asked to stop.
      const again = new Map(left.map((info) => [info.pid, info]));
      for (const info of select(await this.deps.scan(true))) again.set(info.pid, info);
      for (const [pid, info] of again) if (!this.deps.signal(info.pid, "SIGKILL")) again.delete(pid);
      forced = again.size;
      await this.deps.sleep(250);
      survivors = [...again.values()].filter((info) => this.deps.same(info.pid, info.start)).length;
      if (survivors > 0) logger.warn("Some processes survived SIGKILL; they are not this user's or are stuck in the kernel", { owner, survivors });
    }
    const heaviest = [...found].sort((a, b) => b.rssBytes - a.rssBytes).slice(0, HEAVIEST_SHOWN).filter((info) => info.rssBytes > 0).map((info) => ({ name: info.name, rssBytes: info.rssBytes }));
    return {
      owner,
      processes: found.length,
      forced,
      survivors,
      freedBytes: found.reduce((sum, info) => sum + info.rssBytes, 0),
      heaviest,
    };
  }

  /** Owners of this run's labelled containers, for the orphan sweep. */
  private async labelledOwners(): Promise<string[]> {
    if (!this.config.docker || this.dockerOff) return [];
    const out = await this.dockerCall(["ps", "-a", "--filter", `label=${RUN_LABEL}=${this.runId}`, "--format", `{{.Label "${OWNER_LABEL}"}}`]);
    return [...new Set((out ?? "").split("\n").map((line) => line.trim()).filter(Boolean))];
  }

  private async removeContainers(names: Set<string>, labels: { key: string; value: string }[]): Promise<string[]> {
    if (this.dockerOff) return [];
    const targets = new Set(names);
    const filters = [`label=${RUN_LABEL}=${this.runId}`, ...labels.map((label) => `label=${label.key}=${label.value}`)];
    const listed = await this.dockerCall(["ps", "-a", ...filters.flatMap((filter) => ["--filter", filter]), "--format", "{{.Names}}"]);
    const labelled = (listed ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
    if (names.size === 0 && labelled.length === 0) return [];
    for (const name of labelled) targets.add(name);
    // Named containers usually went with `--rm` already; remove only those still there.
    const present = names.size > 0 ? new Set(((await this.dockerCall(["ps", "-a", "--format", "{{.Names}}"])) ?? "").split("\n").map((line) => line.trim())) : new Set(labelled);
    const doomed = [...targets].filter((name) => present.has(name));
    if (doomed.length === 0) return [];
    return (await this.dockerCall(["rm", "-f", ...doomed])) === undefined ? [] : doomed;
  }

  private async dockerCall(args: string[]): Promise<string | undefined> {
    if (this.dockerOff) return undefined;
    try {
      return (await this.deps.docker(args)).stdout;
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      const text = `${failure.stderr ?? ""} ${failure.message ?? ""}`;
      const unusable = failure.code === "ENOENT" || failure.killed === true || /permission denied|cannot connect|is the docker daemon running/i.test(text);
      if (unusable) {
        this.dockerOff = true;
        const reason = failure.code === "ENOENT" ? "docker not installed" : failure.killed ? `docker did not answer within ${DOCKER_TIMEOUT_MS / 1000}s` : text.trim().split("\n")[0]?.slice(0, 200);
        logger.info("Containers are not removed with their owner: docker is not usable by this user", { reason });
        return undefined;
      }
      logger.warn("docker call failed while removing an owner's containers", { args: args.slice(0, 2).join(" "), error: text.trim().slice(0, 300) });
      return undefined;
    }
  }
}
