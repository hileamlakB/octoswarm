import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, type HealthConfig } from "../src/config/config.js";
import type { RunEvent, RunEventInput, RunHealthEvent } from "../src/events/types.js";
import { evaluateHealth, healthNote, RunHealth } from "../src/orchestrator/health.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { applyEvent, createRunState, healthStatusLines, type RunState } from "../src/state/run-state.js";
import { fixturePath, tempDir } from "./helpers.js";

const MIN = 60_000;
const GB = 1024 ** 3;
const T0 = Date.parse("2026-10-20T00:00:00.000Z");
const iso = (minutes: number): string => new Date(T0 + minutes * MIN).toISOString();

function run(mergeMode: "mergeInQueue" | undefined = "mergeInQueue") {
  const state = createRunState();
  let seq = 0;
  const events: RunEvent[] = [];
  const at = (minutes: number, input: RunEventInput): void => {
    const event = { ...input, seq: ++seq, ts: iso(minutes) } as RunEvent;
    applyEvent(state, event);
    events.push(event);
  };
  at(0, { type: "run_started", runId: "r", goal: "g", repo: "/r", baseSha: "0".repeat(40), integrationBranch: "octoswarm/r", budget: {}, ...(mergeMode ? { mergeMode } : {}) });
  let merges = 0;
  return {
    state,
    events,
    at,
    merge(minutes: number, taskId = `t${merges + 1}`) {
      merges++;
      at(minutes, { type: "merge_succeeded", taskId, branch: taskId, branchSha: "f".repeat(40), baseSha: "0".repeat(40), sha: `${merges}`.padStart(40, "0"), files: [], commits: 1 });
    },
    promotion(minutes: number, passed: boolean) {
      at(minutes, { type: "integration_gate_started", sha: `p${minutes}`, merges, reason: "merges", gates: [] });
      at(minutes, { type: "integration_gate_result", sha: `p${minutes}`, merges, reason: "merges", passed, durationMs: 20 * MIN, ...(passed ? {} : { gate: "command: test", detail: "x" }) });
    },
    reap(minutes: number, taskId: string, name = "godot", reason: "memory" | "timeout" = "memory") {
      at(minutes, { type: "process_reaped", owner: `${taskId}-a1`, agentId: `${taskId}-a1`, taskId, kind: "heavy", name, reason, bytes: 8 * GB, durationMs: MIN, pressure: "none", message: "", processes: 1, forced: 0, survivors: 0 });
    },
    status(minutes: number, heavyWaiting: number, gatesWaiting = 0, level: "ok" | "soft" = "ok") {
      at(minutes, { type: "resource_status", level, source: "host", memory: { usedBytes: 40 * GB, limitBytes: 57 * GB }, cpu: { cores: 30, load1: 10 }, pids: {}, runningAgents: 10, queuedTasks: 0, queuedSpawns: 0, heavy: { running: 4, waiting: heavyWaiting }, gates: { running: 0, waiting: gatesWaiting, limit: 2, auto: false } });
    },
    worker(minutes: number, agentId: string, taskId?: string) {
      at(minutes, { type: "agent_spawned", agentId, role: "worker", backend: "claude-code", model: "m", title: agentId, ...(taskId ? { taskId } : {}) });
    },
    finish(minutes: number, agentId: string) {
      at(minutes, { type: "agent_finished", agentId, status: "done" });
    },
  };
}

const spec = (id: string, dependsOn: string[] = []) => ({ id, title: id, objective: "", ownedPaths: [], dependsOn, definitionOfDone: [], budget: {}, profile: "worker", revision: 1 });

