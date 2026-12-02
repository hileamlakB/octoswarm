/**
 * Run-health escalation (`health.escalation`): findings that stay critical are not left as advice.
 * A critical finding open `afterMinutes` (from its `since`) gets a dedicated planning pass whose brief
 * leads with the finding's data and what resolving it means, and whose plan must answer it in `health`.
 * The orchestrator checks a `resolved` answer against the plan it came with (per detector); a missing or
 * unbacked answer is `health_escalation_unanswered`, escalated again after `repeatMinutes`, and after
 * `maxPasses` such passes the finding needs a human. `acknowledged` (with a reason) snoozes it.
 *
 * What is due follows from the folded state and the time only (`escalationsDue`), so a replayed log
 * escalates at the same times; `HealthEscalator` adds what a live run knows: which passes are running.
 */
import type { HealthConfig } from "../config/config.js";
import type { HealthDetector, HealthResponse, PlanRevisedEvent, RunEventInput } from "../events/types.js";
import { logger } from "../log.js";
import type { HealthEscalation, HealthFinding, RunState, TaskNode } from "../state/run-state.js";
import { ADVICE, burnPerHour, dependencyFunnel, gb, minutes, notifyHealth, stateLimits, usd, workerCapacity, type HealthLimits } from "./health.js";
import { currentFailures, live, namesTest } from "./red-queue.js";

const MIN = 60_000;
const IN_PROGRESS = new Set(["queued", "running", "gating", "merging"]);

/** A finding a pass is (about to be) escalated for, with what its brief says. */
export interface EscalationRequest {
  id: string;
  detector: HealthDetector;
  pass: number;
  finding: HealthFinding;
  facts: string[];
  resolution: string;
}

export interface EscalationsDue {
  escalate: { finding: HealthFinding; pass: number }[];
  needsHuman: { finding: HealthFinding; passes: number; reason: string }[];
}

/** Passes that count toward `maxPasses`: all but those answered `acknowledged`. */
const counted = (escalation: HealthEscalation): number => escalation.passes - escalation.acknowledged;

/**
 * Critical findings due an escalation pass at `now`, and those whose passes ran out. `running` holds
 * findings whose pass runs now; an `escalated` one not in it lost its pass to a restart and is due again
 * with the same pass number.
 */
export function escalationsDue(state: RunState, config: HealthConfig, now: number, running: ReadonlySet<string> = new Set()): EscalationsDue {
  const due: EscalationsDue = { escalate: [], needsHuman: [] };
  const { escalation: settings } = config;
  if (!config.enabled || !settings.enabled || state.status !== "running" || state.settings.solo) return due;
  for (const finding of Object.values(state.health?.open ?? {})) {
    if (finding.severity !== "critical" || running.has(finding.id)) continue;
    const since = Date.parse(finding.since ?? finding.ts);
    if (!Number.isFinite(since) || now - since < settings.afterMinutes * MIN) continue;
    const escalation = state.health?.escalations?.[finding.id];
    if (!escalation) {
      due.escalate.push({ finding, pass: 1 });
      continue;
    }
    if (escalation.status === "needs_human") continue;
    if (escalation.status === "escalated") {
      due.escalate.push({ finding, pass: escalation.passes });
      continue;
    }
    const spent = counted(escalation) >= settings.maxPasses;
    if (escalation.status === "unanswered" && spent) {
      due.needsHuman.push({ finding, passes: escalation.passes, reason: `${escalation.passes} escalation pass(es) left it unanswered (last: ${escalation.detail ?? "no answer"})` });
      continue;
    }
    const decided = Date.parse(escalation.decidedAt ?? escalation.escalatedAt);
    if (now - decided < settings.repeatMinutes * MIN) continue;
    if (spent) due.needsHuman.push({ finding, passes: escalation.passes, reason: `still critical ${minutes(now - since)} in, after ${escalation.passes} escalation pass(es) (last ${escalation.status}: ${escalation.detail ?? "-"})` });
    else due.escalate.push({ finding, pass: escalation.passes + 1 });
  }
  return due;
}

