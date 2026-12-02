import { TASK_SIZE_UNITS, type TaskSpec, type TaskStatus } from "../events/types.js";

/** Units a task counts for when the planner gave no size. */
export const UNSIZED_UNITS = 1;

export interface SuspiciousEdge {
  /** The waiting task. */
  task: string;
  /** The task it waits for. */
  dependsOn: string;
  reason?: string;
  why: string;
  /** No technical need behind it at all: ordering only, or disjoint paths with no shared interface. */
  soft: boolean;
}

export interface PlanShape {
  /** Tasks analyzed: those not yet done, failed or cancelled. */
  tasks: number;
  /** Sum of their sizes, in units. */
  totalWork: number;
  /** Longest chain of dependent work, in units, with unlimited workers. */
  criticalPath: number;
  criticalTasks: string[];
  /** Most tasks running at once with unlimited workers. */
  width: number;
  /** totalWork / criticalPath: 1 is a straight chain; higher is more parallel. */
  ratio: number;
  edges: number;
  suspicious: SuspiciousEdge[];
  /** Tasks that gave no size and counted as UNSIZED_UNITS. */
  unsized: number;
  /** Set when the run's concurrency limit is below the width: how long the plan takes at that limit. */
  limit?: ConcurrencyLimit;
}

export function taskUnits(spec: Pick<TaskSpec, "size">): number {
  return spec.size ? TASK_SIZE_UNITS[spec.size] : UNSIZED_UNITS;
}

const CLOSED: ReadonlySet<TaskStatus> = new Set(["done", "failed", "cancelled"]);