/** `peak` workers ran from 0 to 20 min, then only lane-a1 (task "lane") with 9 pending tasks waiting on it; 160 GB free, a $100 cap. */
function idle(peak = 8) {
  const r = run();
  r.at(0, { type: "plan_revised", revision: 1, trigger: "", agentId: "planner-1", summary: "", added: [], cancelled: [], goalComplete: false, run: { maxCostUsd: 100 } });
  r.at(0, { type: "resource_status", level: "ok", source: "cgroup", memory: { usedBytes: 40 * GB, limitBytes: 200 * GB }, cpu: { cores: 64, load1: 2 }, pids: {}, runningAgents: 1, queuedTasks: 0, queuedSpawns: 0 });
  r.at(0, { type: "task_created", task: spec("lane") });
  const pending = Array.from({ length: 9 }, (_, index) => `after-${index + 1}`);
  for (const id of pending) r.at(0, { type: "task_created", task: spec(id, ["lane"]) });
  r.at(0, { type: "task_status", taskId: "lane", status: "running" });
  r.worker(0, "lane-a1", "lane");
  for (let index = 2; index <= peak; index++) r.worker(0, `w${index}`);
  for (let index = 2; index <= peak; index++) r.finish(20, `w${index}`);
  return { ...r, pending };
}

const config = (overrides: Partial<HealthConfig> = {}): HealthConfig => ({ ...DEFAULT_CONFIG.health, ...overrides });
const found = (state: RunState, minutes: number, overrides: Partial<HealthConfig> = {}) => Object.fromEntries(evaluateHealth(state, config(overrides), T0 + minutes * MIN).map((finding) => [finding.id, finding.severity]));

