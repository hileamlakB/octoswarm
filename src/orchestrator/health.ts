/**
 * Run health (`health`): conditions that leave a run stuck or thrashing for hours without anyone
 * noticing. `evaluateHealth` reads only the folded run state and the time, so a log replays to the
 * same findings. `RunHealth` checks it every minute: each finding that opens, changes severity or
 * clears is a `run_health` event (shown by `status` and the dashboard); open findings reach the
 * planner as feedback at most every `feedbackMinutes`, and the optional `notify` hook.
 */
import type { HealthConfig } from "../config/config.js";
import type { HealthDetector, HealthSeverity, RunEventInput } from "../events/types.js";
import { logger } from "../log.js";
import { runNotifyHook } from "./notify.js";
import { wallTimeMs, type HealthFinding, type RunState } from "../state/run-state.js";

/**
 * Limits the orchestrator knows beyond the folded state (config overrides). Left out, they come
 * from the state: the worker limit the user chose through the planner, and the planner's spend cap.
 */
export interface HealthLimits {
  /** The worker limit before admission lowers it; undefined: none (the resource governor decides). */
  workerLimit?: number;
  maxCostUsd?: number;
  maxWallMinutes?: number;
}

export interface Finding {
  id: string;
  detector: HealthDetector;
  severity: Exclude<HealthSeverity, "ok">;
  reason: string;
  since?: string;
  subject?: string;
}

/** A reaped command counts as repeating while its last reap is this recent and its task is live. */
const REPEAT_WINDOW_MS = 2 * 3_600_000;
/** Share of the window admission must have been paused. */
const PAUSED_SHARE = 0.9;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const minutes = (ms: number): string => {
  const total = Math.round(ms / 60_000);
  return total >= 120 ? `${(total / 60).toFixed(1)} h` : `${total} min`;
};
export const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/** An open finding stays open down to this share of its threshold, and critical down to 1.5x, so it does not flap. */
const RELEASE = 0.5;

/** The severity of `value` against `threshold` for finding `id`, given whether it is open: undefined when it is not (or no longer) a finding. */
function grade(open: Record<string, HealthFinding>, id: string, value: number, threshold: number): Finding["severity"] | undefined {
  const was = open[id]?.severity;
  if (value < threshold && !(was !== undefined && value >= threshold * RELEASE)) return undefined;
  return value >= threshold * 2 || (was === "critical" && value >= threshold * 1.5) ? "critical" : "warn";
}

