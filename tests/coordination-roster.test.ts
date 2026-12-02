import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { Coordinator } from "../src/coordination/coordinator.js";
import { COORDINATION_TOOLS, MESSAGING_TOOLS, startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { buildRoster, formatRoster, mailDirectory } from "../src/coordination/roster.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEventInput, TaskSpec } from "../src/events/types.js";
import { applyEvent, createRunState, foldEvents, type RunState } from "../src/state/run-state.js";
import { describeToolCall } from "../ui/src/lib/activity.js";
import { tempDir } from "./helpers.js";

const T0 = Date.parse("2026-10-18T12:00:00.000Z");
const at = (minutes: number): string => new Date(T0 + minutes * 60_000).toISOString();
const NOW = T0 + 30 * 60_000;

const coordinators: Coordinator[] = [];
const services: CoordinationService[] = [];
const clients: Client[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  for (const service of services.splice(0)) await service.close({ releaseLeases: false });
  for (const coordinator of coordinators.splice(0)) coordinator.close({ releaseLeases: false });
});

function spec(id: string, title: string, ownedPaths: string[], extra: Partial<TaskSpec> = {}): TaskSpec {
  return { id, title, objective: title, ownedPaths, dependsOn: [], definitionOfDone: ["done"], budget: {}, profile: "worker", revision: 1, ...extra };
}

/** A run log whose state is folded live, as the orchestrator does. */
function openRun(path = join(tempDir("roster-"), "events.jsonl")) {
  const existing = readEventsIfAny(path);
  const log = new EventLog(path, existing);
  const state = foldEvents(existing);
  log.subscribe((event) => applyEvent(state, event));
  const add = (input: RunEventInput): void => void log.append(input);
  const coordinator = new Coordinator({ log, events: existing, now: () => NOW, isTask: (id) => Boolean(state.tasks[id]), directory: () => mailDirectory(state) });
  coordinators.push(coordinator);
  return { path, log, state, add, coordinator };
}

function readEventsIfAny(path: string) {
  try {
    return readEvents(path);
  } catch {
    return [];
  }
}

function startWorker(add: (input: RunEventInput) => void, taskId: string, agentId: string, minute: number, runner = ["claude-code", "claude-sonnet-4-5"], extra: { managed?: boolean; parentId?: string } = {}): void {
  add({ type: "task_status", taskId, status: "running", agentId, attempt: Number(agentId.split("-a").at(-1)), ts: at(minute) });
  add({ type: "agent_spawned", agentId, parentId: extra.parentId ?? "orchestrator", role: "worker", backend: runner[0]!, model: runner[1]!, title: taskId, taskId, ts: at(minute), ...(extra.managed ? { managed: true } : {}) });
}

/**
 * api (running, spawned two managed agents), ui (running on codex, holding a claim),
 * api--client (managed, streaming a tool call), api--auth-tests (managed, queued),
 * docs (done 5 minutes ago), later (pending: not listed).
 */
