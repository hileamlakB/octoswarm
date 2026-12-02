import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, parseRoleFlag } from "../src/config/config.js";
import { parseDotenv, resolveEnv } from "../src/config/env.js";
import { EventLog, EventLogUnreadableError, readEvents } from "../src/events/log.js";
import type { TaskSpec, TaskStatus } from "../src/events/types.js";
import { findCycle, readyTasks, stuckTasks, topoOrder, PlanCycleError } from "../src/plan/dag.js";
import { PlanParseError, extractJson, parsePlanOutput } from "../src/plan/plan-output.js";
import { assertTransition, canTransition, isSettled, TaskTransitionError } from "../src/state/task-machine.js";
import { tempDir } from "./helpers.js";

function spec(id: string, dependsOn: string[] = []): TaskSpec {
  return { id, title: id, objective: id, ownedPaths: [], dependsOn, definitionOfDone: [], budget: { maxMinutes: 10 }, profile: "worker", revision: 1 };
}

function tasks(entries: [string, TaskStatus, string[]?][]) {
  return entries.map(([id, status, deps]) => ({ spec: spec(id, deps ?? []), status }));
}

describe("task state machine", () => {
  it("allows the happy path and retries", () => {
    const path: TaskStatus[] = ["pending", "queued", "running", "gating", "merging", "done"];
    for (let i = 0; i < path.length - 1; i++) expect(canTransition(path[i] as TaskStatus, path[i + 1] as TaskStatus)).toBe(true);
    expect(canTransition("running", "queued")).toBe(true);
    expect(canTransition("failed", "queued")).toBe(true);
  });

  it("rejects illegal transitions", () => {
    expect(() => assertTransition("t1", "done", "running")).toThrow(TaskTransitionError);
    expect(() => assertTransition("t1", "pending", "merging")).toThrow(/pending -> merging/);
  });

  it("knows which states need no more scheduling", () => {
    expect(isSettled("done")).toBe(true);
    expect(isSettled("blocked")).toBe(true);
    expect(isSettled("running")).toBe(false);
  });
});

describe("DAG scheduling", () => {
  it("returns tasks whose dependencies are done", () => {
    const ready = readyTasks(tasks([["a", "done"], ["b", "pending", ["a"]], ["c", "pending", ["b"]], ["d", "queued"]]));
    expect(ready.map((task) => task.spec.id)).toEqual(["b", "d"]);
  });

  it("finds tasks stuck behind failed, blocked or missing dependencies", () => {
    const stuck = stuckTasks(tasks([["a", "failed"], ["b", "pending", ["a"]], ["c", "pending", ["b"]], ["d", "pending", ["ghost"]], ["e", "pending"]]));
    expect(stuck.map((task) => task.spec.id)).toEqual(["b", "c", "d"]);
  });

  it("detects cycles and orders topologically", () => {
    expect(findCycle([spec("a", ["c"]), spec("b", ["a"]), spec("c", ["b"])])).toEqual(["a", "c", "b", "a"]);
    expect(() => topoOrder([spec("a", ["b"]), spec("b", ["a"])])).toThrow(PlanCycleError);
    expect(topoOrder([spec("c", ["b"]), spec("b", ["a"]), spec("a")]).map((item) => item.id)).toEqual(["a", "b", "c"]);
  });
});

describe("planner output", () => {
  const context = { revision: 2, existingTaskIds: new Set(["base"]), profiles: new Set(["planner", "worker", "fast"]) };

  it("parses the last fenced JSON block and applies defaults", () => {
    const text = 'Rationale.\n```json\n{"bad": true\n```\nFinal:\n```json\n{"summary":"s","tasks":[{"id":"api","title":"API","objective":"Build it","dependsOn":["base"],"profile":"fast"}],"decisions":["use sqlite"]}\n```';
    const plan = parsePlanOutput(text, context);
    expect(plan.tasks[0]).toMatchObject({ id: "api", profile: "fast", budget: {}, revision: 2, dependsOn: ["base"] });
    expect(plan.decisions).toEqual(["use sqlite"]);
    expect(plan.goalComplete).toBe(false);
  });

  it("rejects frozen ids, unknown deps, cycles and planner profile", () => {
    const parse = (tasksJson: string) => () => parsePlanOutput(`{"tasks":${tasksJson}}`, context);
    expect(parse('[{"id":"base","title":"x","objective":"x"}]')).toThrow(/frozen/);
    expect(parse('[{"id":"a","title":"x","objective":"x","dependsOn":["nope"]}]')).toThrow(/unknown task nope/);
    expect(parse('[{"id":"a","title":"x","objective":"x","dependsOn":["b"]},{"id":"b","title":"x","objective":"x","dependsOn":["a"]}]')).toThrow(/cycle/);
    expect(parse('[{"id":"a","title":"x","objective":"x","profile":"planner"}]')).toThrow(PlanParseError);
    expect(parse('[{"id":"Bad Id","title":"x","objective":"x"}]')).toThrow(/slug/);
  });

  it("extracts bare JSON", () => {
    expect(extractJson('here {"a":1} done')).toBe('{"a":1}');
    expect(() => extractJson("no json")).toThrow(PlanParseError);
  });
});