/** Findings for the run as it stands at `now`. */
export function evaluateHealth(state: RunState, config: HealthConfig, now: number, limits: HealthLimits = stateLimits(state)): Finding[] {
  if (!config.enabled) return [];
  const findings: Finding[] = [];
  const add = (finding: Finding): void => void findings.push(finding);
  const open = state.health?.open ?? {};
  const gates = state.integrationGates;
  const untested = gates.merges - gates.lastGreenMerges;

  if (config.mainStuckMinutes > 0 && gates.mode === "mergeInQueue" && untested > 0) {
    // Stuck since the oldest merge that waits, or the last promotion when that is later.
    const oldest = state.merges.find((merge) => merge.status === "merged" && !merge.into && (merge.ordinal ?? 0) > gates.lastGreenMerges)?.ts ?? state.startedAt;
    const since = gates.promoted && gates.promoted.at > oldest ? gates.promoted.at : oldest;
    const stuck = now - Date.parse(since);
    const level = Number.isFinite(stuck) ? grade(open, "main_stuck", stuck, config.mainStuckMinutes * 60_000) : undefined;
    if (level) {
      const last = gates.lastFailure ? `; the last promotion failed on "${gates.lastFailure.gate}" at ${gates.lastFailure.sha.slice(0, 10)}` : gates.running ? "; a promotion is running" : "";
      add({ id: "main_stuck", detector: "main_stuck", severity: level, reason: `the base branch has not moved for ${minutes(stuck)} while ${untested} merge(s) wait on the integration branch${last}`, since });
    }
  }

  if (config.redStreak > 0 && gates.failedInRow >= config.redStreak) {
    const first = gates.checks.find((check) => check.passed === false && check.merges > gates.lastGreenMerges);
    const what = gates.mode === "mergeInQueue" ? "promotions" : "integration checks";
    add({ id: "red_streak", detector: "red_streak", severity: gates.failedInRow >= config.redStreak * 2 ? "critical" : "warn", reason: `${gates.failedInRow} ${what} in a row failed, the last on "${gates.lastFailure?.gate || "a gate"}"`, ...(first?.finishedAt ? { since: first.finishedAt } : {}) });
  }

  const resources = state.resources;
  if (config.admissionPausedMinutes > 0 && resources) {
    const window = config.admissionPausedMinutes * 60_000;
    const { pausedMs, pausedSince } = pausedIn(resources.admissions, now - 2 * window, now);
    const recent = pausedIn(resources.admissions, now - window, now).pausedMs;
    const level = grade(open, "admission_paused", recent, window * PAUSED_SHARE);
    if (level) {
      const memory = resources.latest && resources.latest.memory.limitBytes > 0 ? `, memory ${Math.round((resources.latest.memory.usedBytes / resources.latest.memory.limitBytes) * 100)}%` : "";
      const wasCritical = open.admission_paused?.severity === "critical";
      add({
        id: "admission_paused",
        detector: "admission_paused",
        severity: pausedMs >= 2 * window * PAUSED_SHARE || (wasCritical && pausedMs >= 1.5 * window * PAUSED_SHARE) ? "critical" : "warn",
        reason: `admission was paused ${Math.round((recent / window) * 100)}% of the last ${minutes(window)} (no new agents${memory})`,
        ...(pausedSince ? { since: pausedSince } : {}),
      });
    }
  }

  if (config.reapsPerHour > 0 && resources?.reaps) {
    const recent = resources.reaps.filter((reap) => now - Date.parse(reap.ts) <= HOUR_MS && Date.parse(reap.ts) <= now);
    const level = grade(open, "reap_rate", recent.length, config.reapsPerHour);
    if (level && recent.length > 0) {
      const names = topCounts(recent.map((reap) => reap.name), 3);
      add({ id: "reap_rate", detector: "reap_rate", severity: level, reason: `${recent.length} runaway commands stopped in the last hour (${names})`, since: recent[0]!.ts });
    }
  }

  if (config.repeatReaps > 0 && resources?.commands) {
    for (const [key, entry] of Object.entries(resources.commands)) {
      if (entry.count < config.repeatReaps || now - Date.parse(entry.lastAt) > REPEAT_WINDOW_MS || Date.parse(entry.lastAt) > now) continue;
      const task = entry.taskId ? state.tasks[entry.taskId] : undefined;
      if (task && (task.status === "done" || task.status === "failed" || task.status === "cancelled")) continue;
      const refused = entry.refused ? `; refused ${entry.refused}x since` : "";
      add({
        id: `repeat_reaps:${key}`,
        detector: "repeat_reaps",
        severity: entry.count >= config.repeatReaps * 2 ? "critical" : "warn",
        reason: `${entry.name}${entry.taskId ? ` in ${entry.taskId}` : ""} was stopped ${entry.count} times (last: ${entry.lastReason}, peak ${gb(entry.peakBytes)})${refused}`,
        subject: key,
        since: entry.lastAt,
      });
    }
  }

  if (config.plannerFailures > 0) {
    const planners = state.agentOrder.map((id) => state.agents[id]!).filter((agent) => agent?.role === "planner" && agent.status !== "running");
    let streak = 0;
    for (let index = planners.length - 1; index >= 0 && planners[index]!.status === "failed"; index--) streak++;
    if (streak >= config.plannerFailures) {
      const last = planners.at(-1)!;
      const first = planners[planners.length - streak]!;
      add({ id: "planner_failing", detector: "planner_failing", severity: streak >= config.plannerFailures * 2 ? "critical" : "warn", reason: `${streak} planning passes in a row failed${last.summary ? ` (last: ${last.summary.slice(0, 160)})` : ""}`, since: first.finishedAt ?? first.spawnedAt });
    }
  }

  if (config.starvedMinutes > 0) {
    const limit = config.starvedMinutes * 60_000;
    const held = open.heavy_starved !== undefined;
    const check = gates.running && gates.lastCheck && !gates.lastCheck.finishedAt ? gates.lastCheck : undefined;
    const typical = median(gates.checks.filter((item) => item.durationMs !== undefined && item.passed !== undefined).map((item) => item.durationMs!));
    const overlongLimit = Math.max(limit, typical !== undefined ? typical * 2 : limit * 2);
    const heavyWaiting = resources?.latest?.heavy?.waiting ?? 0;
    const backlogOver = config.heavyBacklog > 0 && heavyWaiting >= (held ? Math.max(1, config.heavyBacklog * RELEASE) : config.heavyBacklog);
    const starvation: { waited: number; limit: number; since: string; reason: (waited: string) => string }[] = [];
    if (gates.starved) starvation.push({ waited: now - Date.parse(gates.starved.since), limit, since: gates.starved.since, reason: (waited) => `the ${gates.starved!.name} has waited ${waited} for memory to start` });
    if (check) {
      const what = `the ${gates.mode === "mergeInQueue" ? "promotion" : "integration check"} on ${check.sha.slice(0, 10)}`;
      starvation.push({ waited: now - Date.parse(check.startedAt), limit: overlongLimit, since: check.startedAt, reason: (waited) => `${what} has run ${waited}${typical !== undefined ? ` (usually ${minutes(typical)})` : ""}: waiting for heavy slots or stuck` });
    }
    if (resources?.gatesWaitingSince) starvation.push({ waited: now - Date.parse(resources.gatesWaitingSince), limit, since: resources.gatesWaitingSince, reason: (waited) => `merge checks have waited ${waited} for a heavy slot (${resources.latest?.gates?.waiting ?? 0} waiting)` });
    if (backlogOver && resources?.heavyWaitingSince) starvation.push({ waited: now - Date.parse(resources.heavyWaitingSince), limit, since: resources.heavyWaitingSince, reason: (waited) => `${heavyWaiting} heavy commands are waiting for slots, some for ${waited}` });
    const worst = starvation.filter((item) => item.waited >= item.limit).sort((a, b) => b.waited / b.limit - a.waited / a.limit)[0];
    if (worst) {
      const critical = worst.waited >= worst.limit * 2 || (open.heavy_starved?.severity === "critical" && worst.waited >= worst.limit * 1.5);
      add({ id: "heavy_starved", detector: "heavy_starved", severity: critical ? "critical" : "warn", reason: worst.reason(minutes(worst.waited)), since: worst.since });
    }
  }

  if (config.requestOpenHours > 0) {
    // Only a warning: no planning pass can provide what the human has to, so it never escalates.
    for (const request of state.resourceRequests ?? []) {
      const waited = now - Date.parse(request.ts);
      if (request.status !== "open" || request.urgency !== "blocking" || !(waited >= config.requestOpenHours * HOUR_MS)) continue;
      add({
        id: `request_open:${request.id}`,
        detector: "request_open",
        severity: "warn",
        reason: `blocking resource request ${request.id} ("${request.title}", ${request.type}) has waited ${minutes(waited)} for the human${request.unblocks.length > 0 ? `; it unblocks ${request.unblocks.join(", ")}` : ""}`,
        subject: request.id,
        since: request.ts,
      });
    }
  }

  const idle = config.underutilizedMinutes > 0 ? underutilized(state, config, now, limits, open, findings) : undefined;
  if (idle) add(idle);
  return findings;
}