describe("health detectors", () => {
  it("main_stuck: the base branch has not moved for mainStuckMinutes while merges wait", () => {
    const r = run();
    r.merge(10);
    expect(found(r.state, 129).main_stuck).toBeUndefined();
    expect(found(r.state, 130).main_stuck).toBe("warn");
    expect(found(r.state, 250).main_stuck).toBe("critical");
    expect(evaluateHealth(r.state, config(), T0 + 130 * MIN)[0]!.reason).toMatch(/has not moved for 2\.0 h while 1 merge\(s\) wait/);
    expect(found(run(undefined).state, 600).main_stuck).toBeUndefined();
  });

  it("red_streak: redStreak promotions in a row failed", () => {
    const r = run();
    r.merge(1);
    r.promotion(2, false);
    expect(found(r.state, 3).red_streak).toBeUndefined();
    r.promotion(4, false);
    expect(found(r.state, 5).red_streak).toBe("warn");
    r.promotion(6, false);
    r.promotion(8, false);
    expect(found(r.state, 9).red_streak).toBe("critical");
    r.promotion(10, true);
    expect(found(r.state, 11).red_streak).toBeUndefined();
  });

  it("admission_paused: paused for most of admissionPausedMinutes", () => {
    const r = run();
    r.at(0, { type: "resource_admission", level: "soft", previous: "ok", paused: true, reason: "memory" });
    expect(found(r.state, 26).admission_paused).toBeUndefined();
    expect(found(r.state, 27).admission_paused).toBe("warn");
    expect(found(r.state, 54).admission_paused).toBe("critical");
    r.at(60, { type: "resource_admission", level: "ok", previous: "soft", paused: false, reason: "memory" });
    expect(found(r.state, 75).admission_paused).toBeUndefined();
  });

  it("reap_rate: runaways stopped in the last hour", () => {
    const r = run();
    for (let index = 0; index < 10; index++) r.reap(index * 5, `task${index}`);
    expect(found(r.state, 50).reap_rate).toBe("warn");
    for (let index = 10; index < 22; index++) r.reap(40 + index, `task${index}`);
    expect(found(r.state, 62).reap_rate).toBe("critical");
    expect(found(r.state, 200).reap_rate).toBeUndefined();
  });

  it("repeat_reaps: the same command of a live task stopped repeatReaps times", () => {
    const r = run();
    r.at(0, { type: "task_created", task: { id: "a", title: "a", objective: "", ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 } });
    r.reap(1, "a");
    expect(found(r.state, 2)["repeat_reaps:a:godot"]).toBeUndefined();
    r.reap(3, "a", "godot", "timeout");
    expect(found(r.state, 4)["repeat_reaps:a:godot"]).toBe("warn");
    r.reap(5, "a");
    r.reap(7, "a");
    expect(found(r.state, 8)["repeat_reaps:a:godot"]).toBe("critical");
    expect(evaluateHealth(r.state, config(), T0 + 8 * MIN)[0]!.reason).toBe("godot in a was stopped 4 times (last: memory, peak 8.0 GB)");
    expect(found(r.state, 8 + 121)["repeat_reaps:a:godot"]).toBeUndefined();
    r.at(9, { type: "task_status", taskId: "a", status: "failed" });
    expect(found(r.state, 10)["repeat_reaps:a:godot"]).toBeUndefined();
    expect(r.state.resources?.taskReaps).toEqual({ a: 4 });
  });

  it("planner_failing: planning passes in a row failed or timed out", () => {
    const r = run();
    for (const [index, status] of (["done", "failed", "failed"] as const).entries()) {
      r.at(index * 10, { type: "agent_spawned", agentId: `planner-${index}`, role: "planner", backend: "claude-code", model: "m", title: "plan" });
      r.at(index * 10 + 5, { type: "agent_finished", agentId: `planner-${index}`, status, ...(status === "failed" ? { summary: "Timed out after 30 min" } : {}) });
      if (index === 1) expect(found(r.state, 16).planner_failing).toBeUndefined();
    }
    expect(found(r.state, 26).planner_failing).toBe("warn");
    expect(evaluateHealth(r.state, config(), T0 + 26 * MIN).find((finding) => finding.detector === "planner_failing")!.reason).toContain("Timed out after 30 min");
  });

  it("heavy_starved: a heavy backlog, merge checks or a promotion waiting starvedMinutes for slots", () => {
    const backlog = run();
    backlog.status(0, 20);
    backlog.status(29, 20);
    expect(found(backlog.state, 29).heavy_starved).toBeUndefined();
    backlog.status(30, 20);
    expect(found(backlog.state, 30).heavy_starved).toBe("warn");
    expect(found(backlog.state, 60).heavy_starved).toBe("critical");
    backlog.status(61, 0);
    expect(found(backlog.state, 61).heavy_starved).toBeUndefined();

    const checks = run();
    checks.status(0, 0, 3);
    checks.status(31, 0, 3);
    expect(evaluateHealth(checks.state, config(), T0 + 31 * MIN).find((finding) => finding.detector === "heavy_starved")!.reason).toBe("merge checks have waited 31 min for a heavy slot (3 waiting)");

    const promotion = run();
    promotion.merge(0);
    promotion.at(40, { type: "promotion_starved", phase: "paused", gate: "promotion", name: "promotion check", waitedMs: 40 * MIN, usedBytes: 50 * GB, softBytes: 48 * GB, limitBytes: 57 * GB, estimateBytes: 8 * GB, agentCommandsRunning: 4, agentCommandsWaiting: 9 });
    expect(found(promotion.state, 40).heavy_starved).toBe("warn");
  });

  it("underutilized: few workers for underutilizedMinutes while memory is free and work waits behind one task", () => {
    const r = idle();
    expect(found(r.state, 49).underutilized).toBeUndefined();
    expect(found(r.state, 50).underutilized).toBe("warn");
    expect(found(r.state, 80).underutilized).toBe("critical");
    const finding = evaluateHealth(r.state, config(), T0 + 50 * MIN).find((item) => item.detector === "underutilized")!;
    expect(finding.since).toBe(iso(20));
    expect(finding.reason).toBe(
      "only 1 worker(s) running for 30 min (fewer than 4; up to 8 in the last day); 160.0 GB memory free, load 2.0 on 64 cores; 9 pending task(s) wait on 1 running task(s) (lane); $100 of $100 budget left, almost no spend in the last hour",
    );
    expect(found(r.state, 80, { underutilizedMinutes: 0 }).underutilized).toBeUndefined();
  });

  it("underutilized: not while memory, admission or heavy slots hold the run back", () => {
    const soft = idle();
    soft.status(60, 0, 0, "soft");
    expect(found(soft.state, 80).underutilized).toBeUndefined();
    const paused = idle();
    paused.at(60, { type: "resource_admission", level: "ok", previous: "ok", paused: true, reason: "disk" });
    expect(found(paused.state, 80).underutilized).toBeUndefined();
    const starved = idle();
    starved.status(20, 20);
    starved.status(80, 20);
    expect(found(starved.state, 80)).toEqual({ heavy_starved: "critical" });
  });

  it("underutilized: not while the run winds down, waits for the user, runs solo or ran no worker for a day", () => {
    const finishing = idle();
    finishing.at(30, { type: "plan_revised", revision: 2, trigger: "", agentId: "planner-2", summary: "", tasks: [], added: [], cancelled: finishing.pending, goalComplete: false, finishWhenDone: true });
    expect(found(finishing.state, 80).underutilized).toBeUndefined();
    const waiting = idle();
    waiting.at(30, { type: "plan_revised", revision: 2, trigger: "", agentId: "planner-2", summary: "", added: [], cancelled: [], goalComplete: false, waitForUser: true });
    expect(found(waiting.state, 80).underutilized).toBeUndefined();
    const tail = idle();
    tail.at(25, { type: "usage", agentId: "lane-a1", model: "m", usage: { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 }, costUsd: 96 });
    expect(found(tail.state, 80).underutilized).toBeUndefined();
    const solo = idle();
    solo.state.settings.solo = true;
    expect(found(solo.state, 80).underutilized).toBeUndefined();
    const fresh = run();
    fresh.status(0, 0);
    expect(found(fresh.state, 120).underutilized).toBeUndefined();
    const gone = idle();
    gone.finish(30, "lane-a1");
    expect(found(gone.state, 31 + 24 * 60).underutilized).toBeUndefined();
  });

  it("underutilized: the threshold is a quarter of the worker limit, or of the day's peak when lower, and at most half of it", () => {
    const r = idle(32);
    for (let index = 1; index <= 6; index++) r.worker(21, `more-${index}`);
    const reason = (limits: { workerLimit?: number }) => evaluateHealth(r.state, config(), T0 + 60 * MIN, limits).find((item) => item.detector === "underutilized")?.reason;
    expect(reason({ workerLimit: 30 })).toMatch(/^only 7 worker\(s\) running for 40 min \(fewer than 8; worker limit 30\)/);
    expect(reason({ workerLimit: 1000 })).toMatch(/^only 7 worker\(s\) running for 40 min \(fewer than 8; up to 32 in the last day, worker limit 1000\)/);
    expect(reason({ workerLimit: 12 })).toBeUndefined();
    r.worker(22, "more-7");
    expect(reason({ workerLimit: 30 })).toBeUndefined();
    expect(found(idle(8).state, 80).underutilized).toBe("critical");
    expect(evaluateHealth(idle(8).state, config(), T0 + 80 * MIN, { workerLimit: 2 })).toEqual([]);
  });

  it("underutilized: busy blips under 10 minutes do not reset the clock, longer stretches do", () => {
    const r = idle();
    for (let index = 1; index <= 4; index++) r.worker(40, `blip-${index}`);
    for (let index = 1; index <= 4; index++) r.finish(45, `blip-${index}`);
    expect(found(r.state, 50).underutilized).toBe("warn");
    for (let index = 1; index <= 4; index++) r.worker(60, `busy-${index}`);
    for (let index = 1; index <= 4; index++) r.finish(75, `busy-${index}`);
    expect(found(r.state, 104).underutilized).toBeUndefined();
    expect(found(r.state, 105).underutilized).toBe("warn");
  });

  it("are off with health.enabled false or a detector's threshold at 0", () => {
    const r = run();
    r.merge(0);
    expect(found(r.state, 600, { enabled: false })).toEqual({});
    expect(found(r.state, 600, { mainStuckMinutes: 0 }).main_stuck).toBeUndefined();
  });
});

