import type { AgentStatus, ForkKind, TaskStatus, TokenUsage } from "../../../src/events/types.js";

export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
}

export function formatClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mmss = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
  return hours > 0 ? `${hours}:${mmss}` : mmss;
}

export function formatTokens(count: number): string {
  if (count < 1000) return String(count);
  if (count < 999_500) return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  if (count < 999_995_000) return `${(count / 1_000_000).toFixed(2)}M`;
  return `${(count / 1_000_000_000).toFixed(2)}B`;
}

export function totalTokens(usage: TokenUsage): number {
  return usage.inputTokens + usage.outputTokens;
}

export function formatCost(usd: number): string {
  if (usd === 0) return "$0";
  if (usd < 0.01) return "<$0.01";
  return `$${usd.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/** A cost that may leave out unpriced tokens: "n/a" when nothing was priced, never "$0". */
export function formatCostOf(item: { costUsd: number; costUnpriced?: boolean }): string {
  if (!item.costUnpriced) return formatCost(item.costUsd);
  return item.costUsd > 0 ? `${formatCost(item.costUsd)} + n/a` : "n/a";
}

/** Share of input tokens read from the prompt cache; undefined without input. */
export function cacheHitRate(usage: TokenUsage): number | undefined {
  return usage.inputTokens > 0 ? usage.cachedInputTokens / usage.inputTokens : undefined;
}

export function formatShare(share: number): string {
  return `${Math.round(share * 100)}%`;
}

/** How an agent's session started, when it did not start empty (see docs/forking.md). */
export const FORK_LABEL: Record<ForkKind, string> = {
  base: "forked from the run's warm base session",
  retry: "continues the failed attempt's session",
  parent: "forked from the session of the agent that spawned it",
};

interface CacheFacts {
  usage: TokenUsage;
  fork?: { kind: ForkKind; fromAgent?: string };
  firstRequest?: { inputTokens: number; cachedInputTokens: number; costUsd?: number };
}

/** Hover text: how much of the agent's input came from the prompt cache, and what its first request cost. */
export function cacheTitle(agent: CacheFacts): string | undefined {
  const rate = cacheHitRate(agent.usage);
  if (rate === undefined) return undefined;
  const lines = [`Prompt cache: ${formatShare(rate)} of ${formatTokens(agent.usage.inputTokens)} input tokens read from cache.`];
  const first = agent.firstRequest;
  if (first && first.inputTokens > 0) {
    lines.push(`First request: ${first.costUsd !== undefined ? `${formatCost(first.costUsd)}, ` : ""}${formatShare(first.cachedInputTokens / first.inputTokens)} of ${formatTokens(first.inputTokens)} from cache.`);
  }
  if (agent.fork) lines.push(`Started ${FORK_LABEL[agent.fork.kind]}${agent.fork.fromAgent ? ` (${agent.fork.fromAgent})` : ""}.`);
  return lines.join("\n");
}

/** Hover text for the run: cache hits, what first requests cost, and how many agents started from a fork. */
export function runCacheTitle(totals: { usage: TokenUsage; costUsd: number; coldStartUsd?: number; coldStarts?: number; forked?: number; forkBases?: number; forkBaseUsd?: number }): string | undefined {
  const rate = cacheHitRate(totals.usage);
  if (rate === undefined) return undefined;
  const lines = [`Prompt cache: ${formatShare(rate)} of input tokens read from cache.`];
  if (totals.coldStarts) {
    const share = totals.costUsd > 0 ? ` (${formatShare((totals.coldStartUsd ?? 0) / totals.costUsd)} of the cost)` : "";
    lines.push(`First requests of ${plural(totals.coldStarts, "agent")} with per-request usage: ${formatCost(totals.coldStartUsd ?? 0)}${share}.`);
  }
  if (totals.forked) lines.push(`${plural(totals.forked, "agent")} started from a forked session instead of an empty one.`);
  if (totals.forkBases) lines.push(`${plural(totals.forkBases, "warm base session")} primed for ${formatCost(totals.forkBaseUsd ?? 0)}.`);
  return lines.join("\n");
}

/** Hover text for a cost re-derived from an older log; see `RunTotals.costCorrectionUsd`. */
export function correctionTitle(correctionUsd: number | undefined): string | undefined {
  if (Math.abs(correctionUsd ?? 0) < 0.005) return undefined;
  if (correctionUsd! < 0) return `Corrected +${formatCost(-correctionUsd!)} (older price table)`;
  return `Corrected −${formatCost(correctionUsd!)} (double-counted resumes and estimates)`;
}

export function elapsed(fromIso: string, toIso: string | undefined, nowMs: number): number {
  const end = toIso ? Date.parse(toIso) : nowMs;
  return Math.max(0, end - Date.parse(fromIso));
}

export type DisplayStatus = "queued" | "running" | "blocked" | "done" | "failed" | "cancelled" | "cut_off";

export function agentDisplayStatus(status: AgentStatus): DisplayStatus {
  if (status === "interrupted") return "failed";
  return status;
}

export function taskDisplayStatus(status: TaskStatus): DisplayStatus {
  switch (status) {
    case "pending":
    case "queued":
      return "queued";
    case "running":
    case "gating":
    case "merging":
      return "running";
    default:
      return status;
  }
}

const STATUS_LABEL: Record<string, string> = {
  pending: "Waiting",
  queued: "Queued",
  running: "Running",
  gating: "Checking",
  merging: "Merging",
  blocked: "Blocked",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
  interrupted: "Interrupted",
  cut_off: "Cut off",
  completed: "Completed",
  stopped: "Stopped",
};

/** Sentence-case word for any agent, task or run status. */
export function statusLabel(status: string): string {
  return STATUS_LABEL[status] ?? status.charAt(0).toUpperCase() + status.slice(1);
}

const ROLE_LABEL: Record<string, string> = { orchestrator: "Orchestrator", planner: "Planner", worker: "Worker", subagent: "Subagent" };

export function roleLabel(role: string): string {
  return ROLE_LABEL[role] ?? role;
}

export { goalSettings, splitGoal } from "../../../src/state/goal.js";
export { runSummaryOf, runTitleOf } from "../../../src/state/run-state.js";

/** Kind of agent in the one agent tree; planners and the orchestrator have none. */
export type AgentKind = "managed" | "in-process";
export type KindFilter = "all" | AgentKind;

export function agentKind(agent: { role: string }): AgentKind | undefined {
  if (agent.role === "worker") return "managed";
  if (agent.role === "subagent") return "in-process";
  return undefined;
}

/** Faded by the kind filter. Planners and the orchestrator always stay shown. */
export function kindDimmed(agent: { role: string }, filter: KindFilter | undefined): boolean {
  const kind = agentKind(agent);
  return filter !== undefined && filter !== "all" && kind !== undefined && kind !== filter;
}

/** "16 agents · 6 managed · 10 in-process"; planners are counted apart. */
export function agentCountText(counts: { managed: number; inProcess: number }): string {
  const total = counts.managed + counts.inProcess;
  return `${plural(total, "agent")}: ${counts.managed.toLocaleString()} managed, ${counts.inProcess.toLocaleString()} in-process`;
}

export function plural(count: number, word: string, many = `${word}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? word : many}`;
}

export function formatChars(chars: number): string {
  return chars < 1000 ? plural(chars, "character") : `${(chars / 1000).toFixed(1)}k characters`;
}

export function shortDateTime(iso?: string): string {
  if (!iso) return "";
  return new Date(iso).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

/** Strips the "[plan r1]" style provenance prefix the planner puts on memory lines. */
export function stripProvenance(text: string): string {
  return text.replace(/^\[[^\]]+\]\s*/, "");
}

export function timeOfDay(iso: string): string {
  return new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
}

/** "now", "45s ago", "12m ago", "3h ago", "4d ago". */
export function relativeTime(iso: string | undefined, nowMs: number): string {
  if (!iso) return "";
  const seconds = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (!Number.isFinite(seconds)) return "";
  if (seconds < 5) return "now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86_400)}d ago`;
}

const PROJECT_STATUS: Record<string, { label: string; display: DisplayStatus }> = {
  running: { label: "Running", display: "running" },
  "needs-you": { label: "Needs you", display: "blocked" },
  blocked: { label: "Blocked", display: "blocked" },
  done: { label: "Done", display: "done" },
  failed: { label: "Failed", display: "failed" },
  stopped: { label: "Stopped", display: "cancelled" },
  idle: { label: "Idle", display: "queued" },
};

export function projectStatusLabel(status: string): string {
  return PROJECT_STATUS[status]?.label ?? statusLabel(status);
}

export function projectDisplayStatus(status: string): DisplayStatus {
  return PROJECT_STATUS[status]?.display ?? "queued";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
}

export function formatCpu(pct: number): string {
  return `${pct < 10 ? pct.toFixed(1) : Math.round(pct)}%`;
}

/** The Needs-you section's name: under full autonomy nothing needs the user, so it lists the decisions made. */
export function needsLabel(autonomy: "ask" | "full" | undefined): string {
  return autonomy === "full" ? "Decisions" : "Needs you";
}
