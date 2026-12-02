/**
 * How much the run spent on what: agents by role, cost split between planning, workers and the
 * harness itself, and signs of wasted work. Dependency-free: shared by `status` and the UI.
 */
import type { CapNotice, RunState } from "./run-state.js";

export interface Efficiency {
  agents: { planners: number; workers: number; subagents: number; total: number };
  /** Subagent cost is inside its worker's (the backend bills one session), so it has no column. */
  cost: { planners: number; workers: number; harness: number; total: number };
  /** Tokens subagents used, already counted in their workers' totals. */
  subagentTokens: number;
  workerTokens: number;
  /** Worker attempts beyond the first per task. */
  retries: number;
  /** Spend on worker attempts that failed, were cancelled or were interrupted. */
  wastedCostUsd: number;
  /** Workers that finished without a single commit. */
  noOpWorkers: string[];
  caps: CapNotice[];
  shape: TreeShape;
}

export interface TreeShape {
  /** Most planners, workers and subagents alive at the same moment. */
  peakAgents: number;
  peakWorkers: number;
  /** Levels below the orchestrator: a worker is 1, its subagent 2, that subagent's child 3. */
  maxDepth: number;
}

export function treeShape(state: RunState): TreeShape {
  const agents = Object.values(state.agents).filter((agent) => agent.role !== "orchestrator");
  const peak = (items: typeof agents): number => {
    const edges = items.flatMap((agent) => [
      { at: Date.parse(agent.spawnedAt), delta: 1 },
      { at: agent.finishedAt ? Date.parse(agent.finishedAt) : Number.POSITIVE_INFINITY, delta: -1 },
    ]);
    edges.sort((a, b) => a.at - b.at || a.delta - b.delta);
    let live = 0;
    let most = 0;
    for (const edge of edges) most = Math.max(most, (live += edge.delta));
    return most;
  };
  const depth = (id: string): number => {
    let levels = 0;
    for (let agent = state.agents[id]; agent && agent.role !== "orchestrator" && levels <= agents.length; agent = agent.parentId ? state.agents[agent.parentId] : undefined) levels++;
    return levels;
  };
  return {
    peakAgents: peak(agents),
    peakWorkers: peak(agents.filter((agent) => agent.role === "worker")),
    maxDepth: agents.reduce((most, agent) => Math.max(most, depth(agent.id)), 0),
  };
}

export function efficiency(state: RunState): Efficiency {
  const agents = Object.values(state.agents);
  const workers = agents.filter((agent) => agent.role === "worker");
  const tokens = (agent: (typeof agents)[number]): number => agent.usage.inputTokens + agent.usage.outputTokens;
  const sum = (items: typeof agents, pick: (agent: (typeof agents)[number]) => number): number => items.reduce((total, agent) => total + pick(agent), 0);
  const planners = agents.filter((agent) => agent.role === "planner");
  const subagents = agents.filter((agent) => agent.role === "subagent");
  const harness = agents.filter((agent) => agent.role === "orchestrator");
  const attempts = new Map<string, number>();
  for (const worker of workers) if (worker.taskId) attempts.set(worker.taskId, (attempts.get(worker.taskId) ?? 0) + 1);
  return {
    agents: { planners: planners.length, workers: workers.length, subagents: subagents.length, total: planners.length + workers.length + subagents.length },
    cost: {
      planners: sum(planners, (agent) => agent.costUsd),
      workers: sum(workers, (agent) => agent.costUsd),
      harness: sum(harness, (agent) => agent.costUsd),
      total: state.totals.costUsd,
    },
    subagentTokens: sum(subagents, tokens),
    workerTokens: sum(workers, tokens),
    retries: [...attempts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0),
    wastedCostUsd: sum(
      workers.filter((agent) => agent.status === "failed" || agent.status === "cancelled" || agent.status === "interrupted"),
      (agent) => agent.costUsd,
    ),
    noOpWorkers: workers.filter((agent) => agent.status === "done" && agent.diffStat?.commits === 0).map((agent) => agent.id),
    caps: state.caps,
    shape: treeShape(state),
  };
}

/** Plain-text lines for `octoswarm status`. */
export function formatEfficiency(value: Efficiency): string[] {
  const money = (usd: number): string => `$${usd.toFixed(2)}`;
  const lines = [
    `  agents: ${value.agents.planners} planner, ${value.agents.workers} worker, ${value.agents.subagents} subagent (${value.agents.total} total)`,
    `  cost: planning ${money(value.cost.planners)}, workers ${money(value.cost.workers)}, probes ${money(value.cost.harness)}`,
    `  parallelism: ${value.shape.peakAgents} agents at once (${value.shape.peakWorkers} workers), ${value.shape.maxDepth} levels deep`,
  ];
  if (value.subagentTokens > 0 && value.workerTokens > 0) {
    lines.push(`  subagents used ${Math.round((value.subagentTokens / value.workerTokens) * 100)}% of worker tokens`);
  }
  if (value.retries > 0 || value.wastedCostUsd > 0) lines.push(`  retries: ${value.retries}, spend on failed attempts: ${money(value.wastedCostUsd)}`);
  if (value.noOpWorkers.length > 0) lines.push(`  finished without commits: ${value.noOpWorkers.join(", ")}`);
  for (const cap of value.caps) lines.push(`  cap ${cap.kind}: ${cap.used} of ${cap.limit}${cap.agentId ? ` (${cap.agentId})` : ""}`);
  return lines;
}
