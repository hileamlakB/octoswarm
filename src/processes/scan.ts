/**
 * One snapshot of the machine's processes with what the reaper needs: parent, process group,
 * start time (so a reused pid is never mistaken for the process seen earlier), name, resident
 * memory, and the ownership marker Octoswarm stamps into the environment of every agent and gate
 * command it starts. Linux reads /proc (`environ` is readable for the run's own user only, which
 * is also the only user it may signal). macOS asks `ps`, whose `-E` shows the environment of the
 * user's own processes; elsewhere markers are unknown and only descendants and snapshots count.
 */
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const PAGE_BYTES = 4096;

/** The run that started a process (inherited by everything it starts). */
export const RUN_ENV = "OCTOSWARM_RUN_ID";
/** The attempt or gate run within that run: an agent id, or `gate:<id>`. */
export const OWNER_ENV = "OCTOSWARM_OWNER";
/** The heavy-command slot a process runs under (set by the shim for the real command and what it starts). */
export const HEAVY_ENV = "OCTOSWARM_HEAVY_ID";

export interface ProcInfo {
  pid: number;
  ppid: number;
  pgid: number;
  /** Opaque start time; equal values mean the same process. */
  start: string;
  name: string;
  rssBytes: number;
  /** Zombie: already dead, waiting for its parent to collect it. */
  zombie?: boolean;
  /** Scheduler state letter where the host tells (Linux: R, S, D, ...). */
  state?: string;
  /** CPU time used so far (user + system) in clock ticks, where the host tells. */
  cpuTicks?: number;
  run?: string;
  owner?: string;
  /** `OCTOSWARM_HEAVY_ID`: the heavy-command slot it runs under. */
  heavy?: string;
  /** Full argv, read only for `docker` processes (to find the containers they started). */
  argv?: string[];
}

export type ProcTable = Map<number, ProcInfo>;

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function markersFromEnviron(environ: string): { run?: string; owner?: string; heavy?: string } {
  const out: { run?: string; owner?: string; heavy?: string } = {};
  for (const entry of environ.split("\0")) {
    if (entry.startsWith(`${RUN_ENV}=`)) out.run = entry.slice(RUN_ENV.length + 1);
    else if (entry.startsWith(`${OWNER_ENV}=`)) out.owner = entry.slice(OWNER_ENV.length + 1);
    else if (entry.startsWith(`${HEAVY_ENV}=`)) out.heavy = entry.slice(HEAVY_ENV.length + 1);
  }
  return out;
}

/** Parses one /proc/<pid>/stat line; undefined when malformed. */
export function parseStat(pid: number, stat: string): ProcInfo | undefined {
  const open = stat.indexOf("(");
  const close = stat.lastIndexOf(")");
  if (open < 0 || close < open) return undefined;
  const fields = stat.slice(close + 2).split(" ");
  if (fields.length < 22) return undefined;
  return {
    pid,
    name: stat.slice(open + 1, close),
    zombie: fields[0] === "Z" || fields[0] === "X",
    state: fields[0]!,
    ppid: Number(fields[1]),
    pgid: Number(fields[2]),
    start: fields[19]!,
    rssBytes: Number(fields[21]) * PAGE_BYTES,
    cpuTicks: Number(fields[11]) + Number(fields[12]),
  };
}

function linuxTable(markers: boolean): ProcTable {
  const table: ProcTable = new Map();
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return table;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    const stat = read(`/proc/${pid}/stat`);
    const info = stat ? parseStat(pid, stat) : undefined;
    if (!info) continue;
    if (markers && !info.zombie) {
      const environ = read(`/proc/${pid}/environ`);
      if (environ) Object.assign(info, markersFromEnviron(environ));
      if (info.name === "docker") info.argv = (read(`/proc/${pid}/cmdline`) ?? "").split("\0").filter(Boolean);
    }
    table.set(pid, info);
  }
  return table;
}

const MARKER_PATTERN = new RegExp(`(?:^|\\s)(${RUN_ENV}|${OWNER_ENV}|${HEAVY_ENV})=(\\S+)`, "g");

/** One `ps -A -ww -E -o pid=,ppid=,pgid=,rss=,stat=,lstart=,command=` line (lstart is five words). */
export function parsePsLine(line: string, markers: boolean): ProcInfo | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/.exec(line);
  if (!match) return undefined;
  const command = match[7]!;
  const info: ProcInfo = {
    pid: Number(match[1]),
    ppid: Number(match[2]),
    pgid: Number(match[3]),
    rssBytes: Number(match[4]) * 1024,
    zombie: match[5]!.startsWith("Z"),
    state: match[5]![0]!,
    start: match[6]!.replace(/\s+/g, " "),
    name: (command.split(/\s+/)[0] ?? "").split("/").pop() ?? "",
  };
  if (markers) {
    for (const found of command.matchAll(MARKER_PATTERN)) {
      if (found[1] === RUN_ENV) info.run = found[2];
      else if (found[1] === HEAVY_ENV) info.heavy = found[2];
      else info.owner = found[2];
    }
    if (info.name === "docker") info.argv = command.split(/\s+/);
  }
  return info;
}

async function psTable(markers: boolean): Promise<ProcTable> {
  const table: ProcTable = new Map();
  try {
    const args = ["-A", "-ww", ...(markers && process.platform === "darwin" ? ["-E"] : []), "-o", "pid=,ppid=,pgid=,rss=,stat=,lstart=,command="];
    const { stdout } = await run("ps", args, { timeout: 10_000, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: "C" } });
    for (const line of stdout.split("\n")) {
      const info = parsePsLine(line, markers && process.platform === "darwin");
      if (info) table.set(info.pid, info);
    }
  } catch {
    // No ps: nothing is known, so nothing is reaped.
  }
  return table;
}

/** Every visible process; with `markers`, also the ownership stamp of the user's own processes. */
export function scanProcesses(markers: boolean): Promise<ProcTable> {
  if (process.platform === "linux") return Promise.resolve(linuxTable(markers));
  return psTable(markers);
}

/** Is `pid` still the process recorded as `start`? Zombies count as gone. */
export function sameProcess(table: ProcTable, pid: number, start: string): boolean {
  const info = table.get(pid);
  return info !== undefined && !info.zombie && info.start === start;
}

/** Each process's children, from one table. */
export function childrenOf(table: ProcTable): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const info of table.values()) {
    const list = children.get(info.ppid);
    if (list) list.push(info.pid);
    else children.set(info.ppid, [info.pid]);
  }
  return children;
}

/** `pid` and its ancestors up to init. */
export function ancestry(table: ProcTable, pid: number): Set<number> {
  const seen = new Set<number>();
  let current: number | undefined = pid;
  while (current !== undefined && current > 0 && !seen.has(current)) {
    seen.add(current);
    current = table.get(current)?.ppid;
  }
  return seen;
}

const DOCKER_GLOBAL_WITH_VALUE = new Set(["--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert", "--tlscert", "--tlskey"]);

/** Container names a `docker run`/`docker create` command line gives (`--name x` or `--name=x`). */
export function dockerRunName(argv: readonly string[]): string | undefined {
  let verb = 1;
  while (verb < argv.length && argv[verb]!.startsWith("-")) verb += DOCKER_GLOBAL_WITH_VALUE.has(argv[verb]!) ? 2 : 1;
  if (argv[verb] === "container") verb++;
  if (!["run", "create"].includes(argv[verb] ?? "")) return undefined;
  for (let index = verb + 1; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === "--name" && argv[index + 1]) return argv[index + 1];
    if (arg.startsWith("--name=")) return arg.slice(7);
  }
  return undefined;
}
