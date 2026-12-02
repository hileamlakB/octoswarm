import type { TaskSpec, TaskStatus } from "../events/types.js";

export interface SchedulableTask {
  spec: TaskSpec;
  status: TaskStatus;
}

export class PlanCycleError extends Error {
  constructor(readonly cycle: string[]) {
    super(`Task dependency cycle: ${cycle.join(" -> ")}`);
    this.name = "PlanCycleError";
  }
}

/** Returns a cycle (as a path of task ids) if the dependency graph has one. */
export function findCycle(specs: readonly TaskSpec[]): string[] | undefined {
  const byId = new Map(specs.map((spec) => [spec.id, spec]));
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];

  const visit = (id: string): string[] | undefined => {
    const current = state.get(id);
    if (current === "done") return undefined;
    if (current === "visiting") return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, "visiting");
    stack.push(id);
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!byId.has(dep)) continue;
      const cycle = visit(dep);
      if (cycle) return cycle;
    }
    stack.pop();
    state.set(id, "done");
    return undefined;
  };

  for (const spec of specs) {
    const cycle = visit(spec.id);
    if (cycle) return cycle;
  }
  return undefined;
}

/** Tasks whose dependencies are all done and that are waiting to run, in plan order. */
export function readyTasks(tasks: readonly SchedulableTask[]): SchedulableTask[] {
  const statusById = new Map(tasks.map((task) => [task.spec.id, task.status]));
  return tasks.filter(
    (task) =>
      (task.status === "pending" || task.status === "queued") &&
      task.spec.dependsOn.every((dep) => statusById.get(dep) === "done"),
  );
}

/**
 * Pending tasks that can never become ready because a dependency is missing, failed,
 * blocked or cancelled. These need a planner decision.
 */
export function stuckTasks(tasks: readonly SchedulableTask[]): SchedulableTask[] {
  const statusById = new Map(tasks.map((task) => [task.spec.id, task.status]));
  const deadEnd = (id: string, seen: Set<string>): boolean => {
    const status = statusById.get(id);
    if (status === undefined || status === "failed" || status === "blocked" || status === "cancelled") return true;
    if (seen.has(id)) return false;
    seen.add(id);
    const spec = tasks.find((task) => task.spec.id === id)?.spec;
    return (spec?.dependsOn ?? []).some((dep) => deadEnd(dep, seen));
  };
  return tasks.filter(
    (task) => (task.status === "pending" || task.status === "queued") && task.spec.dependsOn.some((dep) => deadEnd(dep, new Set())),
  );
}

/** Topological order of the given specs (dependencies first). Throws on cycles. */
export function topoOrder(specs: readonly TaskSpec[]): TaskSpec[] {
  const cycle = findCycle(specs);
  if (cycle) throw new PlanCycleError(cycle);
  const byId = new Map(specs.map((spec) => [spec.id, spec]));
  const ordered: TaskSpec[] = [];
  const placed = new Set<string>();
  const place = (spec: TaskSpec): void => {
    if (placed.has(spec.id)) return;
    for (const dep of spec.dependsOn) {
      const depSpec = byId.get(dep);
      if (depSpec) place(depSpec);
    }
    placed.add(spec.id);
    ordered.push(spec);
  };
  specs.forEach(place);
  return ordered;
}
