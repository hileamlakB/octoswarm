import { openHealthFindings, type HealthEscalation, type HealthFinding, type IntegrationCheck, type MergeRecord, type RunState, type TaskNode } from "../../../src/state/run-state.js";
import { formatBytes, plural } from "./format.js";

/** Below this many failed checks in a row (and with no slot starvation) the queue is not called the blocker. */
const BLOCKED_AFTER_FAILURES = 2;
/** Runaway stops counted for the running stage. */
const REAP_WINDOW_MS = 60 * 60_000;
/** Items a stage lists. */
const STAGE_ITEMS = 200;

export interface QueueTask {
  taskId: string;
  title: string;
  /** "checking", "conflict retry 2", "merge next". */
  state: string;
  /** What it waits for, when it does. */
  detail?: string;
}

export interface QueuePromotion extends IntegrationCheck {
  /** Its place among checks, 1-based. */
  number: number;
  /** Merges new since the check before it. */
  newMerges: number;
  /** Still running. */
  running: boolean;
  /** One line from the failure: the gate's last failing line, or "timed out". */
  summary?: string;
}

export type QueueTrigger =
  | { kind: "running" }
  | { kind: "merges"; count: number; every: number; inferred: boolean; onIdle: boolean }
  | { kind: "minutes"; count: number; everyMinutes: number; onIdle: boolean }
  | { kind: "idle"; count: number }
  | { kind: "none" };

export type StageId = "pending" | "queued" | "running" | "checks" | "merge" | "integration" | "promotion" | "main";

export interface StageItem {
  key: string;
  label: string;
  taskId?: string;
  detail?: string;
  /** Waiting or running since. */
  since?: string;
}

export interface QueueStage {
  id: StageId;
  label: string;
  count: number;
  /** How long its oldest item has waited. */
  oldestMs?: number;
  /** Why work is held here, when it is: "admission paused: memory 81%". */
  reason?: string;
  /** A quiet second line: "8/6 merges to the next promotion". */
  note?: string;
  items: StageItem[];
}

export interface QueueView {
  mode: "mergeInQueue" | "gated";
  /** "promotion" in "mergeInQueue" mode, "check" when gated. */
  noun: "promotion" | "check";
  /** The last green commit, else the run's base. */
  green: { sha: string; at?: string; isBase: boolean; merges: number };
  /** The integration branch head: the latest merge into it. */
  head?: { sha: string; at: string; merges: number };
  untested: number;
  /** Of the untested merges: in a failed check, in the running one, in none yet. */
  untestedSplit: { failed: number; testing: number; fresh: number };
  waiting: QueueTask[];
  merging: MergeRecord[];
  trigger: QueueTrigger;
  running?: QueuePromotion & { elapsedMs: number; estimateMs?: number; starved?: { name: string; sinceMs: number } };
  history: QueuePromotion[];
  failedInRow: number;
  /** Set when the queue holds the run back: "main hasn't moved for 9h · 12 promotions failed · 230 merges untested". */
  blocker?: string;
  /** Open run-health findings, worst first (`run_health`), with their escalation when one ran (`health_escalated`). */
  health: (HealthFinding & { escalation?: HealthEscalation })[];
  /** Fix-first: merges that fix nothing wait for a green promotion. */
  hold?: { since: string; reason: string; held: string[] };
  /** Work from plan to main, stage by stage. */
  stages: QueueStage[];
  /** Anything to show: merges or checks happened. */
  active: boolean;
}

/** "fix the failing test" from a gate's output: its last line naming a failure, without the noise. */
export function failureSummary(detail: string | undefined): string | undefined {
  if (!detail) return undefined;
  // eslint-disable-next-line no-control-regex
  const lines = detail.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return undefined;
  const failing = [...lines].reverse().find((line) => /\b(fail(ed|ing|s)?|error|timed out|regressions?)\b/i.test(line) && !/^logs?:/i.test(line));
  const line = failing ?? lines.at(-1)!;
  return line.length > 220 ? `${line.slice(0, 219)}…` : line;
}

/** Typical check time: the 80th percentile of finished ones, preferring those that ran the same gates. */
function estimateMs(checks: readonly IntegrationCheck[], gates: readonly string[] | undefined): number | undefined {
  const finished = checks.filter((check) => check.durationMs !== undefined && check.durationMs > 0);
  const key = gates?.join("\n");
  const same = key ? finished.filter((check) => check.gates?.join("\n") === key) : [];
  const pool = (same.length > 0 ? same : finished).map((check) => check.durationMs!).sort((a, b) => a - b);
  if (pool.length === 0) return undefined;
  return pool[Math.max(0, Math.ceil(pool.length * 0.8) - 1)];
}