/** The limits a replayed log knows: the worker limit the user chose (through the planner) and the planner's caps. */
export function stateLimits(state: RunState): HealthLimits {
  const concurrency = state.runChoices.concurrency;
  const userChose = state.choices.some((choice) => choice.topic === "concurrency" && choice.source === "user");
  const maxCostUsd = state.runChoices.maxCostUsd ?? state.budget.maxCostUsd;
  const maxWallMinutes = state.runChoices.maxWallMinutes ?? state.budget.maxWallMinutes;
  return {
    ...(userChose && typeof concurrency === "number" ? { workerLimit: concurrency } : {}),
    ...(maxCostUsd !== undefined ? { maxCostUsd } : {}),
    ...(maxWallMinutes !== undefined ? { maxWallMinutes } : {}),
  };
}

/** A stretch at or above the threshold this long counts as busy; shorter blips do not reset the clock. */
const BUSY_MS = 10 * 60_000;
/** Within this share of the spend cap the run is winding down, not underutilized. */
const BUDGET_TAIL = 0.05;
const IN_PROGRESS = new Set(["queued", "running", "gating", "merging"]);
export const usd = (value: number): string => `$${Math.round(value).toLocaleString("en-US")}`;

/** When each worker (planned or managed) started and ended; running ones end at `now`. */
function workerSpans(state: RunState, now: number): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role !== "worker") continue;
    const start = Date.parse(agent.spawnedAt);
    const end = agent.finishedAt ? Date.parse(agent.finishedAt) : now;
    if (Number.isFinite(start) && start <= now && end > start) spans.push({ start, end: Math.min(end, now) });
  }
  return spans;
}