/** Tasks that can start now: queued, or pending with every dependency merged. Managed agents' tasks do not count. */
export function readyTasks(state: RunState): TaskNode[] {
  return state.taskOrder.flatMap((id) => {
    const task = state.tasks[id];
    if (!task || task.spec.parent) return [];
    if (task.status === "queued") return [task];
    if (task.status === "pending" && task.spec.dependsOn.every((dep) => state.tasks[dep]?.status === "done")) return [task];
    return [];
  });
}

function runningTasks(state: RunState): TaskNode[] {
  return state.taskOrder.flatMap((id) => (state.tasks[id]?.status === "running" && !state.tasks[id]!.spec.parent ? [state.tasks[id]!] : []));
}

const list = (ids: readonly string[], max = 8): string => `${ids.slice(0, max).join(", ")}${ids.length > max ? `, … (${ids.length - max} more)` : ""}`;

/** The ready-plus-running level a `resolved` underutilized answer must reach. */
function utilizationTarget(state: RunState, config: HealthConfig, now: number, limits: HealthLimits): { target: number; capacity?: number } {
  const measured = workerCapacity(state, config, now, limits);
  if (!measured) return { target: config.underutilizedAgents };
  return { target: Math.min(measured.capacity, measured.clears), capacity: measured.capacity };
}

/** Running tasks that pending ones wait on, with how many wait on each. */
function funnels(state: RunState): { task: string; status: string; waiting: string[] }[] {
  const byBlocker = new Map<string, string[]>();
  for (const id of state.taskOrder) {
    const task = state.tasks[id];
    if (!task || task.status !== "pending" || task.spec.parent) continue;
    const seen = new Set<string>();
    const queue = [...task.spec.dependsOn];
    while (queue.length > 0) {
      const dep = queue.pop()!;
      if (seen.has(dep)) continue;
      seen.add(dep);
      const node = state.tasks[dep];
      if (!node || node.status === "done") continue;
      if (IN_PROGRESS.has(node.status)) byBlocker.set(dep, [...(byBlocker.get(dep) ?? []), id]);
      else if (node.status === "pending") queue.push(...node.spec.dependsOn);
    }
  }
  return [...byBlocker].map(([task, waiting]) => ({ task, status: state.tasks[task]!.status, waiting })).sort((a, b) => b.waiting.length - a.waiting.length);
}

function failingTestFacts(state: RunState): { facts: string[]; unowned: string[]; tests: number } {
  const failures = currentFailures(state);
  if (!failures) return { facts: ["No failing test ids are known for the last red check (none extracted or classified)."], unowned: [], tests: 0 };
  const tasks = state.taskOrder.flatMap((id) => (state.tasks[id] && live(state.tasks[id]!, failures.at) ? [state.tasks[id]!] : []));
  const unowned: string[] = [];
  const facts = [`Failing tests of the red check on ${failures.sha.slice(0, 10)} (${failures.tests.length}):`];
  for (const test of failures.tests.slice(0, 30)) {
    const owners = tasks.filter((task) => namesTest(task.spec, test.id)).map((task) => `${task.spec.id} (${task.status})`);
    if (owners.length === 0 && test.verdict !== "pre-existing") unowned.push(test.id);
    facts.push(`  - ${test.id}: ${test.verdict}; ${owners.length > 0 ? `owned by ${list(owners, 3)}` : "NO OWNING TASK"}`);
  }
  if (failures.tests.length > 30) facts.push(`  - … ${failures.tests.length - 30} more`);
  return { facts, unowned, tests: failures.tests.length };
}

function budgetFacts(state: RunState, now: number, limits: HealthLimits): string {
  const spent = state.totals.costUsd;
  const burn = burnPerHour(state, now);
  const parts = [`spent ${usd(spent)}`, `burn about ${usd(burn)}/h over the last hour`];
  if (limits.maxCostUsd !== undefined) {
    const left = limits.maxCostUsd - spent;
    parts.splice(1, 0, `${usd(left)} of ${usd(limits.maxCostUsd)} left`);
    if (burn >= 1) parts.push(`at this pace the cap is reached in ${minutes((left / burn) * 3_600_000)}`);
  }
  return `Budget: ${parts.join(", ")}.`;
}

