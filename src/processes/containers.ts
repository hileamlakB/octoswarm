/**
 * Containers the run's agents and commands started, and what they use. A container runs under the
 * docker daemon, not in the process tree of the agent or command that asked for it, so its memory
 * never shows up in that tree. Two conventions tie a container to its owner:
 *
 * - Labels: `octoswarm.run` (`$OCTOSWARM_RUN_ID`), `octoswarm.owner` (`$OCTOSWARM_OWNER`) and,
 *   inside a heavy command, `octoswarm.heavy` (`$OCTOSWARM_HEAVY_ID`).
 * - Names: a `docker run --name x` process in the owner's tree (see scan.ts `dockerRunName`).
 *
 * Usage comes from the container's cgroup on Linux (working set as in sample.ts, CPU time, and
 * whether a member is in uninterruptible sleep), else from `docker stats`.
 */
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { logger } from "../log.js";
import { parseKeyed, parseLimit, workingSet } from "../resources/sample.js";

export const RUN_LABEL = "octoswarm.run";
export const OWNER_LABEL = "octoswarm.owner";
export const HEAVY_LABEL = "octoswarm.heavy";

const LIST_TIMEOUT_MS = 5_000;
const STATS_TIMEOUT_MS = 15_000;
/** `docker stop -t STOP_SECONDS`, then `docker kill`. */
export const STOP_SECONDS = 10;
/** After docker did not answer in time, it is left alone this long. */
const BACKOFF_MS = 60_000;
const PROCS_READ = 64;

export interface ContainerInfo {
  id: string;
  name: string;
  run?: string;
  owner?: string;
  heavy?: string;
}

export interface ContainerUsage {
  /** Working set (Linux cgroup) or what `docker stats` reports. */
  bytes: number;
  /** CPU time used so far, when known. */
  cpuSeconds?: number;
  /** A process in it is in uninterruptible sleep (Linux only). */
  dState?: boolean;
}

export interface ContainerDeps {
  /** Runs docker; resolves with stdout, rejects on failure (ENOENT when not installed). */
  docker(args: string[], timeoutMs: number): Promise<string>;
  read(path: string): string | undefined;
  platform: NodeJS.Platform;
  now(): number;
}

export const nodeContainerDeps: ContainerDeps = {
  docker: (args, timeoutMs) =>
    new Promise((resolve, reject) => {
      execFile("docker", args, { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
        if (error) reject(Object.assign(error, { stderr: String(stderr) }));
        else resolve(String(stdout));
      });
    }),
  read(path) {
    try {
      return readFileSync(path, "utf8");
    } catch {
      return undefined;
    }
  },
  platform: process.platform,
  now: () => Date.now(),
};

const UNITS: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };

/** "1.5GiB" -> bytes; undefined when unreadable. */
export function parseSize(text: string): number | undefined {
  const match = /^\s*([\d.]+)\s*([a-zA-Z]+)\s*$/.exec(text);
  if (!match) return undefined;
  const unit = UNITS[match[2]!.toLowerCase()];
  const value = Number(match[1]);
  return unit !== undefined && Number.isFinite(value) ? value * unit : undefined;
}

/** One `docker ps` line in LIST_FORMAT. */
export function parseContainerLine(line: string): ContainerInfo | undefined {
  const [id, name, run, owner, heavy] = line.split("\t").map((field) => field.trim());
  if (!id || !name) return undefined;
  return { id, name, ...(run ? { run } : {}), ...(owner ? { owner } : {}), ...(heavy ? { heavy } : {}) };
}

const LIST_FORMAT = `{{.ID}}\t{{.Names}}\t{{.Label "${RUN_LABEL}"}}\t{{.Label "${OWNER_LABEL}"}}\t{{.Label "${HEAVY_LABEL}"}}`;

export class ContainerProbe {
  private off = false;
  private quietUntil = 0;
  /** Container id -> its cgroup directory, or null when it could not be found (use `docker stats`). */
  private readonly cgroups = new Map<string, string | null>();
  /** CPU integrated from `docker stats` percentages, for hosts without the cgroup. */
  private readonly integrated = new Map<string, { at: number; seconds: number }>();

  constructor(private readonly deps: ContainerDeps = nodeContainerDeps) {}

  /** Whether docker answered recently enough to ask it again. */
  usable(): boolean {
    return !this.off && this.deps.now() >= this.quietUntil;
  }

  /** Running containers with their Octoswarm labels; empty when docker is not usable. */
  async list(): Promise<ContainerInfo[]> {
    const out = await this.call(["ps", "--no-trunc", "--format", LIST_FORMAT], LIST_TIMEOUT_MS);
    const listed = (out ?? "").split("\n").map(parseContainerLine).filter((item): item is ContainerInfo => item !== undefined);
    const live = new Set(listed.map((item) => item.id));
    for (const id of [...this.cgroups.keys()]) if (!live.has(id)) this.cgroups.delete(id);
    for (const id of [...this.integrated.keys()]) if (!live.has(id)) this.integrated.delete(id);
    return listed;
  }