/** The most workers that ran at once within [from, now]. */
function peakWorkers(spans: { start: number; end: number }[], from: number): number {
  const changes: [number, number][] = [];
  for (const span of spans) {
    if (span.end <= from) continue;
    changes.push([Math.max(span.start, from), 1], [span.end, -1]);
  }
  changes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let count = 0;
  let peak = 0;
  for (const [, delta] of changes) peak = Math.max(peak, (count += delta));
  return peak;
}

/** The end of the last stretch of at least BUSY_MS with `threshold` or more workers, not before `floor`. */
function lastBusyEnd(spans: { start: number; end: number }[], threshold: number, floor: number, now: number): number {
  const changes: [number, number][] = [];
  let count = 0;
  for (const span of spans) {
    if (span.end <= floor) continue;
    if (span.start <= floor) count++;
    else changes.push([span.start, 1]);
    if (span.end < now) changes.push([span.end, -1]);
  }
  changes.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let busySince = count >= threshold ? floor : undefined;
  let last = floor;
  for (const [ts, delta] of changes) {
    count += delta;
    if (count >= threshold && busySince === undefined) busySince = ts;
    else if (count < threshold && busySince !== undefined) {
      if (ts - busySince >= BUSY_MS) last = ts;
      busySince = undefined;
    }
  }
  return last;
}

/** Dollars spent over the last hour, each agent's cost spread evenly over its life. */
export function burnPerHour(state: RunState, now: number): number {
  const from = now - HOUR_MS;
  let spent = 0;
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || !(agent.costUsd > 0)) continue;
    const start = Date.parse(agent.spawnedAt);
    const end = agent.finishedAt ? Date.parse(agent.finishedAt) : now;
    const overlap = Math.min(end, now) - Math.max(start, from);
    if (overlap > 0 && end > start) spent += (agent.costUsd * overlap) / (end - start);
  }
  return spent;
}

/** Pending planned tasks, the in-progress tasks they wait on (through pending dependencies), and how many wait behind failed or blocked ones. */
export function dependencyFunnel(state: RunState): { pending: number; waitingOn: string[]; stuck: number } {
  const pending = state.taskOrder.map((id) => state.tasks[id]!).filter((task) => task?.status === "pending" && !task.spec.parent);
  const waitingOn = new Set<string>();
  let stuck = 0;
  for (const task of pending) {
    const seen = new Set<string>();
    const queue = [...task.spec.dependsOn];
    let blocked = false;
    while (queue.length > 0) {
      const id = queue.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const dep = state.tasks[id];
      if (!dep || dep.status === "done") continue;
      if (IN_PROGRESS.has(dep.status)) waitingOn.add(id);
      else if (dep.status === "pending") queue.push(...dep.spec.dependsOn);
      else blocked = true;
    }
    if (blocked) stuck++;
  }
  return { pending: pending.length, waitingOn: [...waitingOn], stuck };
}