function resourceFacts(state: RunState): string[] {
  const resources = state.resources;
  const latest = resources?.latest;
  const facts: string[] = [];
  if (latest && latest.memory.limitBytes > 0) {
    const cpu = latest.cpu ? `; load ${latest.cpu.load1.toFixed(1)} on ${latest.cpu.quotaCores ?? latest.cpu.cores} cores` : "";
    facts.push(`Machine: memory ${gb(latest.memory.usedBytes)} used of ${gb(latest.memory.limitBytes)} (${gb(Math.max(0, latest.memory.limitBytes - latest.memory.usedBytes))} free, level ${latest.level})${cpu}.`);
  }
  const admission = resources?.admissions.at(-1);
  if (admission) facts.push(`Admission: ${admission.paused ? `paused since ${admission.ts.slice(11, 16)} UTC (${admission.reason})` : "open"}${resources?.concurrency?.limit !== undefined ? `; worker limit lowered to ${resources.concurrency.limit} (${resources.concurrency.reason})` : ""}.`);
  if (latest?.heavy) facts.push(`Heavy commands: ${latest.heavy.running} running, ${latest.heavy.waiting} waiting${latest.gates ? `; merge checks ${latest.gates.running} running, ${latest.gates.waiting} waiting` : ""}.`);
  return facts;
}