  /** Usage of each container in `ids` that could be measured. */
  async usage(ids: readonly string[]): Promise<Map<string, ContainerUsage>> {
    const result = new Map<string, ContainerUsage>();
    if (ids.length === 0) return result;
    if (this.deps.platform === "linux") {
      await this.findCgroups(ids.filter((id) => !this.cgroups.has(id)));
      for (const id of ids) {
        const dir = this.cgroups.get(id);
        const usage = dir ? this.cgroupUsage(dir) : undefined;
        if (usage) result.set(id, usage);
      }
    }
    const rest = ids.filter((id) => !result.has(id));
    if (rest.length > 0) for (const [id, usage] of await this.stats(rest)) result.set(id, usage);
    return result;
  }

  /** `docker stop -t 10`, then `docker kill` for whatever is still running. Returns the containers asked to stop. */
  async stop(ids: readonly string[]): Promise<string[]> {
    if (ids.length === 0 || this.off) return [];
    await this.call(["stop", "-t", String(STOP_SECONDS), ...ids], (STOP_SECONDS + 15) * 1000, true);
    const still = new Set(((await this.call(["ps", "-q", "--no-trunc"], LIST_TIMEOUT_MS, true)) ?? "").split("\n").map((line) => line.trim()));
    const left = ids.filter((id) => [...still].some((running) => running && (running === id || running.startsWith(id) || id.startsWith(running))));
    if (left.length > 0) await this.call(["kill", ...left], LIST_TIMEOUT_MS * 2, true);
    return [...ids];
  }

  private async findCgroups(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const out = await this.call(["inspect", "--format", "{{.Id}}\t{{.State.Pid}}", ...ids], LIST_TIMEOUT_MS);
    for (const id of ids) this.cgroups.set(id, null);
    for (const line of (out ?? "").split("\n")) {
      const [full, pid] = line.trim().split("\t");
      if (!full || !pid || pid === "0") continue;
      const id = ids.find((candidate) => full.startsWith(candidate) || candidate.startsWith(full));
      if (!id) continue;
      const entry = this.deps.read(`/proc/${pid}/cgroup`)?.split("\n").find((row) => row.startsWith("0::"));
      const path = entry?.slice(3).trim();
      const dir = path && path !== "/" ? `/sys/fs/cgroup${path}` : undefined;
      this.cgroups.set(id, dir && parseLimit(this.deps.read(`${dir}/memory.current`)) !== undefined ? dir : null);
    }
  }

  private cgroupUsage(dir: string): ContainerUsage | undefined {
    const current = parseLimit(this.deps.read(`${dir}/memory.current`));
    if (current === undefined) return undefined;
    const usec = parseKeyed(this.deps.read(`${dir}/cpu.stat`)).get("usage_usec");
    let dState = false;
    for (const pid of (this.deps.read(`${dir}/cgroup.procs`) ?? "").split("\n").filter(Boolean).slice(0, PROCS_READ)) {
      const stat = this.deps.read(`/proc/${pid.trim()}/stat`);
      if (stat && stat.slice(stat.lastIndexOf(")") + 2).startsWith("D")) dState = true;
    }
    return { bytes: workingSet(current, parseKeyed(this.deps.read(`${dir}/memory.stat`))), ...(usec !== undefined ? { cpuSeconds: usec / 1e6 } : {}), dState };
  }

  private async stats(ids: string[]): Promise<Map<string, ContainerUsage>> {
    const result = new Map<string, ContainerUsage>();
    const out = await this.call(["stats", "--no-stream", "--format", "{{.Container}}\t{{.MemUsage}}\t{{.CPUPerc}}", ...ids], STATS_TIMEOUT_MS);
    const now = this.deps.now();
    for (const line of (out ?? "").split("\n")) {
      const [id, memory, cpu] = line.split("\t").map((field) => field.trim());
      if (!id || !memory) continue;
      const bytes = parseSize(memory.split("/")[0] ?? "");
      if (bytes === undefined) continue;
      const percent = Number((cpu ?? "").replace("%", ""));
      const last = this.integrated.get(id);
      const seconds = (last?.seconds ?? 0) + (last && Number.isFinite(percent) ? ((now - last.at) / 1000) * (percent / 100) : 0);
      this.integrated.set(id, { at: now, seconds });
      result.set(id, { bytes, ...(Number.isFinite(percent) ? { cpuSeconds: seconds } : {}) });
    }
    return result;
  }

  /** A docker call; undefined when it failed. Docker missing or refusing this user turns the probe off. */
  private async call(args: string[], timeoutMs: number, force = false): Promise<string | undefined> {
    if (this.off || (!force && !this.usable())) return undefined;
    try {
      return await this.deps.docker(args, timeoutMs);
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { stderr?: string; killed?: boolean };
      const text = `${failure.stderr ?? ""} ${failure.message ?? ""}`;
      if (failure.code === "ENOENT" || /permission denied|cannot connect|is the docker daemon running/i.test(text)) {
        this.off = true;
        logger.info("Container memory is not attributed: docker is not usable by this user", { reason: failure.code === "ENOENT" ? "docker not installed" : text.trim().split("\n")[0]?.slice(0, 200) });
      } else if (failure.killed) {
        this.quietUntil = this.deps.now() + BACKOFF_MS;
        logger.warn("docker did not answer in time; container memory is not measured for a minute", { args: args.slice(0, 2).join(" ") });
      } else {
        logger.debug("docker call failed while measuring containers", { args: args.slice(0, 2).join(" "), error: text.trim().slice(0, 300) });
      }
      return undefined;
    }
  }
}