/**
 * `underutilized`: few workers ran for `underutilizedMinutes` while memory was free, admission was not
 * paused, nothing was starved, budget was left and work remained (pending tasks, or the goal is not
 * done). Not while the run winds down: goal complete, the last plan finishes the goal with nothing
 * pending, a completion check, or the last BUDGET_TAIL of the spend cap.
 */
/** Worker capacity as `underutilized` measures it, the threshold below it, and the level an open finding clears at. */
export interface WorkerCapacity {
  spans: { start: number; end: number }[];
  peak: number;
  limit?: number;
  capacity: number;
  threshold: number;
  /** Running workers an open finding needs to clear. */
  clears: number;
  running: number;
}

export function workerCapacity(state: RunState, config: HealthConfig, now: number, limits: HealthLimits): WorkerCapacity | undefined {
  const spans = workerSpans(state, now);
  // Capacity: the worker limit, or the most workers the run kept going in the last day when that is lower.
  // A run with no worker in the last day (starting up, or planning only) has nothing to compare with.
  const peak = peakWorkers(spans, now - DAY_MS);
  if (peak === 0) return undefined;
  const limit = limits.workerLimit !== undefined && Number.isFinite(limits.workerLimit) && limits.workerLimit > 0 ? limits.workerLimit : undefined;
  const capacity = Math.min(limit ?? Number.POSITIVE_INFINITY, peak);
  const threshold = Math.min(Math.max(config.underutilizedAgents, Math.ceil(capacity * config.underutilizedShare)), Math.ceil(capacity / 2));
  const running = spans.filter((span) => span.end >= now).length;
  return { spans, peak, ...(limit !== undefined ? { limit } : {}), capacity, threshold, clears: Math.max(threshold + 1, Math.ceil(threshold * 1.5)), running };
}