/** The data a finding's escalation brief gives the planner, and what a `resolved` answer must show. */
export function escalationFacts(state: RunState, finding: HealthFinding, config: HealthConfig, now: number, limits: HealthLimits = stateLimits(state)): { facts: string[]; resolution: string } {
  const gates = state.integrationGates;
  const ready = readyTasks(state);
  const running = runningTasks(state);
  const work = `Tasks: ${running.length} running, ${ready.length} ready to start${ready.length > 0 ? ` (${list(ready.map((task) => task.spec.id))})` : ""}, ${dependencyFunnel(state).pending} pending.`;
  switch (finding.detector) {
    case "underutilized": {
      const measured = workerCapacity(state, config, now, limits);
      const { target } = utilizationTarget(state, config, now, limits);
      const facts = [
        measured
          ? `Workers: ${measured.running} running; capacity ${measured.capacity} (${measured.limit !== undefined && measured.limit <= measured.peak ? `worker limit ${measured.limit}` : `the most that ran at once in the last day, ${measured.peak}${measured.limit !== undefined ? `; worker limit ${measured.limit}` : ""}`}); the finding opens below ${measured.threshold} and clears at ${measured.clears}.`
          : "Workers: none ran in the last day.",
        work,
      ];
      for (const funnel of funnels(state).slice(0, 5)) facts.push(`Funnel: ${funnel.task} (${funnel.status}) holds back ${funnel.waiting.length} pending task(s): ${list(funnel.waiting, 6)}.`);
      const stuck = dependencyFunnel(state).stuck;
      if (stuck > 0) facts.push(`${stuck} pending task(s) wait behind failed or blocked tasks.`);
      facts.push(...resourceFacts(state), budgetFacts(state, now, limits));
      return {
        facts,
        resolution: `\`resolved\` needs this plan to leave at least ${target} tasks ready or running (now ${ready.length + running.length}): add independent tasks that can start now, split the tasks the funnel waits on, or \`unblock\` edges the waiting tasks do not need. \`acknowledged\` only if the run legitimately cannot use more workers now; say why and until when.`,
      };
    }
    case "red_streak":
    case "main_stuck": {
      const tests = failingTestFacts(state);
      const untested = gates.merges - gates.lastGreenMerges;
      const facts = [
        `Integration: ${gates.failedInRow} check(s) in a row failed${gates.lastFailure ? `, the last on "${gates.lastFailure.gate}" at ${gates.lastFailure.sha.slice(0, 10)} (${gates.lastFailure.at.slice(11, 16)} UTC)` : ""}; last green ${gates.lastGreenSha ? `${gates.lastGreenSha.slice(0, 10)}${gates.lastGreenAt ? ` at ${gates.lastGreenAt.slice(0, 16).replace("T", " ")} UTC` : ""}` : "none yet"}; ${untested} merge(s) since then.${gates.running ? " A check is running now." : ""}`,
        ...tests.facts,
        ...(gates.hold ? [`Fix-first hold since ${gates.hold.since.slice(11, 16)} UTC: ${gates.hold.held.length} finished task(s) wait to merge.`] : []),
        work,
      ];
      return {
        facts,
        resolution:
          tests.tests > 0
            ? "`resolved` needs every failing test above that is not pre-existing to be named (in `fixes`) by a live task once this plan applies, and the plan to add or prioritize that fix work. `acknowledged` only when the owning tasks already run and just need time; name them."
            : "`resolved` needs plan changes that get a check green: tasks that fix what the last check reported, or cancelling work that keeps it red. `acknowledged` only when a fix is already running; name it.",
      };
    }
    case "repeat_reaps": {
      const entry = finding.subject ? state.resources?.commands?.[finding.subject] : undefined;
      const task = entry?.taskId ? state.tasks[entry.taskId] : undefined;
      return {
        facts: [
          entry
            ? `Command: ${entry.name}${entry.taskId ? ` in task ${entry.taskId} (${task?.status ?? "unknown"})` : ""} stopped ${entry.count} times, last for ${entry.lastReason} at ${entry.lastAt.slice(11, 16)} UTC, peak ${gb(entry.peakBytes)}${entry.refused ? `; refused ${entry.refused} time(s) since` : ""}.`
            : `Command: ${finding.subject ?? "unknown"}.`,
          ...resourceFacts(state),
        ],
        resolution: `\`resolved\` needs this plan to cancel ${entry?.taskId ? `\`${entry.taskId}\`` : "the task"} or rescope it: \`forward\` new instructions to it (smaller inputs, one heavy command at a time, a different tool), or cancel it and add a replacement that works differently.`,
      };
    }
    case "admission_paused":
    case "heavy_starved":
    case "reap_rate": {
      const reaps = (state.resources?.reaps ?? []).filter((reap) => now - Date.parse(reap.ts) <= 3_600_000);
      const names = new Map<string, number>();
      for (const reap of reaps) names.set(`${reap.name}${reap.taskId ? ` in ${reap.taskId}` : ""}`, (names.get(`${reap.name}${reap.taskId ? ` in ${reap.taskId}` : ""}`) ?? 0) + 1);
      const top = [...names].sort((a, b) => b[1] - a[1]).slice(0, 5);
      return {
        facts: [...resourceFacts(state), ...(top.length > 0 ? [`Stopped in the last hour (${reaps.length}): ${top.map(([name, count]) => `${name} ${count}x`).join(", ")}.`] : []), work],
        resolution:
          "`resolved` needs this plan to lower the load: cancel (or stop) heavy tasks, set a lower `run.concurrency`, or `forward` running agents instructions to run fewer heavy commands at once. `acknowledged` only when the load is about to drop by itself; say why.",
      };
    }
    case "planner_failing": {
      const planners = state.agentOrder.map((id) => state.agents[id]!).filter((agent) => agent?.role === "planner" && agent.status === "failed").slice(-3);
      return {
        facts: planners.map((agent) => `Failed pass ${agent.id}${agent.summary ? `: ${agent.summary.slice(0, 200)}` : ""}.`),
        resolution: "`resolved`: return a valid plan from this pass, short and decisive; that it parses is the check.",
      };
    }
    case "request_open": {
      const request = state.resourceRequests.find((item) => item.id === finding.subject);
      return {
        facts: request ? [`Request ${request.id}: ${request.title} (${request.type}, ${request.urgency}); unblocks ${request.unblocks.join(", ") || "-"}; workaround: ${request.workaround}.`, work] : [work],
        resolution: "Only the human can provide it. `acknowledged`, saying which work goes on with the workaround meanwhile.",
      };
    }
  }
}