/** `everyMerges` from the schedule, else the smallest gap between merge-triggered checks seen (older logs). */
function mergeCadence(state: RunState): { every: number; inferred: boolean } | undefined {
  const every = state.integrationGates.schedule?.everyMerges;
  if (every !== undefined) return { every, inferred: false };
  if (state.integrationGates.schedule) return undefined;
  const checks = state.integrationGates.checks ?? [];
  let best: number | undefined;
  for (let index = 1; index < checks.length; index++) {
    if (checks[index]!.reason !== "merges") continue;
    const gap = checks[index]!.merges - checks[index - 1]!.merges;
    if (gap > 0 && (best === undefined || gap < best)) best = gap;
  }
  return best === undefined ? undefined : { every: best, inferred: true };
}

/** "45m", "9h", "3d". */
export function waitText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${Math.max(1, minutes)}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

function sinceOf(task: TaskNode): string {
  return task.statusAt ?? task.createdAt;
}

function openDeps(state: RunState, task: TaskNode): string[] {
  return task.spec.dependsOn.filter((dep) => state.tasks[dep] && state.tasks[dep]!.status !== "done");
}

/** What waits to enter the queue: finished work being checked, retrying a conflict, or about to merge. */
function waitingTasks(state: RunState, merging: ReadonlySet<string>): QueueTask[] {
  const tasks: QueueTask[] = [];
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (!task || merging.has(id) || task.spec.parent) continue;
    const retry = task.conflictRetry?.open ? task.conflictRetry : undefined;
    const label = retry ? `conflict retry ${retry.count}` : task.status === "gating" ? "checking" : task.status === "merging" ? "merge next" : undefined;
    if (label) tasks.push({ taskId: id, title: task.spec.title, state: label, ...(retry?.waitsFor ? { detail: `after ${retry.waitsFor}` } : {}) });
  }
  return tasks;
}

function stage(id: StageId, label: string, items: StageItem[], nowMs: number, extra: { reason?: string; note?: string; count?: number } = {}): QueueStage {
  const oldest = items.reduce<number | undefined>((min, item) => (item.since && (min === undefined || Date.parse(item.since) < min) ? Date.parse(item.since) : min), undefined);
  const sorted = [...items].sort((a, b) => (a.since ?? "\uffff").localeCompare(b.since ?? "\uffff"));
  return {
    id,
    label,
    count: extra.count ?? items.length,
    ...(oldest !== undefined ? { oldestMs: Math.max(0, nowMs - oldest) } : {}),
    ...(extra.reason ? { reason: extra.reason } : {}),
    ...(extra.note ? { note: extra.note } : {}),
    items: sorted.slice(0, STAGE_ITEMS),
  };
}

/** Why ready tasks are not starting: admission paused for memory or disk, the concurrency limit, a retry backoff. */
function admissionReason(state: RunState, runningWorkers: number): string | undefined {
  const resources = state.resources;
  const last = resources?.admissions.at(-1);
  const latest = resources?.latest;
  if (last?.paused && latest?.level !== "ok") {
    const memory = latest?.memory;
    const share = memory && memory.limitBytes > 0 ? Math.round((memory.usedBytes / memory.limitBytes) * 100) : undefined;
    return `admission paused${share !== undefined ? `: memory ${share}%` : last.reason ? `: ${last.reason.split(",")[0]}` : ""}`;
  }
  const limit = state.runChoices.concurrency;
  if (limit !== undefined && runningWorkers >= limit) return `at the concurrency limit (${limit})`;
  return undefined;
}