function underutilized(state: RunState, config: HealthConfig, now: number, limits: HealthLimits, open: Record<string, HealthFinding>, findings: readonly Finding[]): Finding | undefined {
  if (state.status !== "running" || state.goalComplete || state.waitingForUser || state.settings.solo) return undefined;
  const measured = workerCapacity(state, config, now, limits);
  if (!measured) return undefined;
  const { spans, peak, limit, threshold, running } = measured;
  const held = open.underutilized;
  if (running >= (held ? measured.clears : threshold)) return undefined;

  const resources = state.resources;
  const latest = resources?.latest;
  if (latest && latest.level !== "ok") return undefined;
  if (latest?.disk?.some((disk) => disk.freeBytes < disk.floorBytes)) return undefined;
  if (resources?.admissions.at(-1)?.paused) return undefined;
  const gates = state.integrationGates;
  if (gates.starved || findings.some((finding) => finding.detector === "heavy_starved" || finding.detector === "admission_paused")) return undefined;
  if (gates.running && gates.lastCheck?.reason === "completion" && !gates.lastCheck.finishedAt) return undefined;

  const spent = state.totals.costUsd;
  const left = limits.maxCostUsd !== undefined ? limits.maxCostUsd - spent : undefined;
  if (left !== undefined && left <= limits.maxCostUsd! * BUDGET_TAIL) return undefined;
  const wallLeftMs = limits.maxWallMinutes !== undefined ? limits.maxWallMinutes * 60_000 - wallTimeMs(state, new Date(now).toISOString()) : undefined;
  if (wallLeftMs !== undefined && wallLeftMs <= 0) return undefined;

  const funnel = dependencyFunnel(state);
  const queued = state.taskOrder.filter((id) => state.tasks[id]?.status === "queued" && !state.tasks[id]!.spec.parent).length;
  if (state.finishWhenDone && funnel.pending === 0 && queued === 0) return undefined;

  let floor = Date.parse(state.startedAt);
  const resumed = state.resumes.at(-1);
  if (resumed) floor = Math.max(floor, Date.parse(resumed.ts));
  const admission = resources?.admissions.at(-1);
  if (admission && !admission.paused) floor = Math.max(floor, Date.parse(admission.ts));
  const since = held?.since && Date.parse(held.since) <= now ? Date.parse(held.since) : lastBusyEnd(spans, threshold, floor, now);
  const low = now - since;
  if (!Number.isFinite(low)) return undefined;
  const level = grade(open, "underutilized", low, config.underutilizedMinutes * 60_000);
  if (!level) return undefined;

  const of = limit !== undefined && limit <= peak ? `worker limit ${limit}` : `up to ${peak} in the last day${limit !== undefined ? `, worker limit ${limit}` : ""}`;
  const parts = [`only ${running} worker(s) running for ${minutes(low)} (fewer than ${threshold}; ${of})`];
  const admissionLimit = resources?.concurrency?.limit;
  if (admissionLimit !== undefined) parts.push(`admission limit ${admissionLimit}`);
  if (latest && latest.memory.limitBytes > 0) {
    const cpu = latest.cpu ? `, load ${latest.cpu.load1.toFixed(1)} on ${latest.cpu.quotaCores ?? latest.cpu.cores} cores` : "";
    parts.push(`${gb(Math.max(0, latest.memory.limitBytes - latest.memory.usedBytes))} memory free${cpu}`);
  }
  const work: string[] = [];
  if (funnel.pending > 0) {
    const names = funnel.waitingOn.slice(0, 3).join(", ");
    work.push(funnel.waitingOn.length > 0 ? `${funnel.pending} pending task(s) wait on ${funnel.waitingOn.length} running task(s) (${names}${funnel.waitingOn.length > 3 ? ", ..." : ""})` : `${funnel.pending} pending task(s)`);
    if (funnel.stuck > 0) work.push(`${funnel.stuck} of them behind failed or blocked tasks`);
  }
  if (queued > 0) work.push(`${queued} ready task(s) queued`);
  if (work.length === 0) work.push("no task pending and the goal is not complete");
  parts.push(work.join("; "));
  const burn = burnPerHour(state, now);
  const money = [burn >= 1 ? `burn about ${usd(burn)}/h over the last hour` : "almost no spend in the last hour"];
  if (left !== undefined) {
    money.unshift(`${usd(left)} of ${usd(limits.maxCostUsd!)} budget left`);
    if (wallLeftMs !== undefined) money.push(`the cap allows about ${usd(left / (wallLeftMs / HOUR_MS))}/h over the ${minutes(wallLeftMs)} left`);
    else if (burn >= 1) money.push(left / burn > 72 ? "at this pace the budget lasts more than 3 days" : `at this pace the budget lasts ${minutes((left / burn) * HOUR_MS)}`);
  }
  parts.push(money.join(", "));
  return { id: "underutilized", detector: "underutilized", severity: level, reason: parts.join("; "), since: new Date(since).toISOString() };
}

/** How long admission was paused within [from, to], and since when it has been paused without a break (if it is now). */
function pausedIn(admissions: NonNullable<RunState["resources"]>["admissions"], from: number, to: number): { pausedMs: number; pausedSince?: string } {
  let pausedMs = 0;
  let paused = false;
  let at = from;
  let pausedSince: string | undefined;
  for (const admission of admissions) {
    const ts = Date.parse(admission.ts);
    if (ts > to) break;
    if (ts > from && paused) pausedMs += ts - Math.max(at, from);
    if (admission.paused && !paused) pausedSince = admission.ts;
    if (!admission.paused) pausedSince = undefined;
    paused = admission.paused;
    at = Math.max(ts, from);
  }
  if (paused) pausedMs += to - Math.max(at, from);
  return { pausedMs, ...(paused && pausedSince ? { pausedSince } : {}) };
}

function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function topCounts(names: string[], limit: number): string {
  const counts = new Map<string, number>();
  for (const name of names) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([name, count]) => `${name} ${count}`)
    .join(", ");
}

/** `run_health` events that bring the state's open findings to `findings`: opened, severity changed, cleared. */
export type HealthChange = Omit<Finding, "severity"> & { severity: HealthSeverity };