function seed() {
  const run = openRun();
  const { add, coordinator } = run;
  add({ type: "task_created", task: spec("api", "Build the REST API", ["src/api/**"]), ts: at(0) });
  add({ type: "task_created", task: spec("ui", "Build the dashboard", ["ui/**"], { backend: "codex", model: "gpt-5.5" }), ts: at(0) });
  add({ type: "task_created", task: spec("docs", "Write the docs", ["docs/**"]), ts: at(0) });
  add({ type: "task_created", task: spec("later", "Polish", ["src/polish/**"], { dependsOn: ["api"] }), ts: at(0) });
  startWorker(add, "api", "api-a1", 5);
  startWorker(add, "ui", "ui-a1", 18, ["codex", "gpt-5.5"]);
  startWorker(add, "docs", "docs-a1", 2);
  add({ type: "agent_finished", agentId: "docs-a1", status: "done", summary: "Wrote the API and dashboard docs.\nMore detail.", ts: at(25) });
  add({ type: "task_status", taskId: "docs", status: "done", ts: at(25) });
  add({ type: "task_created", task: spec("api--client", "Typed API client", ["src/client/**"], { parent: { taskId: "api", agentId: "api-a1" } }), ts: at(10) });
  add({ type: "task_created", task: spec("api--auth-tests", "Auth tests", ["tests/auth/**"], { parent: { taskId: "api", agentId: "api-a1" }, backend: "claude-code", model: "claude-haiku-4-5" }), ts: at(10) });
  startWorker(add, "api--client", "api--client-a1", 11, ["claude-code", "claude-haiku-4-5"], { managed: true, parentId: "api-a1" });
  add({ type: "task_status", taskId: "api--auth-tests", status: "queued", ts: at(10) });
  add({ type: "tool_call", agentId: "ui-a1", callId: "c1", name: "Bash", input: "pnpm   test --filter ui", ts: at(29) });
  add({ type: "tool_result", agentId: "ui-a1", callId: "c1", ok: true, output: "ok", ts: at(29.5) });
  add({ type: "agent_progress", agentId: "api--client-a1", phase: "tool", tool: "mcp__octoswarm-coordination__send", since: at(29.5), activeAt: at(29.9), ts: at(29.9) });
  coordinator.registerAgent("ui-a1");
  coordinator.claim("ui-a1", "src/shared/types.ts", 600, true);
  return run;
}

function rowOf(state: RunState, caller: string, taskId: string, options = {}) {
  return buildRoster(state, caller, { now: NOW, ...options }).entries.find((entry) => entry.taskId === taskId);
}