/** The pipeline from plan to main: what each stage holds, its oldest wait, and why it is stuck. */
function stagesOf(state: RunState, view: Omit<QueueView, "stages" | "active">, nowMs: number): QueueStage[] {
  const pending: StageItem[] = [];
  const queued: StageItem[] = [];
  const running: StageItem[] = [];
  const checks: StageItem[] = [];
  const merge: StageItem[] = [];
  const mergingTasks = new Set(view.merging.map((record) => record.taskId));
  let onFailed = 0;
  let backoff = 0;
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (!task) continue;
    const base = { key: id, taskId: id, label: id, since: sinceOf(task) };
    switch (task.status) {
      case "pending":
      case "queued": {
        const deps = openDeps(state, task);
        if (deps.length > 0 || task.status === "pending") {
          if (deps.some((dep) => state.tasks[dep]?.status === "failed")) onFailed++;
          pending.push({ ...base, detail: deps.length > 0 ? `waits on ${deps.join(", ")}` : "not ready" });
        } else {
          const later = task.notBefore && Date.parse(task.notBefore) > nowMs;
          if (later) backoff++;
          queued.push({ ...base, ...(later ? { detail: `retry after ${waitText(Date.parse(task.notBefore!) - nowMs)}` } : task.attempt > 0 ? { detail: `attempt ${task.attempt + 1}` } : {}) });
        }
        break;
      }
      case "running":
        if (task.conflictRetry?.open) merge.push({ ...base, detail: `conflict retry ${task.conflictRetry.count}${task.conflictRetry.waitsFor ? `, after ${task.conflictRetry.waitsFor}` : ""}` });
        else {
          const worker = [...task.agentIds].reverse().map((agentId) => state.agents[agentId]).find((agent) => agent?.role === "worker");
          running.push({ ...base, since: task.startedAt ?? base.since, ...(worker ? { detail: worker.model } : {}) });
        }
        break;
      case "gating": {
        const check = task.handoff?.check;
        if (view.hold?.held.includes(id)) merge.push({ ...base, detail: "held for a green promotion" });
        else checks.push({ ...base, ...(check ? { detail: `${check.passed ? "passed" : "failed"} ${check.name ?? check.gate}` } : {}) });
        break;
      }
      case "merging":
        merge.push({ ...base, detail: mergingTasks.has(id) ? "merging" : "waiting to merge" });
        break;
      default:
    }
  }
  for (const record of view.merging) if (!state.tasks[record.taskId] || state.tasks[record.taskId]!.status !== "merging") merge.push({ key: `merge:${record.seq}`, taskId: record.taskId, label: record.taskId, detail: "merging", since: record.ts });

  const runningWorkers = running.length;
  const latest = state.resources?.latest;
  const heavyWaiting = latest?.heavy?.waiting ?? 0;
  const reaps = (state.resources?.reaps ?? []).filter((reap) => nowMs - Date.parse(reap.ts) <= REAP_WINDOW_MS);
  const runningReason = heavyWaiting > 0 && (latest?.heavy?.running ?? 0) > 0 ? `heavy slots full: ${plural(heavyWaiting, "command")} waiting` : undefined;
  const runningNote = reaps.length > 0 ? `${plural(reaps.length, "runaway")} stopped in the last hour${reaps.at(-1) ? ` (latest ${reaps.at(-1)!.name}, ${formatBytes(reaps.at(-1)!.bytes)})` : ""}` : undefined;
  const conflicts = merge.filter((item) => item.detail?.startsWith("conflict")).length;

  const greenMerges = view.green.merges;
  const untestedItems: StageItem[] = state.merges
    .filter((record) => !record.into && record.status === "merged" && (record.ordinal ?? 0) > greenMerges)
    .map((record) => ({ key: `m:${record.seq}`, taskId: record.taskId, label: record.taskId, detail: record.sha ? `#${record.ordinal} ${record.sha.slice(0, 7)}` : `#${record.ordinal}`, since: record.ts }))
    .reverse();
  const trigger = view.trigger;
  const integrationNote =
    trigger.kind === "merges" ? `${trigger.count}/${trigger.inferred ? "~" : ""}${trigger.every} new since last ${view.noun}` : trigger.kind === "running" ? `${view.running ? view.running.newMerges : 0} new in the running ${view.noun}` : undefined;
  const split = view.untestedSplit;
  const integrationReason = split.failed > 0 ? `${split.failed.toLocaleString()} in failed ${view.noun}s` : undefined;

  const lastDone = [...view.history].reverse().find((check) => !check.running && check.passed !== undefined);
  const promotionItems: StageItem[] = [...view.history].reverse().map((check) => ({
    key: `c:${check.sha}:${check.merges}`,
    label: `#${check.number} ${check.sha.slice(0, 7)}`,
    detail: `${check.running ? "running" : check.passed === true ? (check.promoted ? "promoted" : "passed") : check.passed === false ? `failed${check.failing ? `, ${plural(check.failing, "failing test")}` : ""}` : "interrupted"} · ${plural(check.merges, "merge")}${check.durationMs ? ` · ${waitText(check.durationMs)}` : ""}`,
    since: check.ts,
  }));
  let promotionReason: string | undefined;
  if (view.running?.starved) promotionReason = `waiting ${waitText(nowMs - view.running.starved.sinceMs)} for a heavy slot`;
  else if (lastDone?.passed === false) promotionReason = `${view.noun} red: ${lastDone.failing ? plural(lastDone.failing, "failing test") : (lastDone.summary ?? "failed")}`;
  const promotionNote = view.running ? `#${view.running.number} running ${waitText(view.running.elapsedMs)}${view.running.estimateMs ? ` of ~${waitText(view.running.estimateMs)}` : ""}` : `next ${triggerText(trigger)}`;

  const greenAge = view.green.at ? nowMs - Date.parse(view.green.at) : undefined;
  const mainReason = view.failedInRow >= BLOCKED_AFTER_FAILURES && greenAge !== undefined ? `${view.mode === "mergeInQueue" ? `${state.baseBranch ?? "base"} hasn\u2019t moved` : "no green check"} for ${waitText(greenAge)}` : undefined;
  const mainLabel = view.mode === "mergeInQueue" ? (state.baseBranch ?? "Base") : "Last green";

  return [
    stage("pending", "Pending", pending, nowMs, onFailed > 0 ? { reason: `${onFailed} wait on failed tasks` } : {}),
    stage("queued", "Queued", queued, nowMs, { reason: queued.length > 0 ? admissionReason(state, runningWorkers) : undefined, note: backoff > 0 ? `${backoff} in retry backoff` : undefined }),
    stage("running", "Running", running, nowMs, { reason: runningReason, note: runningNote }),
    stage("checks", "Handoff checks", checks, nowMs),
    stage("merge", "Merge queue", merge, nowMs, view.hold ? { reason: `fix-first hold: ${plural(view.hold.held.length, "merge")} wait for green` } : conflicts > 0 ? { reason: `${conflicts} in conflict retry` } : {}),
    stage("integration", "Integration", untestedItems, nowMs, { count: view.untested, reason: integrationReason, note: integrationNote }),
    stage("promotion", view.noun === "promotion" ? "Promotion" : "Checks", promotionItems, nowMs, { count: view.running ? 1 : 0, reason: promotionReason, note: promotionNote }),
    {
      id: "main",
      label: mainLabel,
      count: view.untested,
      ...(greenAge !== undefined ? { oldestMs: greenAge } : {}),
      ...(mainReason ? { reason: mainReason } : {}),
      ...(view.green.isBase ? { note: "run base, nothing promoted" } : {}),
      items: [],
    },
  ];
}