export function healthChanges(open: Record<string, HealthFinding>, findings: readonly Finding[]): HealthChange[] {
  const changes: HealthChange[] = [];
  for (const finding of findings) if (open[finding.id]?.severity !== finding.severity) changes.push(finding);
  for (const [id, finding] of Object.entries(open)) {
    if (!findings.some((item) => item.id === id)) changes.push({ id, detector: finding.detector, severity: "ok", reason: `cleared: ${finding.reason}`, ...(finding.subject ? { subject: finding.subject } : {}) });
  }
  return changes;
}

export const ADVICE: Record<HealthDetector, string> = {
  main_stuck: "Get a promotion green: prioritize tasks that fix the failing tests, and avoid adding work that only piles more untested merges on the queue.",
  red_streak: "Every failing test of the last promotion report needs a task that names it (its \"fixes\" list); fix those before new features.",
  admission_paused: "Memory keeps admission paused, so no new agent can start. Prefer fewer, lighter tasks, avoid tasks that run several heavy commands at once, and consider a lower run.concurrency.",
  reap_rate: "Commands keep running out of memory or time and are stopped. Change how the heaviest ones run (smaller inputs, fewer at once) instead of retrying them as they are.",
  repeat_reaps: "Running the same command again unchanged will be refused. Change the task's approach (smaller input, lower parallelism, a different tool) or cancel it.",
  planner_failing: "Planning passes keep failing or timing out: keep this pass short and decisive, and avoid long investigations inside it.",
  heavy_starved: "Checks are starved of heavy slots: avoid tasks that run several heavy commands at once until the queue drains.",
  request_open:
    "A blocking resource request is still waiting for the human, who has been notified. Keep everything that does not need it moving, make the workaround as complete as it can be, and do not file it again.",
  underutilized:
    "Few workers run while memory, CPU and budget are free and the goal is not done. Add independent tasks that can start now and run in parallel (split large tasks, start work that does not need the running ones), and do not put all new work behind one running task. Do not ration the budget below the pace the cap and the time left allow; save only what the final checks need.",
};

/** Open findings and the fix-first hold, for every planning pass. */
export function healthNote(state: RunState): string {
  const lines: string[] = [];
  const hold = state.integrationGates.hold;
  if (hold) lines.push(`- The merge queue holds for fixes since ${hold.since.slice(11, 16)} UTC (${hold.reason}): only tasks that name a failing test (in "fixes") merge${hold.held.length > 0 ? `; ${hold.held.length} finished task(s) wait: ${hold.held.slice(0, 10).join(", ")}` : ""}.`);
  const limit = state.resources?.concurrency?.limit;
  if (limit !== undefined) lines.push(`- Admission lowered the worker limit to ${limit}: ${state.resources!.concurrency!.reason}.`);
  for (const finding of Object.values(state.health?.open ?? {})) lines.push(`- ${finding.severity === "critical" ? "CRITICAL" : "warning"}: ${finding.reason}. ${ADVICE[finding.detector]}`);
  return lines.join("\n");
}

/** A finding that stops holding is cleared only after this long without it (and a critical one stays critical until then). */
const CLEAR_AFTER_MS = 10 * 60_000;
/** Detectors whose open finding is logged again with its current reason, at most every `feedbackMinutes`. */
const REFRESHED = new Set<HealthDetector>(["underutilized"]);

export interface RunHealthHooks {
  /** Wakes the planner with this text. */
  trigger(text: string): void;
  now?(): number;
  /** The worker limit and caps in force; without it they come from the state (`stateLimits`). */
  limits?(): HealthLimits;
}

export class RunHealth {
  private readonly woke = new Map<string, number>();
  private readonly absent = new Map<string, number>();
  private lastWake = -Infinity;