describe("RunHealth", () => {
  function watched(overrides: Partial<HealthConfig> = {}) {
    const r = run();
    let now = T0;
    const triggers: string[] = [];
    const logged: RunHealthEvent[] = [];
    const health = new RunHealth(
      r.state,
      {
        append: (input: RunEventInput) => {
          r.at((now - T0) / MIN, input);
          logged.push(r.events.at(-1) as RunHealthEvent);
        },
      },
      config(overrides),
      { trigger: (text) => void triggers.push(text), now: () => now },
    );
    return { ...r, health, triggers, logged, tick: (minutes: number) => ((now = T0 + minutes * MIN), health.check()) };
  }

  it("logs findings as they open, worsen and clear (after 10 min absent), and shows them in status", () => {
    const w = watched();
    w.merge(0);
    w.tick(119);
    expect(w.logged).toHaveLength(0);
    w.tick(120);
    expect(w.logged.map((event) => event.severity)).toEqual(["warn"]);
    expect(healthStatusLines(w.state)[0]).toBe("  health: 1 open");
    expect(healthStatusLines(w.state)[1]).toMatch(/^ {4}warn main_stuck: the base branch has not moved for 2\.0 h/);
    expect(runEventLines(w.logged[0]!)[0]).toMatchObject({ level: "warn", text: expect.stringContaining("health main_stuck: warn") });
    w.tick(240);
    expect(w.logged.map((event) => event.severity)).toEqual(["warn", "critical"]);
    w.promotion(241, true);
    w.tick(242);
    w.tick(250);
    expect(w.logged).toHaveLength(2);
    w.tick(252);
    expect(w.logged.map((event) => event.severity)).toEqual(["warn", "critical", "ok"]);
    expect(healthStatusLines(w.state)).toEqual(["  health: ok"]);
  });

  it("wakes the planner for a new critical finding at once, then at most every feedbackMinutes", () => {
    const w = watched({ feedbackMinutes: 60 });
    w.merge(0);
    w.tick(120);
    expect(w.triggers).toHaveLength(0);
    w.tick(240);
    expect(w.triggers).toHaveLength(1);
    expect(w.triggers[0]).toMatch(/^Run health is critical:\n- the base branch has not moved/);
    w.tick(250);
    w.tick(299);
    expect(w.triggers).toHaveLength(1);
    w.tick(300);
    expect(w.triggers).toHaveLength(2);
    expect(healthNote(w.state)).toMatch(/CRITICAL: the base branch has not moved .* Get a promotion green/);
  });

  it("holds underutilized until well above the threshold, and logs its current reason every feedbackMinutes", () => {
    const r = idle();
    let now = T0;
    const logged: RunHealthEvent[] = [];
    const health = new RunHealth(
      r.state,
      {
        append: (input: RunEventInput) => {
          r.at((now - T0) / MIN, input);
          logged.push(r.events.at(-1) as RunHealthEvent);
        },
      },
      config(),
      { trigger: () => undefined, now: () => now },
    );
    const tick = (minutes: number): void => void ((now = T0 + minutes * MIN), health.check());
    tick(50);
    for (let index = 1; index <= 3; index++) r.worker(55, `more-${index}`);
    tick(60);
    tick(80);
    tick(139);
    tick(140);
    expect(logged.map((event) => event.severity)).toEqual(["warn", "critical", "critical"]);
    expect(logged[2]!.reason).toMatch(/^only 4 worker\(s\) running for 2\.0 h \(fewer than 4/);
    expect(logged[2]!.since).toBe(iso(20));
    for (let index = 4; index <= 5; index++) r.worker(141, `more-${index}`);
    tick(142);
    tick(151);
    expect(logged).toHaveLength(3);
    tick(152);
    expect(logged.at(-1)!.severity).toBe("ok");
  });

  it("runs the notify command with the finding when its severity qualifies", async () => {
    const out = `${tempDir("octo-health-")}/notified.json`;
    const w = watched({ notify: { command: `cat > ${out}`, minSeverity: "critical" } });
    w.merge(0);
    w.tick(120);
    w.tick(240);
    for (let index = 0; index < 50 && !readable(out); index++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ runId: "r", detector: "main_stuck", severity: "critical" });
  });
});

