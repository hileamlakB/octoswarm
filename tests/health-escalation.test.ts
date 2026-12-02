import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, mergeConfig, type Config, type HealthConfig } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { HealthResponse, PlanRevisedEvent, RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import { escalationFacts, escalationsDue, escalationTrigger, HealthEscalator, validateHealthResponse, type EscalationRequest } from "../src/orchestrator/health-escalation.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { parsePlanOutput, PlanParseError } from "../src/plan/plan-output.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState, foldEvents, healthStatusLines, type RunState } from "../src/state/run-state.js";
import { FakeAdapter, type PlanScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const MIN = 60_000;
const GB = 1024 ** 3;
const T0 = Date.parse("2026-10-20T00:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString();
const config = (escalation: Partial<HealthConfig["escalation"]> = {}, rest: Partial<HealthConfig> = {}): HealthConfig => ({ ...DEFAULT_CONFIG.health, ...rest, escalation: { ...DEFAULT_CONFIG.health.escalation, ...escalation } });

const spec = (id: string, dependsOn: string[] = [], extra: Partial<TaskSpec> = {}): TaskSpec => ({ id, title: id, objective: "", ownedPaths: [], dependsOn, definitionOfDone: [], budget: {}, profile: "worker", revision: 1, ...extra });

function run() {
  const state = createRunState();
  let seq = 0;
  const events: RunEvent[] = [];
  const at = (minutes: number, input: RunEventInput): RunEvent => {
    const event = { ...input, seq: ++seq, ts: iso(minutes) } as RunEvent;
    applyEvent(state, event);
    events.push(event);
    return event;
  };
  at(0, { type: "run_started", runId: "r", goal: "g", repo: "/r", baseSha: "0".repeat(40), integrationBranch: "octoswarm/r", budget: {}, mergeMode: "mergeInQueue" });
  let revision = 1;
  return {
    state,
    events,
    at,
    critical(minutes: number, id: string, since = minutes, detector = id, subject?: string) {
      at(minutes, { type: "run_health", id, detector: detector as never, severity: "critical", reason: `${id} is bad`, since: iso(since), ...(subject ? { subject } : {}) });
    },
    clear(minutes: number, id: string) {
      at(minutes, { type: "run_health", id, detector: id.split(":")[0] as never, severity: "ok", reason: `cleared: ${id}` });
    },
    /** Applies a plan revision the way `applyPlan` logs it and returns the event. */
    plan(minutes: number, edits: Partial<PlanRevisedEvent> & { tasks?: TaskSpec[] } = {}): PlanRevisedEvent {
      revision++;
      return at(minutes, { type: "plan_revised", revision, trigger: "", agentId: `planner-${revision}`, summary: "", goalComplete: false, cancelled: [], ...edits, added: (edits.tasks ?? []).map((task) => task.id) }) as PlanRevisedEvent;
    },
  };
}

/** 8 workers ran from 0 to 20 min, then only lane-a1 ("lane") while 9 tasks wait on it; 160 GB free; a $100 cap. */
function idle() {
  const r = run();
  r.at(0, { type: "plan_revised", revision: 1, trigger: "", agentId: "planner-1", summary: "", added: [], cancelled: [], goalComplete: false, run: { maxCostUsd: 100 } });
  r.at(0, { type: "resource_status", level: "ok", source: "cgroup", memory: { usedBytes: 40 * GB, limitBytes: 200 * GB }, cpu: { cores: 64, load1: 2 }, pids: {}, runningAgents: 1, queuedTasks: 0, queuedSpawns: 0 });
  r.at(0, { type: "task_created", task: spec("lane") });
  for (let index = 1; index <= 9; index++) r.at(0, { type: "task_created", task: spec(`after-${index}`, ["lane"]) });
  r.at(0, { type: "task_status", taskId: "lane", status: "running" });
  r.at(0, { type: "agent_spawned", agentId: "lane-a1", role: "worker", backend: "claude-code", model: "m", title: "lane", taskId: "lane" });
  for (let index = 2; index <= 8; index++) r.at(0, { type: "agent_spawned", agentId: `w${index}`, role: "worker", backend: "claude-code", model: "m", title: `w${index}` });
  for (let index = 2; index <= 8; index++) r.at(20, { type: "agent_finished", agentId: `w${index}`, status: "done" });
  r.critical(80, "underutilized", 20);
  return r;
}

/** Two red promotions whose failing tests were classified: two regressions and one pre-existing. */
function red() {
  const r = run();
  for (const minutes of [10, 40, 70, 100]) {
    r.at(minutes, { type: "merge_succeeded", taskId: `t${minutes}`, branch: `t${minutes}`, branchSha: "f".repeat(40), baseSha: "0".repeat(40), sha: `${minutes}`.padStart(40, "0"), files: [], commits: 1 });
    r.at(minutes, { type: "integration_gate_started", sha: `p${minutes}`, merges: 1, reason: "merges", gates: [] });
    r.at(minutes + 5, { type: "integration_gate_result", sha: `p${minutes}`, merges: 1, reason: "merges", passed: false, durationMs: 5 * MIN, gate: "command: test", detail: "x" });
  }
  r.at(106, {
    type: "promotion_classified",
    sha: "p100",
    against: "0".repeat(40),
    tests: [
      { id: "tests/doors.gd::test_door_opens", verdict: "regression" },
      { id: "tests/hud.gd::test_hud_scales", verdict: "regression" },
      { id: "tests/net.gd::test_flaky_socket", verdict: "pre-existing" },
    ],
    durationMs: 1000,
  });
  r.critical(106, "red_streak", 15);
  return r;
}

/** A log stub that folds what it is given into the run at the test's clock. */
function watched(r: ReturnType<typeof run>, settings: HealthConfig) {
  let now = T0;
  let requests = 0;
  const logged: RunEvent[] = [];
  const escalator = new HealthEscalator(r.state, { append: (input: RunEventInput) => logged.push(r.at((now - T0) / MIN, input)) }, settings, { request: () => void requests++, now: () => now });
  return {
    escalator,
    logged,
    requests: () => requests,
    at(minutes: number) {
      now = T0 + minutes * MIN;
    },
    tick(minutes: number) {
      now = T0 + minutes * MIN;
      escalator.tick();
    },
    types: () => logged.map((event) => event.type),
  };
}

const answer = (id: string, action: HealthResponse["action"], plan = "added independent lanes", changes: string[] = []): HealthResponse => ({ id, action, plan, changes });

describe("escalation timing", () => {
  it("escalates a critical finding once it has been open afterMinutes from its since, and never a warning", () => {
    const r = run();
    r.critical(10, "main_stuck", 0);
    r.at(10, { type: "run_health", id: "reap_rate", detector: "reap_rate", severity: "warn", reason: "many reaps", since: iso(0) });
    expect(escalationsDue(r.state, config(), T0 + 44 * MIN).escalate).toEqual([]);
    const due = escalationsDue(r.state, config(), T0 + 45 * MIN);
    expect(due.escalate.map((item) => [item.finding.id, item.pass])).toEqual([["main_stuck", 1]]);
    // Without a since, it counts from when the finding was logged.
    const s = run();
    s.at(30, { type: "run_health", id: "red_streak", detector: "red_streak", severity: "critical", reason: "red" });
    expect(escalationsDue(s.state, config(), T0 + 74 * MIN).escalate).toEqual([]);
    expect(escalationsDue(s.state, config(), T0 + 75 * MIN).escalate).toHaveLength(1);
  });

  it("does nothing when escalation, health or the run is off, or the finding cleared", () => {
    const r = run();
    r.critical(10, "main_stuck", 0);
    expect(escalationsDue(r.state, config({ enabled: false }), T0 + 60 * MIN).escalate).toEqual([]);
    expect(escalationsDue(r.state, config({}, { enabled: false }), T0 + 60 * MIN).escalate).toEqual([]);
    r.clear(50, "main_stuck");
    expect(escalationsDue(r.state, config(), T0 + 60 * MIN).escalate).toEqual([]);
  });

  it("logs health_escalated with the finding's data, waits for the pass, and forgets the escalation when the finding clears", () => {
    const r = idle();
    const w = watched(r, config());
    w.tick(80);
    expect(w.requests()).toBe(1);
    w.at(81);
    const requests = w.escalator.begin();
    expect(requests.map((request) => [request.id, request.pass])).toEqual([["underutilized", 1]]);
    expect(w.logged[0]).toMatchObject({ type: "health_escalated", id: "underutilized", detector: "underutilized", pass: 1, since: iso(20) });
    // While its pass runs it is not due again.
    w.tick(200);
    expect(w.requests()).toBe(1);
    expect(w.escalator.begin()).toEqual([]);
    r.clear(210, "underutilized");
    expect(r.state.health?.escalations?.underutilized).toBeUndefined();
    w.escalator.finish(requests, { error: "late" });
    expect(w.types()).toEqual(["health_escalated"]);
  });

  it("escalates a pass lost to a restart again at once with the same number", () => {
    const r = idle();
    const first = watched(r, config());
    first.at(81);
    first.escalator.begin();
    // A new orchestrator (nothing running) reads the same state.
    const second = watched(r, config());
    second.tick(82);
    expect(second.requests()).toBe(1);
    expect(second.escalator.begin().map((request) => request.pass)).toEqual([1]);
    expect(r.state.health?.escalations?.underutilized?.passes).toBe(1);
  });

  it("re-escalates an unanswered finding after repeatMinutes and needs a human after maxPasses, notifying once", async () => {
    const out = join(tempDir("octo-escalate-"), "notified.json");
    const r = idle();
    const w = watched(r, config({}, { notify: { command: `cat > ${out}`, minSeverity: "critical" } }));
    w.at(81);
    let requests = w.escalator.begin();
    w.at(90);
    w.escalator.finish(requests, { revised: r.plan(90), responses: [] });
    expect(w.types()).toEqual(["health_escalated", "health_escalation_unanswered"]);
    expect(w.logged[1]).toMatchObject({ pass: 1, reason: "the plan has no health answer for it", revision: 2 });
    w.tick(149);
    expect(w.requests()).toBe(0);
    w.tick(150);
    expect(w.requests()).toBe(1);
    requests = w.escalator.begin();
    expect(requests[0]!.pass).toBe(2);
    w.at(155);
    w.escalator.finish(requests, { error: "planner timed out" });
    w.at(215);
    requests = w.escalator.begin();
    expect(requests[0]!.pass).toBe(3);
    w.at(220);
    w.escalator.finish(requests, { revised: r.plan(220, { tasks: [spec("one-more")] }), responses: [answer("underutilized", "resolved")] });
    expect(w.types().slice(-3)).toEqual(["health_escalation_answered", "health_escalation_unanswered", "health_needs_human"]);
    expect(w.logged.at(-3)).toMatchObject({ action: "resolved", valid: false, validation: expect.stringMatching(/^only 2 task\(s\) ready or running after the plan, target \d+/) });
    expect(w.logged.at(-1)).toMatchObject({ type: "health_needs_human", id: "underutilized", passes: 3 });
    expect(r.state.health?.escalations?.underutilized?.status).toBe("needs_human");
    w.tick(400);
    expect(w.requests()).toBe(1);
    expect(w.types().filter((type) => type === "health_needs_human")).toHaveLength(1);
    expect(healthStatusLines(r.state)[0]).toBe("  health: 1 open, 1 NEEDS A HUMAN");
    expect(healthStatusLines(r.state)[2]).toMatch(/^ {6}escalation: NEEDS A HUMAN after 3 pass\(es\) at 03:40Z: 3 escalation pass\(es\) left it unanswered/);
    for (let index = 0; index < 50; index++) {
      try {
        if (readFileSync(out, "utf8").endsWith("}")) break;
      } catch {
        // not written yet
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ runId: "r", id: "underutilized", needsHuman: true, passes: 3, reason: expect.stringMatching(/^needs a human: underutilized is bad/) });
  });

  it("snoozes an acknowledged finding for repeatMinutes without counting it toward maxPasses", () => {
    const r = idle();
    const w = watched(r, config({ maxPasses: 1 }));
    for (const [start, end] of [
      [81, 85],
      [145, 150],
    ]) {
      w.at(start!);
      const requests = w.escalator.begin();
      expect(requests).toHaveLength(1);
      w.at(end!);
      w.escalator.finish(requests, { revised: r.plan(end!), responses: [answer("underutilized", "acknowledged", "waiting for the integration lane to merge before the QA wave, about 40 min")] });
      w.tick(end! + 59);
      expect(escalationsDue(r.state, config({ maxPasses: 1 }), T0 + (end! + 59) * MIN).escalate).toEqual([]);
    }
    expect(r.state.health?.escalations?.underutilized).toMatchObject({ status: "acknowledged", passes: 2, acknowledged: 2 });
    expect(escalationsDue(r.state, config({ maxPasses: 1 }), T0 + 210 * MIN).escalate.map((item) => item.pass)).toEqual([3]);
    expect(w.types()).not.toContain("health_needs_human");
  });

  it("needs a human when maxPasses resolved passes left the finding critical", () => {
    const r = red();
    const w = watched(r, config({ maxPasses: 1 }));
    w.at(151);
    const requests = w.escalator.begin();
    w.at(160);
    w.escalator.finish(requests, { revised: r.plan(160, { tasks: [spec("fix-doors", [], { fixes: ["tests/doors.gd::test_door_opens", "tests/hud.gd::test_hud_scales"] })] }), responses: [answer("red_streak", "resolved")] });
    expect(r.state.health?.escalations?.red_streak?.status).toBe("resolved");
    w.tick(219);
    expect(w.types().at(-1)).toBe("health_escalation_answered");
    w.tick(220);
    expect(w.logged.at(-1)).toMatchObject({ type: "health_needs_human", passes: 1, reason: expect.stringMatching(/^still critical .* after 1 escalation pass\(es\) \(last resolved/) });
  });
});

describe("escalation brief", () => {
  it("leads with the finding, its data, what resolution means and the required answer", () => {
    const r = idle();
    const settings = config();
    const finding = r.state.health!.open.underutilized!;
    const { facts, resolution } = escalationFacts(r.state, finding, settings, T0 + 81 * MIN);
    const request: EscalationRequest = { id: "underutilized", detector: "underutilized", pass: 1, finding, facts, resolution };
    const text = escalationTrigger([request], settings, T0 + 81 * MIN);
    expect(text.startsWith("## Run health escalation: an answer is required")).toBe(true);
    expect(text).toContain('"health": [{ "id": "<finding id>", "action": "resolved"');
    expect(text).toContain("### 1. `underutilized` (underutilized): critical since 00:20 UTC, 61 min; escalation pass 1");
    expect(text).toContain("- Workers: 1 running; capacity 8 (the most that ran at once in the last day, 8); the finding opens below 4 and clears at 6.");
    expect(text).toContain("- Tasks: 1 running, 0 ready to start, 9 pending.");
    expect(text).toContain("- Funnel: lane (running) holds back 9 pending task(s): after-1, after-2, after-3, after-4, after-5, after-6, … (3 more).");
    expect(text).toMatch(/- Machine: memory 40\.0 GB used of 200\.0 GB \(160\.0 GB free, level ok\); load 2\.0 on 64 cores\./);
    expect(text).toContain("- Budget: spent $0, $100 of $100 left, burn about $0/h over the last hour.");
    expect(text).toContain("Resolution: `resolved` needs this plan to leave at least 6 tasks ready or running (now 1)");
    expect(text).toContain("after 3 such passes it goes to a human");
  });

  it("lists failing tests with their classification and owners for red_streak", () => {
    const r = red();
    r.at(107, { type: "task_created", task: spec("fix-doors", [], { fixes: ["tests/doors.gd::test_door_opens"] }) });
    const { facts, resolution } = escalationFacts(r.state, r.state.health!.open.red_streak!, config(), T0 + 160 * MIN);
    expect(facts[0]).toMatch(/^Integration: 4 check\(s\) in a row failed, the last on "command: test" at p100 \(01:45 UTC\); last green none yet; 4 merge\(s\) since then\./);
    expect(facts.slice(1, 5)).toEqual([
      "Failing tests of the red check on p100 (3):",
      "  - tests/doors.gd::test_door_opens: regression; owned by fix-doors (pending)",
      "  - tests/hud.gd::test_hud_scales: regression; NO OWNING TASK",
      "  - tests/net.gd::test_flaky_socket: pre-existing; NO OWNING TASK",
    ]);
    expect(resolution).toMatch(/every failing test above that is not pre-existing to be named \(in `fixes`\) by a live task/);
  });

  it("names the reaped command and its task for repeat_reaps", () => {
    const r = run();
    r.at(0, { type: "task_created", task: spec("heavy") });
    for (const minutes of [5, 20]) r.at(minutes, { type: "process_reaped", owner: "heavy-a1", agentId: "heavy-a1", taskId: "heavy", kind: "heavy", name: "godot", reason: "memory", bytes: 9 * GB, durationMs: MIN, pressure: "none", message: "", processes: 1, forced: 0, survivors: 0 });
    r.critical(20, "repeat_reaps:heavy:godot", 20, "repeat_reaps", "heavy:godot");
    const { facts, resolution } = escalationFacts(r.state, r.state.health!.open["repeat_reaps:heavy:godot"]!, config(), T0 + 70 * MIN);
    expect(facts[0]).toBe("Command: godot in task heavy (pending) stopped 2 times, last for memory at 00:20 UTC, peak 9.0 GB.");
    expect(resolution).toMatch(/^`resolved` needs this plan to cancel `heavy` or rescope it/);
  });
});

describe("answer validation", () => {
  const check = (state: RunState, id: string, response: HealthResponse, revised: PlanRevisedEvent, minutes: number) => validateHealthResponse(state, state.health!.open[id]!, response, revised, config(), T0 + minutes * MIN);

  it("underutilized: resolved needs ready plus running work up to where the finding clears", () => {
    const thin = idle();
    expect(check(thin.state, "underutilized", answer("underutilized", "resolved"), thin.plan(90, { tasks: [spec("x1"), spec("x2")] }), 90)).toEqual({ valid: false, validation: "only 3 task(s) ready or running after the plan, target 6 (added 2)" });
    const wide = idle();
    // The unblocked tasks lose their edge on the funnel and count as ready.
    const revised = wide.plan(90, { tasks: [spec("x1"), spec("x2"), spec("x3")], unblocked: [1, 2].map((index) => ({ taskId: `after-${index}`, removed: ["lane"], reason: "not needed" })) });
    expect(check(wide.state, "underutilized", answer("underutilized", "resolved"), revised, 90)).toEqual({ valid: true, validation: "6 task(s) ready or running after the plan, target 6 (added 3, unblocked 2)" });
  });

  it("acknowledged needs a reason, and resolved needs plan changes", () => {
    const r = idle();
    const nothing = r.plan(90);
    expect(check(r.state, "underutilized", answer("underutilized", "acknowledged", "waiting"), nothing, 90)).toEqual({ valid: false, validation: "acknowledged without saying what the run waits on" });
    expect(check(r.state, "underutilized", answer("underutilized", "acknowledged", "the QA wave needs the integration lane's merge first"), nothing, 90).valid).toBe(true);
    expect(check(r.state, "underutilized", answer("underutilized", "resolved"), nothing, 90)).toEqual({ valid: false, validation: "resolved, but the plan changes nothing (answer acknowledged if the run is waiting)" });
  });

  it("red_streak: every failing test that is not pre-existing needs a live owning task", () => {
    const partial = red();
    expect(check(partial.state, "red_streak", answer("red_streak", "resolved"), partial.plan(160, { tasks: [spec("fix-doors", [], { fixes: ["tests/doors.gd::test_door_opens"] })] }), 160)).toEqual({ valid: false, validation: "no live task names 1 failing test(s): tests/hud.gd::test_hud_scales" });
    const full = red();
    const revised = full.plan(160, { tasks: [spec("fix-doors", [], { fixes: ["tests/doors.gd::test_door_opens"] }), spec("fix-hud", [], { objective: "Make tests/hud.gd::test_hud_scales pass" })] });
    expect(check(full.state, "red_streak", answer("red_streak", "resolved"), revised, 160)).toEqual({ valid: true, validation: "every failing test that is not pre-existing has an owning task (added 2)" });
    // An owner that already failed does not count.
    const failed = red();
    failed.at(107, { type: "task_created", task: spec("old-fix", [], { fixes: ["tests/hud.gd::test_hud_scales"] }) });
    failed.at(108, { type: "task_status", taskId: "old-fix", status: "failed" });
    expect(check(failed.state, "red_streak", answer("red_streak", "resolved"), failed.plan(160, { tasks: [spec("fix-doors", [], { fixes: ["tests/doors.gd::test_door_opens"] })] }), 160).valid).toBe(false);
  });

  it("repeat_reaps: the task must be cancelled or rescoped", () => {
    const setup = () => {
      const r = run();
      r.at(0, { type: "task_created", task: spec("heavy") });
      r.at(0, { type: "task_created", task: spec("other") });
      for (const minutes of [5, 20]) r.at(minutes, { type: "process_reaped", owner: "heavy-a1", agentId: "heavy-a1", taskId: "heavy", kind: "heavy", name: "godot", reason: "memory", bytes: 9 * GB, durationMs: MIN, pressure: "none", message: "", processes: 1, forced: 0, survivors: 0 });
      r.critical(20, "repeat_reaps:heavy:godot", 20, "repeat_reaps", "heavy:godot");
      return r;
    };
    const id = "repeat_reaps:heavy:godot";
    const cancelled = setup();
    expect(check(cancelled.state, id, answer(id, "resolved"), cancelled.plan(70, { cancelled: ["heavy"] }), 70)).toEqual({ valid: true, validation: "heavy cancelled" });
    const rescoped = setup();
    expect(check(rescoped.state, id, answer(id, "resolved"), rescoped.plan(70, { forwards: [{ steerId: "s1", agentId: "heavy-a1", taskId: "heavy", text: "one scene at a time" }] }), 70)).toEqual({ valid: true, validation: "heavy rescoped by a forwarded message" });
    const elsewhere = setup();
    expect(check(elsewhere.state, id, answer(id, "resolved"), elsewhere.plan(70, { cancelled: ["other"] }), 70)).toEqual({ valid: false, validation: "heavy is neither cancelled nor rescoped (cancelled 1)" });
  });

  it("admission_paused: the plan must lower the load", () => {
    const r = run();
    r.at(0, { type: "task_created", task: spec("a") });
    r.critical(10, "admission_paused", 0);
    expect(check(r.state, "admission_paused", answer("admission_paused", "resolved"), r.plan(70, { tasks: [spec("more")] }), 70)).toEqual({ valid: false, validation: "nothing cancelled, forwarded or limited (added 1)" });
    expect(check(r.state, "admission_paused", answer("admission_paused", "resolved"), r.plan(71, { cancelled: ["a"] }), 71)).toEqual({ valid: true, validation: "load lowered: cancelled 1" });
    expect(check(r.state, "admission_paused", answer("admission_paused", "resolved"), r.plan(72, { run: { concurrency: 4 } }), 72)).toEqual({ valid: true, validation: "load lowered: set run.concurrency" });
    expect(check(r.state, "admission_paused", answer("admission_paused", "resolved"), r.plan(73, { run: { concurrency: null } }), 73)).toEqual({ valid: false, validation: "nothing cancelled, forwarded or limited (lifted run.concurrency)" });
  });

  it("matches answers by finding id, by detector name, or as the only answer of a one-finding pass", () => {
    const r = idle();
    const w = watched(r, config());
    w.at(81);
    const requests = w.escalator.begin();
    w.at(90);
    w.escalator.finish(requests, { revised: r.plan(90), responses: [answer("utilization", "acknowledged", "the integration lane must merge before anything else can start")] });
    expect(w.logged.at(-1)).toMatchObject({ type: "health_escalation_answered", action: "acknowledged", valid: true });
  });
});

describe("plan output and log lines", () => {
  const context = { revision: 2, existingTaskIds: new Set<string>(), profiles: new Set(["worker"]) };
  it("parses health answers and rejects malformed ones", () => {
    const plan = parsePlanOutput(JSON.stringify({ tasks: [], health: [{ id: "underutilized", action: "resolved", plan: "split the funnel", changes: ["added x", " "] }] }), context);
    expect(plan.health).toEqual([{ id: "underutilized", action: "resolved", plan: "split the funnel", changes: ["added x"] }]);
    expect(parsePlanOutput(JSON.stringify({ tasks: [] }), context).health).toEqual([]);
    expect(() => parsePlanOutput(JSON.stringify({ tasks: [], health: [{ id: "x", action: "fixed" }] }), context)).toThrow(PlanParseError);
    expect(() => parsePlanOutput(JSON.stringify({ tasks: [], health: { id: "x" } }), context)).toThrow(/health must be an array/);
  });

  it("shows each escalation event in the run log", () => {
    const base = { seq: 1, ts: iso(0), id: "underutilized", detector: "underutilized" as const };
    expect(runEventLines({ ...base, type: "health_escalated", pass: 1, reason: "few workers", facts: [], resolution: "" })[0]!.text).toBe("health underutilized: escalated to a dedicated planning pass (pass 1): few workers");
    expect(runEventLines({ ...base, type: "health_escalation_answered", pass: 1, agentId: "planner-9", revision: 9, action: "resolved", plan: "", changes: [], valid: false, validation: "only 3" })[0]!.text).toBe("health underutilized: answered resolved in plan r9; check failed: only 3");
    expect(runEventLines({ ...base, type: "health_escalation_unanswered", pass: 2, reason: "no answer" })[0]!.text).toBe("health underutilized: escalation pass 2 unanswered: no answer");
    expect(runEventLines({ ...base, type: "health_needs_human", passes: 3, reason: "r" })[0]!.text).toBe("health underutilized: NEEDS A HUMAN after 3 escalation pass(es): r");
  });
});

describe("health.escalation config", () => {
  it("has defaults, accepts overrides and false, and validates", () => {
    expect(DEFAULT_CONFIG.health.escalation).toEqual({ enabled: true, afterMinutes: 45, repeatMinutes: 60, maxPasses: 3 });
    expect(mergeConfig(DEFAULT_CONFIG, { health: { escalation: { afterMinutes: 30, maxPasses: 5 } } }).health.escalation).toEqual({ enabled: true, afterMinutes: 30, repeatMinutes: 60, maxPasses: 5 });
    expect(mergeConfig(DEFAULT_CONFIG, { health: { escalation: false } }).health.escalation.enabled).toBe(false);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { escalation: { maxPasses: 0 } } })).toThrow(/maxPasses must be at least 1/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { escalation: { maxPasses: 1.5 } } })).toThrow(/whole number/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { escalation: { repeatMinutes: 0 } } })).toThrow(/repeatMinutes must be above 0/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { escalation: { every: 5 } } })).toThrow(/not a setting/);
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-escalate-run-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript) {
  const config: Config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.planning = { ...config.planning, critic: "off" };
  const registry = new AdapterRegistry();
  const adapter = new FakeAdapter(plan);
  registry.register(adapter);
  return { adapter, options: { repo: makeRepo(), config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });

describe("escalation pass in a run", () => {
  async function escalatedRun(answerWith: (prompt: string) => object) {
    const prompts: string[] = [];
    const { adapter, options } = setup((revision, prompt) => {
      prompts.push(prompt);
      if (prompt.includes("## Run health escalation")) return answerWith(prompt);
      if (revision === 1) return { summary: "one task", tasks: [task("a")] };
      return { summary: "done", goalComplete: true };
    });
    const orchestrator = await Orchestrator.create("Build things", options);
    // A finding that has been critical for two hours when the run starts watching.
    orchestrator.log.append({ type: "run_health", id: "underutilized", detector: "underutilized", severity: "critical", reason: "only 1 worker(s) running for 2.0 h", since: new Date(Date.now() - 120 * MIN).toISOString() });
    const outcome = await orchestrator.execute();
    const events = readEvents(join(orchestrator.runDir, "events.jsonl"));
    return { adapter, prompts, outcome, events, escalationPrompt: prompts.find((prompt) => prompt.includes("## Run health escalation")) };
  }

  it("runs a dedicated pass whose brief leads with the finding, applies its plan and checks the answer", async () => {
    const { prompts, outcome, events, escalationPrompt } = await escalatedRun(() => ({
      summary: "widen",
      finishWhenDone: true,
      tasks: [task("b"), task("c"), task("d"), task("e")],
      health: [{ id: "underutilized", action: "resolved", plan: "four independent lanes", changes: ["added b, c, d, e"] }],
    }));
    expect(outcome.status).toBe("completed");
    expect(escalationPrompt).toBeDefined();
    expect(escalationPrompt).toMatch(/## Why you are being called\s+## Run health escalation: an answer is required/);
    expect(escalationPrompt).toContain("### 1. `underutilized` (underutilized): critical since");
    expect(prompts.filter((prompt) => prompt.includes("## Run health escalation"))).toHaveLength(1);
    const escalated = events.find((event) => event.type === "health_escalated");
    expect(escalated).toMatchObject({ id: "underutilized", pass: 1 });
    const revised = events.find((event): event is PlanRevisedEvent => event.type === "plan_revised" && event.escalation !== undefined)!;
    expect(revised.escalation).toEqual({ ids: ["underutilized"], responses: [{ id: "underutilized", action: "resolved", plan: "four independent lanes", changes: ["added b, c, d, e"] }] });
    expect(revised.trigger.startsWith("## Run health escalation")).toBe(true);
    expect(events.find((event) => event.type === "health_escalation_answered")).toMatchObject({ action: "resolved", valid: true, revision: revised.revision, validation: expect.stringMatching(/^\d+ task\(s\) ready or running after the plan, target \d+ \(added 4\)$/) });
    expect(events.some((event) => event.type === "health_escalation_unanswered")).toBe(false);
    expect(foldEvents(events).health?.escalations?.underutilized).toMatchObject({ status: "resolved", passes: 1 });
  }, 120_000);

  it("records a pass whose plan has no health answer as unanswered", async () => {
    const { outcome, events } = await escalatedRun(() => ({ summary: "nothing about health", finishWhenDone: true }));
    expect(outcome.status).toBe("completed");
    expect(events.find((event) => event.type === "health_escalation_unanswered")).toMatchObject({ id: "underutilized", pass: 1, reason: "the plan has no health answer for it" });
    expect(foldEvents(events).health?.escalations?.underutilized?.status).toBe("unanswered");
  }, 120_000);
});