  constructor(
    private readonly state: RunState,
    private readonly log: { append(event: RunEventInput): unknown },
    private readonly config: HealthConfig,
    private readonly hooks: RunHealthHooks,
  ) {}

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  /**
   * Evaluates and logs what changed. Every planning pass sees the open findings (`healthNote`);
   * a critical one also wakes the planner, at most every `feedbackMinutes` per finding.
   */
  check(): Finding[] {
    const now = this.now();
    const findings = evaluateHealth(this.state, this.config, now, this.hooks.limits?.() ?? stateLimits(this.state));
    const open = this.state.health?.open ?? {};
    const present = new Set(findings.map((finding) => finding.id));
    for (const id of Object.keys(open)) {
      if (present.has(id)) this.absent.delete(id);
      else if (!this.absent.has(id)) this.absent.set(id, now);
    }
    for (const change of healthChanges(open, findings)) {
      const previous = open[change.id]?.severity;
      if (change.severity === "ok" && now - (this.absent.get(change.id) ?? now) < CLEAR_AFTER_MS) continue;
      if (change.severity === "warn" && previous === "critical") continue;
      this.log.append({ type: "run_health", id: change.id, detector: change.detector, severity: change.severity, reason: change.reason, ...(change.since ? { since: change.since } : {}), ...(change.subject ? { subject: change.subject } : {}) });
      if (change.severity === "ok") {
        this.absent.delete(change.id);
        this.woke.delete(change.id);
        logger.info("Run health finding cleared", { id: change.id });
        continue;
      }
      logger.warn("Run health finding", { id: change.id, severity: change.severity, reason: change.reason });
      if (this.notifies(change.severity)) this.notify(change as Finding);
    }
    for (const finding of findings) {
      const logged = this.state.health?.open[finding.id];
      if (!REFRESHED.has(finding.detector) || !logged || logged.severity !== finding.severity || logged.reason === finding.reason) continue;
      if (now - Date.parse(logged.ts) < this.config.feedbackMinutes * 60_000) continue;
      this.log.append({ type: "run_health", id: finding.id, detector: finding.detector, severity: finding.severity, reason: finding.reason, ...(finding.since ? { since: finding.since } : {}), ...(finding.subject ? { subject: finding.subject } : {}) });
    }
    // A new critical finding wakes the planner at once; ones it heard about, once per feedbackMinutes together.
    const critical = findings.filter((finding) => (this.state.health?.open[finding.id]?.severity ?? finding.severity) === "critical");
    const fresh = critical.some((finding) => !this.woke.has(finding.id));
    const due = fresh || now - this.lastWake >= this.config.feedbackMinutes * 60_000 ? critical : [];
    if (due.length > 0) {
      this.lastWake = now;
      for (const finding of due) this.woke.set(finding.id, now);
      const lines = due.map((finding) => `- ${finding.reason}${finding.since ? ` (since ${finding.since.slice(11, 16)} UTC)` : ""}. ${ADVICE[finding.detector]}`);
      this.hooks.trigger(`Run health is critical:\n${lines.join("\n")}`);
    }
    return findings;
  }

  private notifies(level: Finding["severity"]): boolean {
    const notify = this.config.notify;
    return notify !== undefined && (notify.minSeverity === "warn" || level === "critical");
  }

  private notify(finding: Finding): void {
    notifyHealth(this.config, this.state, finding, this.now());
  }
}

/**
 * Runs `health.notify` for `finding`: the command with the JSON on stdin (and OCTOSWARM_HEALTH_*
 * variables), and/or a POST to the webhook. `needsHuman` marks a finding whose escalations ran out.
 */
export function notifyHealth(config: HealthConfig, state: RunState, finding: Finding & { needsHuman?: boolean; passes?: number }, now: number): void {
  const notify = config.notify;
  if (!notify) return;
  const body = JSON.stringify({ runId: state.runId, title: state.title ?? state.goal.slice(0, 120), ...finding, ts: new Date(now).toISOString() });
  runNotifyHook(
    notify,
    body,
    {
      OCTOSWARM_HEALTH_ID: finding.id,
      OCTOSWARM_HEALTH_SEVERITY: finding.severity,
      OCTOSWARM_HEALTH_REASON: finding.reason,
      OCTOSWARM_RUN_ID: state.runId,
      ...(finding.needsHuman ? { OCTOSWARM_HEALTH_NEEDS_HUMAN: "1" } : {}),
    },
    "Health notify",
  );
}
