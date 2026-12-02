/**
 * Per-run summaries for the projects overview, kept current without refolding whole logs: a live
 * run's state is folded once (in the shared `runFolds`, which the run view uses too) and then only
 * the bytes appended since are applied. A run that finished keeps just its summary until its log
 * changes again (a resume).
 */
import { existsSync, statSync } from "node:fs";
import { unreadHumanMessages } from "../human/messages.js";
import { costCorrected, needsViewAvailable, needsYouCount, runSummaryOf, runTitleOf, settleAbandonedRun, wallTimeMs, type RunState } from "../state/run-state.js";
import { runFolds } from "../state/run-fold.js";
import { readManifest, runIsLive, runPaths } from "../state/run-store.js";
import type { AgentBrief, BackendCount, ProjectRunSummary, ProjectStatus } from "./types.js";

interface Entry {
  size: number;
  mtimeMs: number;
  live: boolean;
  simulated: boolean;
  /** Summary of a finished run; recomputed only when the log changes. */
  settled?: ProjectRunSummary;
}

export function runProjectStatus(state: RunState, needsYou: number): ProjectStatus {
  switch (state.status) {
    case "running":
      return needsYou > 0 ? "needs-you" : "running";
    case "completed":
      return "done";
    case "failed":
      return "failed";
    default:
      return needsYou > 0 ? "blocked" : "stopped";
  }
}

function backends(state: RunState): BackendCount[] {
  const counts = new Map<string, BackendCount>();
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role === "orchestrator") continue;
    const entry = counts.get(agent.backend) ?? { backend: agent.backend, running: 0, total: 0, models: [] };
    entry.total++;
    if (agent.status === "running") entry.running++;
    if (agent.model && !entry.models.includes(agent.model)) entry.models.push(agent.model);
    counts.set(agent.backend, entry);
  }
  return [...counts.values()].sort((a, b) => b.running - a.running || b.total - a.total);
}

function agentList(state: RunState): AgentBrief[] {
  return state.agentOrder
    .map((id) => state.agents[id])
    .filter((agent): agent is NonNullable<typeof agent> => agent !== undefined && agent.role !== "orchestrator")
    .map((agent) => ({
      id: agent.id,
      parentId: agent.parentId,
      role: agent.role,
      backend: agent.backend,
      model: agent.model,
      title: agent.title.slice(0, 160),
      status: agent.status,
      taskId: agent.taskId,
      pid: agent.pid,
      activity: agent.activity?.slice(0, 160),
      spawnedAt: agent.spawnedAt,
      finishedAt: agent.finishedAt,
      costUsd: agent.costUsd,
    }));
}

export function summarizeState(state: RunState, options: { live: boolean; simulated: boolean; statusInferred: boolean; nowMs: number }): ProjectRunSummary {
  const tasks = state.taskOrder.map((id) => state.tasks[id]).filter((task) => task !== undefined);
  const needsYou = needsYouCount(state);
  const inboxUnread = unreadHumanMessages(state.humanMessages ?? []).length;
  const requestsOpen = (state.resourceRequests ?? []).filter((request) => request.status === "open").length;
  const counts = backends(state);
  // A resumed run keeps the earlier attempt's endedAt and finishReason until it finishes again.
  const ended = state.status !== "running";
  const nowIso = new Date(ended && state.endedAt ? Date.parse(state.endedAt) : options.nowMs).toISOString();
  return {
    runId: state.runId,
    goal: state.goal,
    title: runTitleOf(state),
    summary: runSummaryOf(state),
    runStatus: state.status,
    status: runProjectStatus(state, needsYou),
    finishReason: ended ? state.finishReason : undefined,
    startedAt: state.startedAt,
    endedAt: ended ? state.endedAt : undefined,
    lastActivity: state.lastTs || undefined,
    wallMs: state.startedAt ? wallTimeMs(state, nowIso) : 0,
    tasks: { done: tasks.filter((task) => task.status === "done").length, total: tasks.length },
    agents: { running: counts.reduce((sum, item) => sum + item.running, 0), total: counts.reduce((sum, item) => sum + item.total, 0), backends: counts },
    agentList: agentList(state),
    merges: state.merges.filter((merge) => merge.status === "merged").length,
    costUsd: state.totals.costUsd,
    costEstimated: state.totals.costEstimated,
    costCorrected: costCorrected(state.totals.costCorrectionUsd),
    needsYou,
    needsAvailable: needsViewAvailable(state),
    ...(state.autonomy === "full" ? { autonomy: "full" as const } : {}),
    ...(inboxUnread > 0 ? { inboxUnread } : {}),
    ...(requestsOpen > 0 ? { requestsOpen } : {}),
    live: options.live,
    simulated: options.simulated,
    statusInferred: options.statusInferred,
  };
}

function isSimulated(runDir: string): boolean {
  try {
    return readManifest(runPaths(runDir)).simulated === true;
  } catch {
    return false;
  }
}

export class RunCache {
  private readonly entries = new Map<string, Entry>();

  summarize(runDir: string, nowMs = Date.now()): ProjectRunSummary | undefined {
    const paths = runPaths(runDir);
    if (!existsSync(paths.events)) {
      this.entries.delete(runDir);
      return undefined;
    }
    const stat = statSync(paths.events);
    const live = runIsLive(paths);
    let entry = this.entries.get(runDir);
    const unchanged = entry && entry.size === stat.size && entry.mtimeMs === stat.mtimeMs && entry.live === live;
    if (unchanged && entry?.settled) return entry.settled;

    if (!entry) {
      entry = { size: 0, mtimeMs: 0, live, simulated: isSimulated(runDir) };
      this.entries.set(runDir, entry);
    }
    const fold = runFolds.read(paths.events, live);
    entry.size = stat.size;
    entry.mtimeMs = stat.mtimeMs;
    entry.live = live;
    if (!fold.state.runId) return undefined;

    const abandoned = fold.state.status === "running" && !live;
    const state: RunState = abandoned && runFolds.peek(paths.events) === fold ? structuredClone(fold.state) : fold.state;
    if (abandoned) settleAbandonedRun(state);
    const summary = summarizeState(state, { live, simulated: entry.simulated, statusInferred: abandoned, nowMs });
    entry.settled = !live && state.status !== "running" ? summary : undefined;
    return summary;
  }

  /** Drops runs that were not summarized in the latest pass. */
  retain(runDirs: ReadonlySet<string>): void {
    for (const dir of this.entries.keys()) if (!runDirs.has(dir)) this.entries.delete(dir);
  }
}