describe("roster", () => {
  it("lists active tasks with agent, runner, status, paths, run time and progress, and leaves finished and pending ones out", () => {
    const { state } = seed();
    const view = buildRoster(state, "ui-a1", { now: NOW });
    expect(view.entries.map((entry) => entry.taskId)).toEqual(["ui", "api", "api--client", "api--auth-tests"]);
    expect(view.counts).toEqual({ running: 3, queued: 1 });
    expect(view.planner).toEqual({ status: "idle" });
    expect(rowOf(state, "ui-a1", "ui")).toMatchObject({
      agentId: "ui-a1",
      role: "worker",
      runner: "codex:gpt-5.5",
      status: "running",
      paths: ["ui/**"],
      claims: ["src/shared/types.ts"],
      forSeconds: 12 * 60,
      last: "Bash pnpm test --filter ui (30s ago)",
      mark: "you",
    });
    expect(rowOf(state, "ui-a1", "api--client")).toMatchObject({ role: "managed", runner: "claude-code:claude-haiku-4-5", parentId: "api-a1", last: "writing send input for 30s" });
    expect(rowOf(state, "ui-a1", "api--auth-tests")).toEqual(
      expect.objectContaining({ status: "queued", runner: "claude-code:claude-haiku-4-5", parentId: "api-a1" }),
    );
    expect(rowOf(state, "ui-a1", "api--auth-tests")?.agentId).toBeUndefined();
    expect(rowOf(state, "ui-a1", "api")).toMatchObject({ openChildren: 2 });

    const text = formatRoster(view);
    expect(text.split("\n")[0]).toBe('Roster: 3 running, 1 queued. Planner: idle, reached as "orchestrator".');
    expect(text).toContain('- [you] ui "Build the dashboard" | agent ui-a1 | worker codex:gpt-5.5 | running 12m | owns ui/** | claims src/shared/types.ts | last: Bash pnpm test --filter ui (30s ago)');
    expect(text).toContain('- api--auth-tests "Auth tests" | no agent yet | managed claude-code:claude-haiku-4-5 | queued | parent api-a1 | owns tests/auth/**');
    expect(text).not.toContain("docs");
    expect(text).not.toContain("later");
  });

  it("marks the caller, its parent and its children, and lists them first", () => {
    const { state } = seed();
    const fromApi = buildRoster(state, "api-a1", { now: NOW }).entries;
    expect(fromApi.map((entry) => [entry.taskId, entry.mark])).toEqual([
      ["api", "you"],
      ["api--client", "child"],
      ["api--auth-tests", "child"],
      ["ui", undefined],
    ]);
    const fromChild = buildRoster(state, "api--client-a1", { now: NOW }).entries;
    expect(fromChild.map((entry) => [entry.taskId, entry.mark])).toEqual([
      ["api--client", "you"],
      ["api", "parent"],
      ["ui", undefined],
      ["api--auth-tests", undefined],
    ]);
    expect(buildRoster(state, "planner-r1", { now: NOW }).entries.every((entry) => entry.mark === undefined)).toBe(true);
  });

  it("shows an agent waiting on its managed agents, from the host or an open wait call", () => {
    const { state, add } = seed();
    expect(rowOf(state, "ui-a1", "api", { waiting: (taskId: string) => taskId === "api" })?.status).toBe("waiting on children");
    add({ type: "tool_call", agentId: "api-a1", callId: "w1", name: "mcp__octoswarm-coordination__wait", input: "{}", ts: at(29) });
    const view = buildRoster(state, "ui-a1", { now: NOW });
    expect(view.entries.find((entry) => entry.taskId === "api")?.status).toBe("waiting on children");
    expect(formatRoster(view)).toContain("waiting on children 25m, 2 open children | owns src/api/** | last: wait {} (1m ago)");
    expect(formatRoster(view).split("\n")[0]).toBe('Roster: 2 running, 1 waiting on children, 1 queued. Planner: idle, reached as "orchestrator".');
    add({ type: "agent_spawned", agentId: "planner-r2", parentId: "orchestrator", role: "planner", backend: "claude-code", model: "claude-opus-5-5", title: "Plan revision 2", ts: at(29) });
    expect(formatRoster(buildRoster(state, "ui-a1", { now: NOW }))).toContain('Planner: planning now (planner-r2), reached as "orchestrator".');
  });

  it("filters by words, role, model, status and overlapping paths", () => {
    const { state } = seed();
    const ids = (query: string, options = {}) => buildRoster(state, "ui-a1", { now: NOW, query, ...options }).entries.map((entry) => entry.taskId);
    expect(ids("src/api/routes.ts")).toEqual(["api"]);
    expect(ids("src/shared")).toEqual(["ui"]);
    expect(ids("codex")).toEqual(["ui"]);
    expect(ids("managed queued")).toEqual(["api--auth-tests"]);
    expect(ids("haiku")).toEqual(["api--client", "api--auth-tests"]);
    expect(ids("Typed CLIENT")).toEqual(["api--client"]);
    expect(ids("nothing-like-this")).toEqual([]);
    expect(formatRoster(buildRoster(state, "ui-a1", { now: NOW, query: "nothing-like-this" }))).toContain("No task matches; try a shorter query.");

    expect(ids("docs")).toEqual([]);
    expect(ids("docs", { includeRecent: 10 })).toEqual(["docs"]);
    expect(ids("docs", { includeRecent: 4 })).toEqual([]);
    const recent = buildRoster(state, "ui-a1", { now: NOW, includeRecent: 10 });
    expect(recent.entries.find((entry) => entry.taskId === "docs")).toMatchObject({ status: "done", finishedSecondsAgo: 300, last: "Wrote the API and dashboard docs." });
    expect(formatRoster(recent).split("\n")[0]).toContain("(plus 1 finished in the last 10m)");
  });

  it("caps the rows, says how many were left out, and keeps the caller's own rows in", () => {
    const run = openRun();
    for (let index = 0; index < 60; index++) {
      run.add({ type: "task_created", task: spec(`t${index}`, `Task ${index}`, [`src/t${index}/**`]), ts: at(0) });
      startWorker(run.add, `t${index}`, `t${index}-a1`, 1);
    }
    const view = buildRoster(run.state, "t59-a1", { now: NOW });
    expect(view.entries).toHaveLength(20);
    expect(view).toMatchObject({ total: 60, omitted: 40, limit: 20 });
    expect(view.entries[0]).toMatchObject({ taskId: "t59", mark: "you" });
    const text = formatRoster(view);
    expect(text).toContain("... 40 more not shown (limit 20); narrow with query");
    expect(text.split("\n")).toHaveLength(2 + 20 + 1);
    expect(text.length).toBeLessThan(4_000);
    expect(buildRoster(run.state, "t59-a1", { now: NOW, limit: 5 }).omitted).toBe(55);
    expect(buildRoster(run.state, "t59-a1", { now: NOW, limit: 1_000 })).toMatchObject({ limit: 100, omitted: 0 });
  });

  it("is the same after a crash and resume, and every row's task id reaches the agent it shows", () => {
    const first = seed();
    const before = formatRoster(buildRoster(first.state, "api-a1", { now: NOW }));
    expect(formatRoster(buildRoster(foldEvents(readEvents(first.path)), "api-a1", { now: NOW }))).toBe(before);

    // The process dies; a new session replays the log and resumes.
    const resumed = openRun(first.path);
    const replayed = formatRoster(buildRoster(resumed.state, "api-a1", { now: NOW }));
    expect(replayed).toBe(before);
    resumed.add({ type: "run_resumed", interruptedAgents: ["api-a1", "ui-a1", "api--client-a1"], requeuedTasks: ["api", "ui", "api--client"], ts: at(30) });
    for (const taskId of ["api", "ui", "api--client"]) resumed.add({ type: "task_status", taskId, status: "queued", ts: at(30) });
    startWorker(resumed.add, "api", "api-a2", 30);

    const view = buildRoster(resumed.state, "api-a2", { now: NOW });
    expect(view.counts).toEqual({ running: 1, queued: 3 });
    expect(view.entries.find((entry) => entry.taskId === "api")).toMatchObject({ agentId: "api-a2", status: "running", mark: "you" });
    expect(view.entries.find((entry) => entry.taskId === "ui")).toMatchObject({ agentId: "ui-a1", status: "queued", claims: ["src/shared/types.ts"] });
    expect(view.entries.find((entry) => entry.taskId === "api--client")).toMatchObject({ status: "queued", parentId: "api-a2", mark: "child" });
    expect(view.entries.some((entry) => entry.agentId !== undefined && entry.agentId !== "api-a2" && entry.status === "running")).toBe(false);

    const interrupted = buildRoster(resumed.state, "api-a2", { now: NOW, includeRecent: 5, query: "dashboard" }).entries;
    expect(interrupted.map((entry) => entry.status)).toEqual(["queued"]);

    resumed.coordinator.registerAgent("api-a2");
    for (const entry of view.entries.filter((row) => row.agentId)) {
      const target = resumed.coordinator.resolve("api-a2", entry.taskId);
      expect(target).toMatchObject({ kind: "direct", agentId: entry.agentId });
    }
    expect(formatRoster(buildRoster(foldEvents(readEvents(first.path)), "api-a2", { now: NOW }))).toBe(formatRoster(view));
  });
});