/** Plan edits in `revised` that count as concrete changes. */
function changesOf(revised: PlanRevisedEvent): { count: number; text: string } {
  const parts: [number, string][] = [
    [revised.added.length, "added"],
    [revised.cancelled.length + (revised.stopping?.length ?? 0), "cancelled"],
    [revised.unblocked?.length ?? 0, "unblocked"],
    [revised.prioritize?.length ?? 0, "prioritized"],
    [revised.forwards?.length ?? 0, "forwarded"],
    [revised.accepted?.length ?? 0, "accepted"],
    [typeof revised.run?.concurrency === "number" ? 1 : 0, "set run.concurrency"],
    [revised.run?.concurrency === null ? 1 : 0, "lifted run.concurrency"],
  ];
  const kept = parts.filter(([count]) => count > 0);
  return { count: kept.reduce((sum, [count]) => sum + count, 0), text: kept.map(([count, what]) => (what.endsWith("run.concurrency") ? what : `${what} ${count}`)).join(", ") || "no changes" };
}

/**
 * Whether `response` stands up against the plan it came with (`revised`, already applied to `state`).
 * `resolved` needs concrete plan changes and, per detector, changes that plausibly fix the finding.
 */
export function validateHealthResponse(
  state: RunState,
  finding: Pick<HealthFinding, "id" | "detector" | "subject">,
  response: HealthResponse,
  revised: PlanRevisedEvent,
  config: HealthConfig,
  now: number,
  limits: HealthLimits = stateLimits(state),
): { valid: boolean; validation: string } {
  if (response.action === "acknowledged") {
    const reason = response.plan.trim();
    return reason.length >= 10 ? { valid: true, validation: `acknowledged: ${reason.slice(0, 300)}` } : { valid: false, validation: "acknowledged without saying what the run waits on" };
  }
  const changes = changesOf(revised);
  if (finding.detector === "planner_failing") return { valid: true, validation: `this pass produced plan r${revised.revision}` };
  if (changes.count === 0) return { valid: false, validation: "resolved, but the plan changes nothing (answer acknowledged if the run is waiting)" };
  const cancelled = new Set([...revised.cancelled, ...(revised.stopping ?? [])]);
  const forwarded = new Set((revised.forwards ?? []).flatMap((forward) => [forward.agentId, ...(forward.taskId ? [forward.taskId] : [])]));
  switch (finding.detector) {
    case "underutilized": {
      const { target } = utilizationTarget(state, config, now, limits);
      const level = readyTasks(state).length + runningTasks(state).length;
      const text = `${level} task(s) ready or running after the plan, target ${target} (${changes.text})`;
      return level >= target ? { valid: true, validation: text } : { valid: false, validation: `only ${text}` };
    }
    case "red_streak":
    case "main_stuck": {
      const tests = failingTestFacts(state);
      if (tests.tests === 0) return { valid: true, validation: `no failing test ids are known; the plan ${changes.text}` };
      if (tests.unowned.length > 0) return { valid: false, validation: `no live task names ${tests.unowned.length} failing test(s): ${list(tests.unowned, 5)}` };
      return { valid: true, validation: `every failing test that is not pre-existing has an owning task (${changes.text})` };
    }
    case "repeat_reaps": {
      const taskId = finding.subject ? state.resources?.commands?.[finding.subject]?.taskId : undefined;
      if (!taskId) return cancelled.size + forwarded.size > 0 ? { valid: true, validation: `the plan ${changes.text}` } : { valid: false, validation: "neither cancels nor forwards new instructions to any task" };
      const status = state.tasks[taskId]?.status;
      if (cancelled.has(taskId) || status === "cancelled") return { valid: true, validation: `${taskId} cancelled` };
      if (forwarded.has(taskId) || [...forwarded].some((agent) => state.agents[agent]?.taskId === taskId)) return { valid: true, validation: `${taskId} rescoped by a forwarded message` };
      return { valid: false, validation: `${taskId} is neither cancelled nor rescoped (${changes.text})` };
    }
    case "admission_paused":
    case "heavy_starved":
    case "reap_rate": {
      const lowered = typeof revised.run?.concurrency === "number";
      if (cancelled.size > 0 || forwarded.size > 0 || lowered) return { valid: true, validation: `load lowered: ${changes.text}` };
      return { valid: false, validation: `nothing cancelled, forwarded or limited (${changes.text})` };
    }
    case "request_open": {
      const open = state.resourceRequests.some((item) => item.id === finding.subject && item.status === "open");
      return open ? { valid: false, validation: "the request is still open; only the human can meet it (answer acknowledged)" } : { valid: true, validation: "the request is settled" };
    }
  }
}