function readable(path: string): boolean {
  try {
    return readFileSync(path, "utf8").endsWith("}");
  } catch {
    return false;
  }
}

describe("health config", () => {
  it("has defaults, a boolean shorthand, and validates notify", () => {
    expect(DEFAULT_CONFIG.health).toEqual({
      enabled: true,
      mainStuckMinutes: 120,
      redStreak: 2,
      admissionPausedMinutes: 30,
      reapsPerHour: 10,
      repeatReaps: 2,
      plannerFailures: 2,
      starvedMinutes: 30,
      heavyBacklog: 16,
      underutilizedMinutes: 30,
      underutilizedShare: 0.25,
      underutilizedAgents: 4,
      feedbackMinutes: 60,
      requestOpenHours: 24,
      escalation: { enabled: true, afterMinutes: 45, repeatMinutes: 60, maxPasses: 3 },
    });
    expect(mergeConfig(DEFAULT_CONFIG, { health: { underutilizedMinutes: 45, underutilizedShare: 0.5, underutilizedAgents: 6 } }).health).toMatchObject({ underutilizedMinutes: 45, underutilizedShare: 0.5, underutilizedAgents: 6 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { underutilizedShare: 0 } })).toThrow(/underutilizedShare/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { underutilizedShare: 1.5 } })).toThrow(/underutilizedShare/);
    expect(mergeConfig(DEFAULT_CONFIG, { health: false }).health.enabled).toBe(false);
    expect(mergeConfig(DEFAULT_CONFIG, { health: { mainStuckMinutes: 60, notify: { webhook: "https://hooks.example/x" } } }).health).toMatchObject({ mainStuckMinutes: 60, notify: { webhook: "https://hooks.example/x", minSeverity: "critical" } });
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { notify: {} } })).toThrow(/needs a command or a webhook/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { notify: { webhook: "ftp://x" } } })).toThrow(/http/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { notify: { command: "x", minSeverity: "info" } } })).toThrow(/minSeverity/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { health: { stuckMinutes: 5 } })).toThrow(/not a setting/);
  });
});