describe("roster over MCP", () => {
  it("is listed with the coordination tools, served when the run provides it, and named in the dashboard", async () => {
    expect(COORDINATION_TOOLS).toContain("roster");
    expect(MESSAGING_TOOLS).not.toContain("roster");
    const { state } = seed();
    const service = await startCoordinationService({ log: new EventLog(join(tempDir("roster-mcp-"), "events.jsonl")), directory: () => mailDirectory(state) });
    services.push(service);
    service.roster = { roster: (callerId, request) => formatRoster(buildRoster(state, callerId, { ...request, now: NOW })) };
    const launch = service.registerAgent("api-a1");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { authorization: `Bearer ${launch.token}` } } }));
    clients.push(client);

    const tools = await client.listTools();
    expect(tools.tools.map((tool) => tool.name)).toContain("roster");
    const result = (await client.callTool({ name: "roster", arguments: { query: "haiku" } })) as CallToolResult;
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    expect(result.isError).not.toBe(true);
    expect(text).toMatch(/^Roster \(matching "haiku"\): 1 running, 1 queued\./);
    expect(text).toContain('- [child] api--client "Typed API client" | agent api--client-a1 | managed claude-code:claude-haiku-4-5 | running 19m | parent api-a1');
    const invalid = (await client.callTool({ name: "roster", arguments: { limit: 0 } })) as CallToolResult;
    expect(invalid.isError).toBe(true);
    expect(describeToolCall("mcp__octoswarm-coordination__roster", "{}")).toBe("Checking who is running");
  });
});