/** The literal directory or file a path pattern starts with: `src/game/**` -> `src/game`. */
function literalPrefix(pattern: string): string {
  const cut = pattern.search(/[*?[{]/);
  const path = pattern.trim().replace(/^\.\//, "");
  if (cut === -1) return path.replace(/\/+$/, "");
  const head = path.slice(0, path.search(/[*?[{]/));
  // `src/ga*.ts` stops inside a name; only the directories before it are literal.
  return head.endsWith("/") ? head.replace(/\/+$/, "") : head.replace(/\/?[^/]*$/, "");
}

function pathsOverlap(a: string, b: string): boolean {
  const left = literalPrefix(a);
  const right = literalPrefix(b);
  if (left === "" || right === "") return true;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
}

/** True when both tasks declare owned paths and none of them can touch the same file. */
export function disjointPaths(a: Pick<TaskSpec, "ownedPaths">, b: Pick<TaskSpec, "ownedPaths">): boolean {
  if (a.ownedPaths.length === 0 || b.ownedPaths.length === 0) return false;
  return !a.ownedPaths.some((left) => b.ownedPaths.some((right) => pathsOverlap(left, right)));
}

function normalized(items: readonly string[] | undefined): Set<string> {
  return new Set((items ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
}

/** Why an edge looks unnecessary, or undefined when the plan explains it. */
export function edgeSuspicion(task: TaskSpec, dependency: TaskSpec): string | undefined {
  const stated = task.dependencyReasons?.[dependency.id];
  if (stated?.kind === "order") return "declared as ordering only";
  if (!stated?.reason) return "no reason given";
  const provided = normalized(dependency.provides);
  const linked = [...normalized(task.consumes)].some((item) => provided.has(item));
  if (!linked && disjointPaths(task, dependency) && stated.kind !== "interface" && stated.kind !== "data") {
    return "owned paths are disjoint and no interface links them";
  }
  return undefined;
}

/**
 * The shape of the open part of a plan: critical path, width and parallelism with unlimited
 * workers, plus edges that look unnecessary. Done tasks count as finished at time 0.
 */
/**
 * `scope: "all"` measures the whole plan, finished tasks included (only cancelled ones and managed
 * agents left out), for showing a run's DAG after the fact.
 */
export function analyzePlan(tasks: readonly { spec: TaskSpec; status: TaskStatus }[], options: { scope?: "open" | "all" } = {}): PlanShape {
  const skip = options.scope === "all" ? (status: TaskStatus) => status === "cancelled" : (status: TaskStatus) => CLOSED.has(status);
  const open = tasks.filter((task) => !skip(task.status) && !task.spec.parent);
  const byId = new Map(open.map((task) => [task.spec.id, task.spec]));
  const finish = new Map<string, number>();
  const via = new Map<string, string | undefined>();
  const visiting = new Set<string>();
  const finishOf = (id: string): number => {
    const known = finish.get(id);
    if (known !== undefined) return known;
    const spec = byId.get(id);
    if (!spec || visiting.has(id)) return 0;
    visiting.add(id);
    let start = 0;
    let before: string | undefined;
    for (const dep of spec.dependsOn) {
      const end = byId.has(dep) ? finishOf(dep) : 0;
      if (end > start) [start, before] = [end, dep];
    }
    visiting.delete(id);
    const end = start + taskUnits(spec);
    finish.set(id, end);
    via.set(id, before);
    return end;
  };
  let criticalPath = 0;
  let last: string | undefined;
  for (const id of byId.keys()) {
    const end = finishOf(id);
    if (end > criticalPath) [criticalPath, last] = [end, id];
  }
  const criticalTasks: string[] = [];
  for (let id = last; id; id = via.get(id)) criticalTasks.unshift(id);

  const points = [...byId.values()].flatMap((spec) => {
    const end = finish.get(spec.id) ?? 0;
    return [
      { at: end - taskUnits(spec), delta: 1 },
      { at: end, delta: -1 },
    ];
  });
  points.sort((a, b) => a.at - b.at || a.delta - b.delta);
  let width = 0;
  let running = 0;
  for (const point of points) {
    running += point.delta;
    width = Math.max(width, running);
  }

  let edges = 0;
  const suspicious: SuspiciousEdge[] = [];
  for (const spec of byId.values()) {
    for (const dep of spec.dependsOn) {
      const dependency = byId.get(dep);
      if (!dependency) continue;
      edges++;
      const why = edgeSuspicion(spec, dependency);
      if (why) suspicious.push({ task: spec.id, dependsOn: dep, reason: spec.dependencyReasons?.[dep]?.reason, why, soft: softEdge(spec, dependency) });
    }
  }
  const totalWork = [...byId.values()].reduce((sum, spec) => sum + taskUnits(spec), 0);
  return {
    tasks: byId.size,
    totalWork,
    criticalPath,
    criticalTasks,
    width,
    ratio: criticalPath > 0 ? Math.round((totalWork / criticalPath) * 100) / 100 : 0,
    edges,
    suspicious,
    unsized: [...byId.values()].filter((spec) => !spec.size).length,
  };
}

/** Below this ratio a plan with suspicious edges gets a critic pass (`planning.critic: auto`). */
export const CHAIN_RATIO = 2;

/** A plan that runs close to one task at a time while some of its edges have no technical need behind them. */
export function chainLike(shape: PlanShape): boolean {
  return shape.tasks >= 3 && shape.ratio < CHAIN_RATIO && shape.suspicious.some((edge) => edge.soft);
}

export function formatShape(shape: PlanShape): string {
  if (shape.tasks === 0) return "no open tasks";
  const parts = [
    `${shape.tasks} ${shape.tasks === 1 ? "task" : "tasks"}`,
    `critical path ${round(shape.criticalPath)} of ${round(shape.totalWork)} units`,
    `width ${shape.width}`,
    `parallelism ${shape.ratio.toFixed(1)}x`,
  ];
  if (shape.suspicious.length > 0) parts.push(`${shape.suspicious.length} questionable ${shape.suspicious.length === 1 ? "edge" : "edges"}`);
  if (shape.limit) parts.push(`${round(shape.limit.length)} units at the concurrency limit of ${shape.limit.concurrency}`);
  return parts.join(", ");
}

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

/** An edge with no technical need behind it: declared ordering-only, or disjoint paths with no shared interface. */
export function softEdge(task: TaskSpec, dependency: TaskSpec): boolean {
  const kind = task.dependencyReasons?.[dependency.id]?.kind;
  if (kind === "order") return true;
  if (kind === "interface" || kind === "data" || kind === "file") return false;
  const provided = normalized(dependency.provides);
  const linked = [...normalized(task.consumes)].some((item) => provided.has(item));
  return !linked && disjointPaths(task, dependency);
}

export interface SoftlyBlocked {
  task: string;
  waitsOn: string[];
}

/** Pending tasks whose unfinished dependencies are all soft edges to tasks that are still on their way. */
export function softlyBlocked(tasks: readonly { spec: TaskSpec; status: TaskStatus }[]): SoftlyBlocked[] {
  const byId = new Map(tasks.map((task) => [task.spec.id, task]));
  const live = new Set<TaskStatus>(["pending", "queued", "running"]);
  const result: SoftlyBlocked[] = [];
  for (const task of tasks) {
    if (task.status !== "pending" && task.status !== "queued") continue;
    const waitsOn = task.spec.dependsOn.filter((dep) => byId.get(dep)?.status !== "done");
    if (waitsOn.length === 0) continue;
    const soft = waitsOn.every((dep) => {
      const dependency = byId.get(dep);
      return dependency !== undefined && live.has(dependency.status) && softEdge(task.spec, dependency.spec);
    });
    if (soft) result.push({ task: task.spec.id, waitsOn });
  }
  return result;
}

/** How ready to execute a set of task briefs is: tasks that name each thing a worker needs to start. */
export interface BriefQuality {
  tasks: number;
  ownedPaths: number;
  readFirst: number;
  tests: number;
  definitionOfDone: number;
  /** Every dependency has a reason (tasks without dependencies count). */
  explainedEdges: number;
  /** Mean share of those five a task has, 0..1. */
  completeness: number;
}

export function briefQuality(specs: readonly TaskSpec[]): BriefQuality {
  const checks = specs.map((spec) => [
    spec.ownedPaths.length > 0,
    (spec.readFirst?.length ?? 0) > 0,
    (spec.tests?.length ?? 0) > 0,
    spec.definitionOfDone.length > 0,
    spec.dependsOn.every((dep) => Boolean(spec.dependencyReasons?.[dep]?.reason)),
  ]);
  const count = (column: number) => checks.filter((row) => row[column]).length;
  const total = checks.reduce((sum, row) => sum + row.filter(Boolean).length / row.length, 0);
  return {
    tasks: specs.length,
    ownedPaths: count(0),
    readFirst: count(1),
    tests: count(2),
    definitionOfDone: count(3),
    explainedEdges: count(4),
    completeness: specs.length > 0 ? Math.round((total / specs.length) * 100) / 100 : 0,
  };
}

export function formatBriefs(quality: BriefQuality): string {
  if (quality.tasks === 0) return "no new tasks";
  return `briefs ${Math.round(quality.completeness * 100)}% complete: ${quality.readFirst}/${quality.tasks} list files to read, ${quality.tests}/${quality.tasks} name tests, ${quality.explainedEdges}/${quality.tasks} explain their dependencies`;
}

/**
 * Length of the open plan, in size units, when at most `limit` tasks run at once: list scheduling
 * that starts the ready task with the longest remaining chain first.
 */
export function scheduledLength(tasks: readonly { spec: TaskSpec; status: TaskStatus }[], limit: number): number {
  const open = tasks.filter((task) => !CLOSED.has(task.status) && !task.spec.parent).map((task) => task.spec);
  const byId = new Map(open.map((spec) => [spec.id, spec]));
  const dependents = new Map<string, string[]>();
  for (const spec of open) for (const dep of spec.dependsOn) if (byId.has(dep)) dependents.set(dep, [...(dependents.get(dep) ?? []), spec.id]);
  const tail = new Map<string, number>();
  const tailOf = (id: string, seen = new Set<string>()): number => {
    const known = tail.get(id);
    if (known !== undefined) return known;
    if (seen.has(id)) return 0;
    seen.add(id);
    const spec = byId.get(id);
    const value = (spec ? taskUnits(spec) : 0) + Math.max(0, ...(dependents.get(id) ?? []).map((next) => tailOf(next, seen)));
    tail.set(id, value);
    return value;
  };
  const waiting = new Map(open.map((spec) => [spec.id, spec.dependsOn.filter((dep) => byId.has(dep)).length]));
  const ready = open.filter((spec) => waiting.get(spec.id) === 0).map((spec) => spec.id);
  const running: { id: string; end: number }[] = [];
  let now = 0;
  let finished = 0;
  const slots = Math.max(1, limit);
  while (finished < open.length) {
    ready.sort((a, b) => tailOf(b) - tailOf(a));
    while (running.length < slots && ready.length > 0) {
      const id = ready.shift() as string;
      running.push({ id, end: now + taskUnits(byId.get(id) as TaskSpec) });
    }
    if (running.length === 0) break;
    running.sort((a, b) => a.end - b.end);
    const next = running.shift() as { id: string; end: number };
    now = next.end;
    finished++;
    for (const id of dependents.get(next.id) ?? []) {
      const left = (waiting.get(id) ?? 1) - 1;
      waiting.set(id, left);
      if (left === 0) ready.push(id);
    }
  }
  return now;
}

/** A concurrency limit that stretches the plan to at least this multiple of its critical path. */
export const LIMIT_STRETCH = 1.5;

export interface ConcurrencyLimit {
  concurrency: number;
  /** Plan length in size units at that limit. */
  length: number;
}

export function concurrencyLimit(tasks: readonly { spec: TaskSpec; status: TaskStatus }[], shape: PlanShape, concurrency: number): ConcurrencyLimit | undefined {
  if (!Number.isFinite(concurrency) || concurrency >= shape.width) return undefined;
  return { concurrency, length: scheduledLength(tasks, concurrency) };
}

export function limitBinds(shape: PlanShape, limit: ConcurrencyLimit | undefined): limit is ConcurrencyLimit {
  return limit !== undefined && shape.criticalPath > 0 && limit.length >= shape.criticalPath * LIMIT_STRETCH;
}
