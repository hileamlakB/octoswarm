/**
 * Process memory for the resource monitor: one process tree's resident memory (a heavy command
 * and its children), and every process at once when the heaviest agents must be found. Linux
 * reads /proc; elsewhere `ps` supplies RSS.
 */
import { execFile } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { promisify } from "node:util";

const run = promisify(execFile);
const PAGE_BYTES = 4096;

export interface ProcRow {
  ppid: number;
  rssBytes: number;
}

function read(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Every process with its parent and RSS. */
export async function processTable(): Promise<Map<number, ProcRow>> {
  const rows = new Map<number, ProcRow>();
  if (process.platform === "linux") {
    let names: string[] = [];
    try {
      names = readdirSync("/proc");
    } catch {
      return rows;
    }
    for (const name of names) {
      if (!/^\d+$/.test(name)) continue;
      const stat = read(`/proc/${name}/stat`);
      if (!stat) continue;
      const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      rows.set(Number(name), { ppid: Number(fields[1]), rssBytes: Number(fields[21]) * PAGE_BYTES });
    }
    return rows;
  }
  try {
    const { stdout } = await run("ps", ["-A", "-o", "pid=,ppid=,rss="], { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 });
    for (const line of stdout.split("\n")) {
      const [pid, ppid, rss] = line.trim().split(/\s+/).map(Number);
      if (pid && Number.isFinite(ppid) && Number.isFinite(rss)) rows.set(pid, { ppid: ppid!, rssBytes: rss! * 1024 });
    }
  } catch {
    // No ps: sizes stay unknown.
  }
  return rows;
}

/** RSS of each root's process tree, from one process table. */
export function treeSizes(table: Map<number, ProcRow>, roots: readonly number[]): Map<number, number> {
  const children = new Map<number, number[]>();
  for (const [pid, row] of table) children.set(row.ppid, [...(children.get(row.ppid) ?? []), pid]);
  const sizes = new Map<number, number>();
  for (const root of roots) {
    let total = 0;
    const stack = [root];
    const seen = new Set<number>();
    while (stack.length > 0) {
      const pid = stack.pop()!;
      if (seen.has(pid)) continue;
      seen.add(pid);
      total += table.get(pid)?.rssBytes ?? 0;
      stack.push(...(children.get(pid) ?? []));
    }
    sizes.set(root, total);
  }
  return sizes;
}

/**
 * Anonymous RSS of one process and its descendants (statm resident minus shared, which leaves out
 * mapped files and shared memory, so it matches what the command adds to the working set),
 * walking /proc/<pid>/task/<pid>/children on Linux so a handful of heavy commands cost a handful
 * of reads. Undefined when the tree is gone.
 */
export function linuxTreeRss(pid: number): { bytes: number; pids: number[] } | undefined {
  const pids: number[] = [];
  let bytes = 0;
  const stack = [pid];
  while (stack.length > 0 && pids.length < 256) {
    const current = stack.pop()!;
    const statm = read(`/proc/${current}/statm`);
    if (statm === undefined) continue;
    pids.push(current);
    const [, resident, shared] = statm.split(" ").map(Number);
    bytes += Math.max(0, (resident ?? 0) - (shared ?? 0)) * PAGE_BYTES;
    for (const child of (read(`/proc/${current}/task/${current}/children`) ?? "").trim().split(/\s+/)) if (child) stack.push(Number(child));
  }
  return pids.length > 0 ? { bytes, pids } : undefined;
}