/** The escalation pass's trigger: the findings first, with their data, and the required answer. */
export function escalationTrigger(requests: readonly EscalationRequest[], config: HealthConfig, now: number): string {
  const { afterMinutes, repeatMinutes, maxPasses } = config.escalation;
  const sections = requests.map((request, index) => {
    const since = request.finding.since ?? request.finding.ts;
    return [
      `### ${index + 1}. \`${request.id}\` (${request.detector}): critical since ${since.slice(11, 16)} UTC, ${minutes(now - Date.parse(since))}; escalation pass ${request.pass}`,
      "",
      `Finding: ${request.finding.reason}.`,
      "",
      "Data:",
      ...request.facts.map((fact) => (fact.startsWith("  ") ? fact : `- ${fact}`)),
      "",
      `What helps: ${ADVICE[request.detector]}`,
      "",
      `Resolution: ${request.resolution}`,
    ].join("\n");
  });
  return [
    "## Run health escalation: an answer is required",
    "",
    `Octoswarm started this planning pass only for the run-health finding(s) below. Each has been critical for more than ${afterMinutes} min and the advice in earlier passes did not fix it. Deal with them before anything else in this pass.`,
    "",
    "Answer every one in the plan's top-level `health` list, by its id:",
    "",
    '```json\n"health": [{ "id": "<finding id>", "action": "resolved", "plan": "what this plan does about it", "changes": ["each plan edit that addresses it, e.g. added task x, unblock y from z"] }]\n```',
    "",
    `- \`resolved\`: this plan fixes it. The orchestrator checks the plan against the finding's resolution below; an answer the plan does not back counts as unanswered.`,
    `- \`acknowledged\`: the run legitimately waits; \`plan\` says on what and until when. It snoozes the finding for ${repeatMinutes} min.`,
    `- A finding without a valid answer is escalated again in ${repeatMinutes} min; after ${maxPasses} such passes it goes to a human.`,
    "",
    ...sections.flatMap((section) => [section, ""]),
  ]
    .join("\n")
    .trimEnd();
}

export interface EscalationOutcome {
  /** The plan the pass applied; unset when the pass failed. */
  revised?: PlanRevisedEvent;
  responses?: readonly HealthResponse[];
  agentId?: string;
  error?: string;
}

export interface HealthEscalatorHooks {
  /** A pass is due: start one when planning allows (`begin`). */
  request(): void;
  now?(): number;
  limits?(): HealthLimits;
}

export class HealthEscalator {
  private readonly running = new Set<string>();

  constructor(
    private readonly state: RunState,
    private readonly log: { append(event: RunEventInput): unknown },
    private readonly config: HealthConfig,
    private readonly hooks: HealthEscalatorHooks,
  ) {}

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  private limits(): HealthLimits {
    return this.hooks.limits?.() ?? stateLimits(this.state);
  }

  /** Once a minute, after run health looked: records findings that need a human, and asks for a pass when one is due. */
  tick(): void {
    const due = escalationsDue(this.state, this.config, this.now(), this.running);
    for (const item of due.needsHuman) this.needsHuman(item.finding, item.passes, item.reason);
    if (due.escalate.length > 0) this.hooks.request();
  }