/** Replays a fixture through RunHealth one look a minute with the default thresholds; `sample` sees the state after each look. */
function replay(fixture: string, sample?: (state: RunState, now: number) => void) {
  const state = createRunState();
  const fired: RunHealthEvent[] = [];
  let now = 0;
  let seq = 1e9;
  let wakes = 0;
  const health = new RunHealth(
    state,
    {
      append: (input: RunEventInput) => {
        const event = { ...input, seq: seq++, ts: new Date(now).toISOString() } as RunEvent;
        applyEvent(state, event);
        fired.push(event as RunHealthEvent);
      },
    },
    DEFAULT_CONFIG.health,
    { trigger: () => void wakes++, now: () => now },
  );
  let next = 0;
  for (const line of gunzipSync(readFileSync(fixturePath(fixture))).toString("utf8").split("\n")) {
    if (!line) continue;
    const event = JSON.parse(line) as RunEvent;
    if (event.type === "run_health") continue;
    const ts = Date.parse(event.ts);
    if (next === 0) next = ts;
    for (; next <= ts; next += MIN) {
      now = next;
      health.check();
      sample?.(state, now);
    }
    applyEvent(state, event);
  }
  return { fired, wakes, state };
}

/**
 * A real ~33 h run (task, agent and test names removed; only what health reads kept) whose base
 * branch did not move for over a day while merges piled up, admission stayed paused, the planner
 * timed out, and the same heavy commands were stopped again and again. Replayed one look a minute
 * with the default thresholds, each detector fires at these times.
 */