describe("config and env", () => {
  it("merges a partial config over defaults and validates", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      roles: { worker: { backend: "codex", model: "gpt-6-sol" }, cheap: { backend: "claude-code", model: "claude-haiku-5-5" } },
      concurrency: 2,
      budget: { maxCostUsd: 5 },
      gates: [{ type: "command", run: "npm test" }],
    });
    expect(config.roles.worker.backend).toBe("codex");
    expect(config.roles.planner.model).toBe("gpt-6-astra");
    expect(config.roles.cheap?.model).toBe("claude-haiku-5-5");
    expect(config.budget).toMatchObject({ maxCostUsd: 5 });
    expect(DEFAULT_CONFIG.budget).toEqual({ stopGraceMinutes: 10 });
    expect(config.gates[0]).toEqual({ type: "command", run: "npm test", timeoutMinutes: undefined });
    expect(() => mergeConfig(DEFAULT_CONFIG, { concurrency: 0 })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { gates: [{ type: "magic" }] })).toThrow(/unknown type/);
  });

  it("parses backend:model flags", () => {
    expect(parseRoleFlag("codex:gpt-6-astra")).toEqual({ backend: "codex", model: "gpt-6-astra" });
    expect(() => parseRoleFlag("codex")).toThrow(ConfigError);
  });

  it("parses .env files and maps aliases without overriding explicit values", () => {
    const dotenv = parseDotenv('# c\nexport ANTHROPIC_KEY="sk-a"\nOPENAI_KEY=sk-o # trailing\nEMPTY=\n');
    expect(dotenv).toEqual({ ANTHROPIC_KEY: "sk-a", OPENAI_KEY: "sk-o", EMPTY: "" });
    const { env, aliased } = resolveEnv({ OPENAI_API_KEY: "explicit" }, dotenv, DEFAULT_CONFIG.env.aliases);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-a");
    expect(env.OPENAI_API_KEY).toBe("explicit");
    expect(env.CODEX_API_KEY).toBe("sk-o");
    expect(aliased.sort()).toEqual(["ANTHROPIC_API_KEY", "CODEX_API_KEY"]);
  });
});

describe("event log", () => {
  it("assigns sequence numbers, notifies subscribers and round-trips", () => {
    const path = join(tempDir("octo-log-"), "events.jsonl");
    const log = new EventLog(path);
    const seen: number[] = [];
    log.subscribe((event) => seen.push(event.seq));
    log.append({ type: "agent_activity", agentId: "a", activity: "x" });
    log.append({ type: "agent_activity", agentId: "a", activity: "y" });
    expect(seen).toEqual([1, 2]);
    const events = readEvents(path);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
    const reopened = new EventLog(path, events);
    expect(reopened.append({ type: "agent_activity", agentId: "a", activity: "z" }).seq).toBe(3);
  });

  it("tolerates a truncated final line and skips damage in the middle, but never reads garbage as empty", () => {
    const path = join(tempDir("octo-log-"), "events.jsonl");
    writeFileSync(path, '{"seq":1,"ts":"t","type":"agent_activity","agentId":"a","activity":"x"}\n');
    appendFileSync(path, '{"seq":2,"ts":"t","ty');
    expect(readEvents(path)).toHaveLength(1);
    writeFileSync(path, 'garbage\n{"seq":1}\n{"seq":2}\n');
    expect(readEvents(path).map((event) => event.seq)).toEqual([1, 2]);
    expect(readFileSync(path, "utf8")).toContain("garbage");
    writeFileSync(path, "garbage\nmore garbage\n");
    expect(() => readEvents(path)).toThrow(EventLogUnreadableError);
  });
});