/** The merge queue (or, gated, the integration checks) as of `state`, for the queue strip and view. */
export function queueView(state: RunState, nowMs: number): QueueView {
  const gates = state.integrationGates;
  const mode = gates.mode;
  const noun = mode === "mergeInQueue" ? "promotion" : "check";
  const checks = gates.checks ?? [];
  const intoIntegration = state.merges.filter((record) => !record.into);
  const merging = intoIntegration.filter((record) => record.status === "merging");
  let head: QueueView["head"];
  for (let index = intoIntegration.length - 1; index >= 0 && !head; index--) {
    const record = intoIntegration[index]!;
    if (record.status === "merged" && record.sha) head = { sha: record.sha, at: record.ts, merges: record.ordinal ?? gates.merges };
  }
  const greenMerges = gates.lastGreenSha !== undefined ? gates.lastGreenMerges : 0;
  const green = { sha: gates.lastGreenSha ?? state.baseSha, ...(gates.lastGreenAt ? { at: gates.lastGreenAt } : state.startedAt ? { at: state.startedAt } : {}), isBase: gates.lastGreenSha === undefined, merges: greenMerges };
  const untested = Math.max(0, gates.merges - greenMerges);

  const history: QueuePromotion[] = checks.map((check, index) => ({
    ...check,
    number: index + 1,
    newMerges: Math.max(0, check.merges - (checks[index - 1]?.merges ?? 0)),
    running: gates.running && index === checks.length - 1 && check.passed === undefined,
    ...(check.passed === false ? { summary: failureSummary(check.detail) ?? check.gate } : {}),
  }));
  const current = history.at(-1)?.running ? history.at(-1) : undefined;

  const failedTop = Math.min(gates.merges, Math.max(greenMerges, ...history.filter((check) => check.passed === false && !check.running).map((check) => check.merges)));
  const failed = failedTop - greenMerges;
  const testing = current ? Math.max(0, Math.min(current.merges, gates.merges) - failedTop) : 0;
  const untestedSplit = { failed, testing, fresh: Math.max(0, untested - failed - testing) };

  const checked = gates.lastCheck?.merges ?? 0;
  const pending = Math.max(0, gates.merges - checked);
  const cadence = mergeCadence(state);
  const onIdle = gates.schedule?.onIdle ?? (mode === "mergeInQueue" && checks.some((check) => check.reason === "idle"));
  let trigger: QueueTrigger;
  if (current) trigger = { kind: "running" };
  else if (cadence) trigger = { kind: "merges", count: pending, every: cadence.every, inferred: cadence.inferred, onIdle };
  else if (gates.schedule?.everyMinutes !== undefined) trigger = { kind: "minutes", count: pending, everyMinutes: gates.schedule.everyMinutes, onIdle };
  else if (onIdle) trigger = { kind: "idle", count: pending };
  else trigger = { kind: "none" };

  const estimate = current ? estimateMs(checks.slice(0, -1), current.gates) : undefined;
  const starved = gates.starved ? { name: gates.starved.name, sinceMs: Date.parse(gates.starved.since) } : undefined;
  const running = current ? { ...current, elapsedMs: Math.max(0, nowMs - Date.parse(current.ts)), ...(estimate !== undefined ? { estimateMs: estimate } : {}), ...(starved ? { starved } : {}) } : undefined;

  const failedInRow = gates.failedInRow;
  let blocker: string | undefined;
  if (failedInRow >= BLOCKED_AFTER_FAILURES || starved) {
    const parts: string[] = [];
    if (green.at) {
      const since = waitText(nowMs - Date.parse(green.at));
      parts.push(mode === "mergeInQueue" ? `${state.baseBranch ?? "Base"} hasn\u2019t moved for ${since}` : `No green check for ${since}`);
    }
    if (failedInRow > 0) parts.push(`${plural(failedInRow, noun)} failed`);
    if (starved) parts.push(`${noun} waiting ${waitText(nowMs - starved.sinceMs)} for a heavy slot`);
    if (untested > 0) parts.push(`${plural(untested, "merge")} untested`);
    blocker = parts.join(" \u00b7 ");
  }

  const view = {
    mode,
    noun,
    green,
    ...(head ? { head } : {}),
    untested,
    untestedSplit,
    waiting: waitingTasks(state, new Set(merging.map((record) => record.taskId))),
    merging,
    trigger,
    ...(running ? { running } : {}),
    history,
    failedInRow,
    ...(blocker ? { blocker } : {}),
    health: state.status === "running" ? openHealthFindings(state).map((finding) => ({ ...finding, ...(state.health?.escalations?.[finding.id] ? { escalation: state.health.escalations[finding.id] } : {}) })) : [],
    ...(gates.hold ? { hold: gates.hold } : {}),
  } satisfies Omit<QueueView, "stages" | "active">;
  return { ...view, stages: stagesOf(state, view, nowMs), active: state.taskOrder.length > 0 || gates.merges > 0 || checks.length > 0 };
}

/** Merges into the integration branch that `check` tested beyond the last green commit, oldest first. */
export function mergesOf(state: RunState, check: Pick<IntegrationCheck, "merges" | "fromMerges">): MergeRecord[] {
  const from = check.fromMerges ?? 0;
  return state.merges.filter((record) => !record.into && record.status === "merged" && record.ordinal !== undefined && record.ordinal > from && record.ordinal <= check.merges);
}

/** "3/6 merges", "idle", "testing" for the strip. */
export function triggerText(trigger: QueueTrigger): string {
  switch (trigger.kind) {
    case "running":
      return "testing";
    case "merges":
      return `${Math.min(trigger.count, trigger.every)}/${trigger.inferred ? "~" : ""}${trigger.every} merges${trigger.onIdle && trigger.count > 0 ? " or idle" : ""}`;
    case "minutes":
      return `${trigger.count} merges, every ${trigger.everyMinutes}m${trigger.onIdle && trigger.count > 0 ? " or idle" : ""}`;
    case "idle":
      return trigger.count > 0 ? `${trigger.count} merges, when idle` : "idle";
    case "none":
      return "at completion";
  }
}
