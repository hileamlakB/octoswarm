/**
 * Every project on the machine and its current state, for the multi-project tracker.
 *
 * Projects come from the registry (~/.octoswarm/projects.json), from `--root` directories scanned
 * one level deep, and from paths given on the command line. A folder with `.octoswarm/runs` is an
 * Octoswarm project; one with a `.loop/` folder is a single-agent loop. Discovery runs on every
 * call, so new projects and runs show up without a restart.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join, resolve } from "node:path";
import { listRuns, runsDir, type RunSummary } from "../state/run-store.js";
import { readChecksFile } from "./checks.js";
import { isLoopFolder, loopDetail, loopStatus, loopWallMs, readLoop } from "./loop.js";
import { readRegistry, registryPath } from "./registry.js";
import { RunCache } from "./run-cache.js";
import type { ResourceMonitor } from "./resources.js";
import type { ProjectsSource } from "./source.js";
import { compareProjects, type HostInfo, type Overview, type ProjectDetail, type ProjectKind, type ProjectRunSummary, type ProjectSource, type ProjectSummary } from "./types.js";

export interface CatalogOptions {
  /** Read the registry file (default true). */
  registry?: boolean;
  registryFile?: string;
  /** Directories whose immediate subfolders are projects. */
  roots?: string[];
  /** Project folders listed explicitly. */
  paths?: string[];
  /** Shown as the top of the sidebar tree (default: the machine's hostname). */
  hostName?: string;
  /** CPU and memory for agent processes and project containers. */
  monitor?: ResourceMonitor;
  /** Also list single-agent loop folders (`.loop/`); off unless set. */
  loops?: boolean;
}

export interface ProjectRef {
  id: string;
  name: string;
  path: string;
  kind: ProjectKind;
  sources: ProjectSource[];
}

const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function realpathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isDir(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function projectKind(path: string): ProjectKind | undefined {
  if (isDir(runsDir(path))) return "octoswarm";
  if (isLoopFolder(path)) return "loop";
  return undefined;
}

function slug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "project";
}

export function discoverProjects(options: CatalogOptions): ProjectRef[] {
  const found = new Map<string, { name?: string; sources: Set<ProjectSource> }>();
  const add = (path: string, source: ProjectSource, name?: string): void => {
    const entry = found.get(path) ?? { sources: new Set<ProjectSource>() };
    entry.sources.add(source);
    entry.name ??= name;
    found.set(path, entry);
  };
  if (options.registry !== false) {
    try {
      for (const entry of readRegistry(options.registryFile ?? registryPath())) add(resolve(entry.path), "registry", entry.name);
    } catch {
      // A malformed registry hides its projects; roots and paths still work.
    }
  }
  for (const root of options.roots ?? []) {
    const dir = resolve(root);
    if (projectKind(dir)) add(dir, "root");
    let children: string[] = [];
    try {
      children = readdirSync(dir);
    } catch {
      continue;
    }
    for (const child of children) {
      if (child.startsWith(".")) continue;
      const path = join(dir, child);
      if (isDir(path) && projectKind(path)) add(path, "root");
    }
  }
  for (const path of options.paths ?? []) add(resolve(path), "path");

  const refs = [...found.entries()]
    .map(([path, entry]) => ({ path, name: entry.name ?? basename(path), sources: [...entry.sources], kind: projectKind(path) ?? "octoswarm" }))
    .filter((ref) => options.loops === true || ref.kind !== "loop")
    .sort((a, b) => a.path.localeCompare(b.path));
  const taken = new Map<string, number>();
  for (const ref of refs) taken.set(slug(ref.name), (taken.get(slug(ref.name)) ?? 0) + 1);
  return refs.map((ref) => {
    const base = slug(ref.name);
    const id = (taken.get(base) ?? 0) > 1 ? `${base}-${createHash("sha256").update(ref.path).digest("hex").slice(0, 6)}` : base;
    return { ...ref, id };
  });
}

function emptySummary(ref: ProjectRef): ProjectSummary {
  return {
    ...ref,
    status: "idle",
    agents: { running: 0, total: 0, backends: [] },
    costUsd: 0,
    costEstimated: false,
    totalCostUsd: 0,
    needsYou: 0,
    runCount: 0,
    runs: [],
    containers: [],
  };
}

/** The local machine's projects, read straight from their folders. */
export class ProjectCatalog implements ProjectsSource {
  private readonly runCache = new RunCache();
  readonly host: HostInfo;

  constructor(private readonly options: CatalogOptions) {
    const name = options.hostName ?? hostname();
    this.host = { id: slug(name), name };
  }

  start(): void {
    this.options.monitor?.start();
  }

  stop(): void {
    this.options.monitor?.stop();
  }

  runs(projectId: string): RunSummary[] | undefined {
    const ref = this.find(projectId);
    if (!ref) return undefined;
    return ref.kind === "octoswarm" ? listRuns(ref.path, { skipUnreadable: true, cached: true }) : [];
  }

  refs(): ProjectRef[] {
    return discoverProjects(this.options);
  }

  find(id: string): ProjectRef | undefined {
    return this.refs().find((ref) => ref.id === id);
  }

  /** Serves `path` from now on (a run was just started there) and returns its project id. */
  addPath(path: string): string | undefined {
    const real = realpathOf(path);
    const existing = this.refs().find((ref) => realpathOf(ref.path) === real);
    if (existing) return existing.id;
    this.options.paths = [...(this.options.paths ?? []), real];
    return this.refs().find((ref) => realpathOf(ref.path) === real)?.id;
  }