  /** A pass starts: logs `health_escalated` for every finding due now and returns them (none: nothing is due any more). */
  begin(): EscalationRequest[] {
    const now = this.now();
    const limits = this.limits();
    const requests: EscalationRequest[] = [];
    for (const { finding, pass } of escalationsDue(this.state, this.config, now, this.running).escalate) {
      const { facts, resolution } = escalationFacts(this.state, finding, this.config, now, limits);
      this.log.append({ type: "health_escalated", id: finding.id, detector: finding.detector, pass, reason: finding.reason, ...(finding.since ? { since: finding.since } : {}), ...(finding.subject ? { subject: finding.subject } : {}), facts, resolution });
      this.running.add(finding.id);
      requests.push({ id: finding.id, detector: finding.detector, pass, finding, facts, resolution });
      logger.warn("Run health escalated to a dedicated planning pass", { id: finding.id, pass });
    }
    return requests;
  }

  /** The pass ended without a plan because the run stops: its findings are escalated again on resume. */
  abandon(requests: readonly EscalationRequest[]): void {
    for (const request of requests) this.running.delete(request.id);
  }

  /** The pass ended: checks each answer against the plan, or records the finding unanswered. */
  finish(requests: readonly EscalationRequest[], outcome: EscalationOutcome): void {
    const now = this.now();
    const limits = this.limits();
    for (const request of requests) {
      this.running.delete(request.id);
      // Cleared while the pass ran: the escalation went with it.
      if (!this.state.health?.escalations?.[request.id]) continue;
      const base = { id: request.id, detector: request.detector, pass: request.pass };
      const { revised } = outcome;
      if (!revised) {
        this.unanswered(request, `the escalation pass failed: ${outcome.error ?? "no plan"}`);
        continue;
      }
      const response = answerFor(request, outcome.responses ?? [], requests.length);
      if (!response) {
        this.unanswered(request, "the plan has no health answer for it", revised.revision);
        continue;
      }
      const finding = this.state.health?.open[request.id] ?? request.finding;
      const { valid, validation } = validateHealthResponse(this.state, finding, response, revised, this.config, now, limits);
      this.log.append({ type: "health_escalation_answered", ...base, agentId: outcome.agentId ?? revised.agentId, revision: revised.revision, action: response.action, plan: response.plan, changes: response.changes, valid, validation });
      logger.info("Run health escalation answered", { id: request.id, action: response.action, valid, validation });
      if (!valid) this.unanswered(request, `the answer did not pass the check: ${validation}`, revised.revision);
    }
  }

  private unanswered(request: EscalationRequest, reason: string, revision?: number): void {
    this.log.append({ type: "health_escalation_unanswered", id: request.id, detector: request.detector, pass: request.pass, reason, ...(revision !== undefined ? { revision } : {}) });
    logger.warn("Run health escalation unanswered", { id: request.id, pass: request.pass, reason });
    const escalation = this.state.health?.escalations?.[request.id];
    if (escalation && counted(escalation) >= this.config.escalation.maxPasses) this.needsHuman(request.finding, escalation.passes, `${escalation.passes} escalation pass(es) left it unanswered (last: ${reason})`);
  }

  private needsHuman(finding: HealthFinding, passes: number, reason: string): void {
    if (this.state.health?.escalations?.[finding.id]?.status === "needs_human") return;
    this.log.append({ type: "health_needs_human", id: finding.id, detector: finding.detector, passes, reason });
    logger.error("Run health finding needs a human", { id: finding.id, passes, reason });
    if (this.config.notify) notifyHealth(this.config, this.state, { id: finding.id, detector: finding.detector, severity: "critical", reason: `needs a human: ${finding.reason} (${reason})`, ...(finding.since ? { since: finding.since } : {}), ...(finding.subject ? { subject: finding.subject } : {}), needsHuman: true, passes }, this.now());
  }
}

/** The answer for `request`: by finding id, else by detector name, else the only answer of a one-finding pass. */
function answerFor(request: EscalationRequest, responses: readonly HealthResponse[], findings: number): HealthResponse | undefined {
  return responses.find((response) => response.id === request.id) ?? responses.find((response) => response.id === request.detector) ?? (findings === 1 && responses.length === 1 ? responses[0] : undefined);
}