describe("health replay of a real stuck run", () => {
  it("fires each detector at the expected times, and wakes the planner a bounded number of times", () => {
    const { fired, wakes } = replay("health-replay.jsonl.gz");
    const first = (from = ""): Record<string, string> => {
      const firsts: Record<string, string> = {};
      for (const event of fired) {
        const key = `${event.detector} ${event.severity}`;
        if (event.severity !== "ok" && event.ts >= from && !firsts[key]) firsts[key] = event.ts.slice(0, 16);
      }
      return firsts;
    };
    expect(first()).toEqual({
      "heavy_starved warn": "2026-10-19T04:53",
      "heavy_starved critical": "2026-10-19T05:23",
      "planner_failing warn": "2026-10-19T08:48",
      "admission_paused warn": "2026-10-19T13:39",
      "admission_paused critical": "2026-10-19T14:06",
      "main_stuck critical": "2026-10-20T03:32",
      "red_streak warn": "2026-10-20T04:45",
      "red_streak critical": "2026-10-20T08:14",
      "repeat_reaps warn": "2026-10-20T08:28",
      "repeat_reaps critical": "2026-10-20T08:51",
      "reap_rate warn": "2026-10-20T08:44",
      "reap_rate critical": "2026-10-20T09:11",
      // A failed integration left the run draining from 19:32 with no worker while run_finished came only
      // at 20:45; a live run does not look while it stops, the replay does.
      "underutilized warn": "2026-10-19T20:07",
      "underutilized critical": "2026-10-19T20:37",
    });
    // The night the base branch stood still: from the main_stuck alarm on.
    expect(first("2026-10-20T03:32")).toMatchObject({
      "admission_paused warn": "2026-10-20T04:52",
      "admission_paused critical": "2026-10-20T05:19",
      "heavy_starved warn": "2026-10-20T04:55",
      "heavy_starved critical": "2026-10-20T05:25",
      "planner_failing warn": "2026-10-20T05:46",
    });
    expect(fired.find((event) => event.detector === "main_stuck")!.reason).toMatch(/has not moved for 25\.4 h while 202 merge\(s\) wait/);
    expect(new Set(fired.filter((event) => event.detector === "repeat_reaps").map((event) => event.id)).size).toBe(11);
    expect(fired).toHaveLength(67);
    expect(wakes).toBe(34);
  });
});

/**
 * The same run on through the next evening (names removed the same way). After a failed integration it
 * drained with no worker; the next day it ran a handful of workers for hours, all other tasks waiting on
 * one integration, with memory and budget left, until the planner widened the plan at 20:30.
 */
describe("health replay of a real underused run", () => {
  it("fires underutilized only while few workers ran with resources free, and not while busy or after the recovery", () => {
    const seen: { ts: string; workers: number }[] = [];
    const { fired } = replay("health-replay-idle.jsonl.gz", (state, now) => {
      if (!evaluateHealth(state, DEFAULT_CONFIG.health, now).some((finding) => finding.detector === "underutilized")) return;
      seen.push({ ts: new Date(now).toISOString().slice(0, 16), workers: Object.values(state.agents).filter((agent) => agent.role === "worker" && !agent.finishedAt).length });
    });
    const idle = fired.filter((event) => event.detector === "underutilized");
    expect(idle.map((event) => [event.ts.slice(0, 16), event.severity, event.since?.slice(0, 16)])).toEqual([
      ["2026-10-19T20:07", "warn", "2026-10-19T19:36"],
      ["2026-10-19T20:37", "critical", "2026-10-19T19:36"],
      ["2026-10-19T21:04", "ok", undefined],
      ["2026-10-20T15:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T16:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T17:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T18:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T19:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T20:04", "critical", "2026-10-20T12:50"],
      ["2026-10-20T20:42", "ok", undefined],
    ]);
    expect(idle[8]!.reason).toMatch(/^only 1 worker\(s\) running for 7\.2 h \(fewer than 17; up to 66 in the last day\); admission limit 4; 199\.5 GB memory free/);
    expect(idle[8]!.reason).toMatch(/9 pending task\(s\) wait on 1 running task\(s\) \(task-\d+\); \$1,236 of \$5,000 budget left, burn about \$28\/h over the last hour, at this pace the budget lasts 44\.0 h$/);
    // Seen only in those two episodes (the first from 20:07, the second from 15:03 when the plan dropped its
    // concurrency choice and the threshold rose), never with 17 or more workers running.
    expect(seen.filter(({ ts }) => !(ts >= "2026-10-19T20:07" && ts < "2026-10-19T20:54") && !(ts >= "2026-10-20T15:03" && ts < "2026-10-20T20:32"))).toEqual([]);
    expect(Math.max(...seen.map(({ workers }) => workers))).toBeLessThan(17);
  });
});