  overview(nowMs = Date.now()): Overview {
    const seen = new Set<string>();
    const projects = this.refs().map((ref) => this.summarize(ref, nowMs, seen));
    this.runCache.retain(seen);
    return { generatedAt: new Date(nowMs).toISOString(), host: this.host, projects: projects.sort(compareProjects) };
  }

  /** The run's directory, if the project has a run with this id. */
  runDir(projectId: string, runId: string): string | undefined {
    const ref = this.find(projectId);
    if (!ref || !RUN_ID.test(runId)) return undefined;
    const dir = join(runsDir(ref.path), runId);
    return existsSync(join(dir, "events.jsonl")) ? dir : undefined;
  }

  async detail(id: string, nowMs = Date.now()): Promise<ProjectDetail | undefined> {
    const ref = this.find(id);
    if (!ref) return undefined;
    const project = this.summarize(ref, nowMs);
    if (ref.kind !== "loop") return { project };
    return { project, loop: await loopDetail(ref.path, readLoop(ref.path)) };
  }

  /** Files a loop's log view tails: the driver log and the newest session transcript. */
  loopLogFiles(id: string): { driver: string; transcripts: string } | undefined {
    const ref = this.find(id);
    if (!ref || ref.kind !== "loop") return undefined;
    return { driver: join(ref.path, ".loop", "driver.log"), transcripts: join(ref.path, ".loop", "transcripts") };
  }

  private summarize(ref: ProjectRef, nowMs: number, seen?: Set<string>): ProjectSummary {
    if (!isDir(ref.path)) return { ...emptySummary(ref), detail: "Folder not found", error: `Not found: ${ref.path}` };
    try {
      const summary = ref.kind === "loop" ? this.summarizeLoop(ref, nowMs) : this.summarizeOctoswarm(ref, nowMs, seen);
      return this.withStats(summary);
    } catch (error) {
      return { ...emptySummary(ref), error: error instanceof Error ? error.message : String(error) };
    }
  }

  private withStats(summary: ProjectSummary): ProjectSummary {
    const monitor = this.options.monitor;
    if (!monitor) return summary;
    summary.containers = monitor.containersFor(summary.path);
    summary.runs = summary.runs.map((run) =>
      run.live ? { ...run, agentList: run.agentList.map((agent) => (agent.status === "running" ? { ...agent, stats: monitor.processStats(agent.pid) } : agent)) } : run,
    );
    return summary;
  }

  private summarizeOctoswarm(ref: ProjectRef, nowMs: number, seen?: Set<string>): ProjectSummary {
    const dir = runsDir(ref.path);
    const runs: ProjectRunSummary[] = [];
    for (const name of isDir(dir) ? readdirSync(dir) : []) {
      if (!RUN_ID.test(name)) continue;
      const runDir = join(dir, name);
      seen?.add(runDir);
      const summary = this.runCache.summarize(runDir, nowMs);
      if (summary) runs.push(summary);
    }
    runs.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const checks = readChecksFile(ref.path);
    const primary = runs.find((run) => run.live && run.runStatus === "running") ?? runs[0];
    if (!primary) return { ...emptySummary(ref), detail: "No runs", checks };
    const lastActivity = runs.map((run) => run.lastActivity ?? run.startedAt).sort().at(-1);
    return {
      ...ref,
      status: primary.status,
      detail: primary.finishReason,
      title: primary.goal,
      runTitle: primary.title,
      runSummary: primary.summary,
      runId: primary.runId,
      startedAt: primary.startedAt,
      endedAt: primary.endedAt,
      wallMs: primary.wallMs,
      tasks: primary.tasks,
      agents: primary.agents,
      merges: primary.merges,
      costUsd: primary.costUsd,
      costEstimated: primary.costEstimated,
      costCorrected: primary.costCorrected,
      totalCostUsd: runs.reduce((sum, run) => sum + run.costUsd, 0),
      lastActivity,
      needsYou: primary.needsYou,
      runCount: runs.length,
      checks,
      runs,
      containers: [],
    };
  }

  private summarizeLoop(ref: ProjectRef, nowMs: number): ProjectSummary {
    const loop = readLoop(ref.path);
    const { status, detail } = loopStatus(loop, nowMs);
    const { backend, model } = loop.summary;
    const running = status === "running" ? 1 : 0;
    return {
      ...ref,
      status,
      detail,
      startedAt: loop.startedAt,
      endedAt: status === "running" ? undefined : (loop.stoppedAt ?? loop.sessions.at(-1)?.end),
      wallMs: loopWallMs(loop, status, nowMs),
      agents: { running, total: backend ? 1 : 0, backends: backend ? [{ backend, running, total: 1, models: model ? [model] : [] }] : [] },
      costUsd: loop.costUsd,
      costEstimated: false,
      totalCostUsd: loop.costUsd,
      lastActivity: loop.lastActivityMs === undefined ? undefined : new Date(loop.lastActivityMs).toISOString(),
      needsYou: 0,
      runCount: loop.sessions.length,
      checks: readChecksFile(ref.path) ?? loop.checks,
      runs: [],
      loop: loop.summary,
      containers: [],
    };
  }
}
