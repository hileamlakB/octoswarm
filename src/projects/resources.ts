/**
 * CPU and memory for agent processes and for Docker containers that mount a project folder.
 * Sampled in the background while someone watches the projects stream, so the overview itself
 * never waits on `ps` or `docker`.
 *
 * Processes: an agent's figure is its whole process tree (the CLI plus the tools it started).
 * Linux reads /proc and measures CPU between samples; elsewhere `ps` supplies %CPU.
 * Containers: `docker inspect` finds bind mounts under a project's path; `docker stats` sizes them.
 */
import { execFile } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { promisify } from "node:util";
import type { ContainerSummary, ResourceStats } from "./types.js";

const run = promisify(execFile);
const CLOCK_TICKS = 100;
const PAGE_BYTES = 4096;
const DOCKER_RETRY_MS = 60_000;

interface ProcRow {
  ppid: number;
  cpuPct: number;
  memBytes: number;
  /** Cumulative CPU ticks (Linux), for the next delta. */
  ticks?: number;
}

interface Container extends ContainerSummary {
  mounts: string[];
}

function readLinuxProcs(previous: Map<number, ProcRow>, elapsedS: number): Map<number, ProcRow> {
  const rows = new Map<number, ProcRow>();
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "utf8");
    } catch {
      continue;
    }
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    const pid = Number(name);
    const ticks = Number(fields[11]) + Number(fields[12]);
    const before = previous.get(pid)?.ticks;
    const cpuPct = before !== undefined && elapsedS > 0 ? Math.max(0, ((ticks - before) / CLOCK_TICKS / elapsedS) * 100) : 0;
    rows.set(pid, { ppid: Number(fields[1]), cpuPct, memBytes: Number(fields[21]) * PAGE_BYTES, ticks });
  }
  return rows;
}

async function readPsProcs(): Promise<Map<number, ProcRow>> {
  const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,%cpu=,rss="], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
  const rows = new Map<number, ProcRow>();
  for (const line of stdout.split("\n")) {
    const [pid, ppid, cpu, rss] = line.trim().split(/\s+/).map(Number);
    if (pid && Number.isFinite(ppid) && Number.isFinite(cpu) && Number.isFinite(rss)) rows.set(pid, { ppid: ppid as number, cpuPct: cpu as number, memBytes: (rss as number) * 1024 });
  }
  return rows;
}

/** "136.6MiB / 12GiB" -> bytes of the first figure. */
export function parseDockerBytes(text: string): number | undefined {
  const match = /([\d.]+)\s*([KMGT]?i?B)/i.exec(text);
  if (!match) return undefined;
  const units: Record<string, number> = { b: 1, kb: 1e3, mb: 1e6, gb: 1e9, tb: 1e12, kib: 1024, mib: 1024 ** 2, gib: 1024 ** 3, tib: 1024 ** 4 };
  return Number(match[1]) * (units[(match[2] as string).toLowerCase()] ?? 1);
}

export class ResourceMonitor {
  private procs = new Map<number, ProcRow>();
  private sampledAt = 0;
  private containers: Container[] = [];
  private dockerOffUntil = 0;
  private timer?: NodeJS.Timeout;
  private busy = false;

  start(intervalMs = 3_000): void {
    if (this.timer) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), intervalMs);
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  async refresh(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      await Promise.all([this.sampleProcs(), this.sampleDocker()]);
    } finally {
      this.busy = false;
    }
  }

  private async sampleProcs(): Promise<void> {
    try {
      const now = Date.now();
      this.procs = process.platform === "linux" ? readLinuxProcs(this.procs, (now - this.sampledAt) / 1000) : await readPsProcs();
      this.sampledAt = now;
    } catch {
      this.procs = new Map();
    }
  }

  private async sampleDocker(): Promise<void> {
    if (Date.now() < this.dockerOffUntil) return;
    try {
      const ids = (await run("docker", ["ps", "-q", "--no-trunc"], { timeout: 5_000 })).stdout.split("\n").filter(Boolean);
      if (ids.length === 0) {
        this.containers = [];
        return;
      }
      const inspected = JSON.parse((await run("docker", ["inspect", ...ids], { timeout: 10_000, maxBuffer: 16 * 1024 * 1024 })).stdout) as {
        Id: string;
        Name: string;
        State?: { Status?: string; StartedAt?: string };
        Mounts?: { Type?: string; Source?: string }[];
      }[];
      const stats = new Map<string, { cpuPct?: number; memBytes?: number }>();
      const { stdout } = await run("docker", ["stats", "--no-stream", "--format", "{{json .}}", ...ids], { timeout: 15_000, maxBuffer: 4 * 1024 * 1024 });
      for (const line of stdout.split("\n")) {
        if (!line.trim()) continue;
        const row = JSON.parse(line) as { ID?: string; CPUPerc?: string; MemUsage?: string };
        stats.set(row.ID ?? "", { cpuPct: Number.parseFloat(row.CPUPerc ?? ""), memBytes: parseDockerBytes(row.MemUsage ?? "") });
      }
      this.containers = inspected.map((item) => {
        const sample = [...stats.entries()].find(([id]) => id && item.Id.startsWith(id))?.[1];
        return {
          id: item.Id.slice(0, 12),
          name: item.Name.replace(/^\//, ""),
          state: item.State?.Status ?? "running",
          startedAt: item.State?.StartedAt,
          mounts: (item.Mounts ?? []).filter((mount) => mount.Type === "bind" && mount.Source).map((mount) => mount.Source as string),
          stats: sample?.cpuPct !== undefined && Number.isFinite(sample.cpuPct) ? { cpuPct: sample.cpuPct, memBytes: sample.memBytes ?? 0 } : undefined,
        };
      });
    } catch {
      this.containers = [];
      this.dockerOffUntil = Date.now() + DOCKER_RETRY_MS;
    }
  }

  /** CPU and memory of the process and everything it started. */
  processStats(pid: number | undefined): ResourceStats | undefined {
    if (!pid || !this.procs.has(pid)) return undefined;
    const children = new Map<number, number[]>();
    for (const [child, row] of this.procs) children.set(row.ppid, [...(children.get(row.ppid) ?? []), child]);
    let cpuPct = 0;
    let memBytes = 0;
    const stack = [pid];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const current = stack.pop() as number;
      if (seen.has(current)) continue;
      seen.add(current);
      const row = this.procs.get(current);
      if (!row) continue;
      cpuPct += row.cpuPct;
      memBytes += row.memBytes;
      stack.push(...(children.get(current) ?? []));
    }
    return { cpuPct: Math.round(cpuPct * 10) / 10, memBytes };
  }

  /** Running containers with a bind mount at or inside the project folder. */
  containersFor(projectPath: string): ContainerSummary[] {
    return this.containers
      .filter((container) => container.mounts.some((source) => source === projectPath || source.startsWith(`${projectPath}/`)))
      .map(({ mounts: _mounts, ...container }) => container);
  }
}
