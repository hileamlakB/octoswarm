import { appendFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { get as httpGet, request as httpRequest, type IncomingMessage } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { inboxDir } from "../src/answers/inbox.js";
import { EventLog } from "../src/events/log.js";
import type { RunEventInput, TaskSpec } from "../src/events/types.js";
import { ProjectCatalog, discoverProjects, projectKind } from "../src/projects/catalog.js";
import { checkGroup, checkGroups, readChecksFile } from "../src/projects/checks.js";
import { driverLogLine, runEventLines, transcriptLines } from "../src/projects/log-lines.js";
import { LOOP_STALE_MS, isLoopFolder, loopStatus, parseLogLine, parseProgress, readLoop } from "../src/projects/loop.js";
import { addProject, readRegistry, registerQuietly, removeProject } from "../src/projects/registry.js";
import { parseDockerBytes } from "../src/projects/resources.js";
import { RunCache, runProjectStatus } from "../src/projects/run-cache.js";
import { compareProjects, weakestGroup, type Overview, type ProjectDetail } from "../src/projects/types.js";
import type { LogLine } from "../src/projects/log-lines.js";
import { TrackerServer } from "../src/server/server.js";
import { createRunState } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { tempDir as sharedTempDir } from "./helpers.js";

const TS = "2026-10-18T10:00:00.000Z";

function tempDir(prefix: string): string {
  return sharedTempDir(`octo-projects-${prefix}-`);
}

const spec = (id: string): TaskSpec => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: ["exists"], budget: {}, profile: "worker", revision: 1 });

/** An Octoswarm run folder in `project`; `lock` makes it live (this process holds the lock). */
function writeRun(project: string, runId: string, inputs: RunEventInput[], options: { lock?: boolean } = {}): string {
  const dir = join(project, ".octoswarm", "runs", runId);
  mkdirSync(dir, { recursive: true });
  const log = new EventLog(runPaths(dir).events);
  for (const input of inputs) log.append({ ...input, ts: TS });
  if (options.lock) writeFileSync(runPaths(dir).lock, String(process.pid));
  return dir;
}

function started(runId: string, project: string): RunEventInput[] {
  return [
    { type: "run_started", runId, goal: `Goal of ${runId}`, repo: project, baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 2, budget: {} },
    { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
    { type: "plan_revised", revision: 1, trigger: "Initial planning.", agentId: "planner-1", summary: "two", tasks: [spec("alpha"), spec("beta")], added: ["alpha", "beta"], cancelled: [], goalComplete: false },
    { type: "task_status", taskId: "alpha", status: "running", agentId: "alpha-a1", attempt: 1 },
    { type: "agent_spawned", agentId: "alpha-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "claude-opus", title: "Build alpha", taskId: "alpha" },
    { type: "agent_status", agentId: "alpha-a1", status: "running", activity: "editing alpha.txt" },
  ];
}

function blockedRun(runId: string, project: string): RunEventInput[] {
  return [
    ...started(runId, project),
    { type: "handoff", agentId: "alpha-a1", taskId: "alpha", kind: "blocked", content: "## Summary\nNeeds a key.\n" },
    { type: "agent_status", agentId: "alpha-a1", status: "blocked", reason: "Needs a key." },
    { type: "blocked", taskId: "alpha", agentId: "alpha-a1", reason: "Needs a key." },
    { type: "task_status", taskId: "alpha", status: "blocked", reason: "Needs a key." },
  ];
}

interface LoopOptions {
  stopped?: string;
  sessions?: Record<string, unknown>[];
  log?: string[];
  transcript?: string[];
}

function writeLoop(project: string, options: LoopOptions = {}): void {
  const dir = join(project, ".loop");
  mkdirSync(join(dir, "transcripts"), { recursive: true });
  writeFileSync(join(dir, "progress.jsonl"), (options.sessions ?? []).map((line) => JSON.stringify(line)).join("\n") + "\n");
  writeFileSync(join(dir, "driver.log"), (options.log ?? []).join("\n") + "\n");
  if (options.stopped !== undefined) writeFileSync(join(dir, "STOPPED"), options.stopped);
  if (options.transcript) writeFileSync(join(dir, "transcripts", "session-1.jsonl"), options.transcript.join("\n") + "\n");
}

const SESSION = {
  session: 1,
  start: "2026-10-18T05:00:00Z",
  end: "2026-10-18T07:00:00Z",
  duration_s: 7200,
  exit_code: 0,
  usage: { cost_usd: 3.5 },
  new_commits: 12,
  declared_done: false,
  last_commit: "2026-10-18T06:59:00Z\tFog pass",
  tests_headless: { m1: { pass: 6, total: 6 }, m2: { pass: 3, total: 7 }, m10: { pass: 0, total: 1 } },
  tests_browser: { m1: { pass: 6, total: 6 } },
};

/** Reads a server-sent event stream; `next` waits for the first event matching `match`. */
function sse(url: string) {
  const events: { event: string; data: string }[] = [];
  let buffer = "";
  let response: IncomingMessage | undefined;
  const waiters: (() => void)[] = [];
  const request = httpGet(url, (res) => {
    response = res;
    res.setEncoding("utf8");
    res.on("data", (chunk: string) => {
      buffer += chunk;
      let end = buffer.indexOf("\n\n");
      while (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const event = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (event && data !== undefined) events.push({ event, data });
        end = buffer.indexOf("\n\n");
      }
      for (const wake of waiters.splice(0)) wake();
    });
  });
  return {
    get status(): number | undefined {
      return response?.statusCode;
    },
    async next(match: (event: { event: string; data: string }) => boolean, timeoutMs = 5_000): Promise<{ event: string; data: string }> {
      const deadline = Date.now() + timeoutMs;
      let seen = 0;
      for (;;) {
        const found = events.slice(seen).find(match);
        if (found) return found;
        seen = events.length;
        if (Date.now() > deadline) throw new Error(`no matching event in ${timeoutMs}ms (got ${events.map((item) => item.event).join(", ")})`);
        await new Promise<void>((wake) => {
          waiters.push(wake);
          setTimeout(wake, 100);
        });
      }
    },
    all: events,
    close(): void {
      request.destroy();
    },
  };
}

function post(port: number, path: string, body: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolvePost, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      let text = "";
      res.on("data", (chunk) => (text += chunk));
      res.on("end", () => resolvePost({ status: res.statusCode ?? 0, body: text }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

const servers: TrackerServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(catalog: ProjectCatalog, pollMs = 100): Promise<{ url: string; port: number; server: TrackerServer }> {
  const server = new TrackerServer({ port: 0, uiDir: tmpdir(), mode: "live", catalog, pollMs });
  servers.push(server);
  const url = await server.listen();
  return { url, port: Number(new URL(url).port), server };
}

describe("project registry", () => {
  it("adds, renames, lists and removes projects by path, name or folder name", () => {
    const home = tempDir("home");
    const file = join(home, "projects.json");
    const a = tempDir("alpha");
    const b = tempDir("beta");
    expect(readRegistry(file)).toEqual([]);
    expect(addProject(a, { file })).toBe(true);
    expect(addProject(a, { file })).toBe(false);
    expect(addProject(a, { file, name: "Alpha" })).toBe(true);
    expect(addProject(b, { file })).toBe(true);
    expect(readRegistry(file).map((entry) => [entry.path, entry.name])).toEqual([
      [a, "Alpha"],
      [b, undefined],
    ]);
    expect(() => addProject(join(home, "missing"), { file })).toThrow(/Not a directory/);

    expect(removeProject("Alpha", file).map((entry) => entry.path)).toEqual([a]);
    expect(removeProject(b.split("/").pop() as string, file).map((entry) => entry.path)).toEqual([b]);
    expect(removeProject("nothing", file)).toEqual([]);
    expect(readRegistry(file)).toEqual([]);
  });

  it("registers a run's repository once and never throws", () => {
    const home = tempDir("home");
    const file = join(home, "projects.json");
    const repo = tempDir("repo");
    registerQuietly(repo, file);
    registerQuietly(repo, file);
    expect(readRegistry(file)).toHaveLength(1);
    writeFileSync(file, "{ not json");
    expect(() => registerQuietly(repo, file)).not.toThrow();
  });
});

describe("project discovery", () => {
  it("finds Octoswarm and loop folders from roots, the registry and explicit paths", () => {
    const root = tempDir("root");
    const octo = join(root, "game-octo");
    const loop = join(root, "game-opus");
    mkdirSync(join(octo, ".octoswarm", "runs"), { recursive: true });
    writeLoop(loop, { stopped: "done" });
    mkdirSync(join(root, "plain-folder"));
    mkdirSync(join(root, ".hidden", ".loop"), { recursive: true });
    writeFileSync(join(root, ".hidden", ".loop", "STOPPED"), "x");
    writeFileSync(join(root, "a-file.txt"), "x");

    const home = tempDir("home");
    const registryFile = join(home, "projects.json");
    const registered = tempDir("registered");
    addProject(registered, { file: registryFile, name: "Registered" });
    const explicit = tempDir("explicit");
    writeLoop(explicit);

    expect(projectKind(octo)).toBe("octoswarm");
    expect(projectKind(loop)).toBe("loop");
    expect(projectKind(join(root, "plain-folder"))).toBeUndefined();
    expect(isLoopFolder(loop)).toBe(true);

    const refs = discoverProjects({ registryFile, roots: [root], paths: [explicit, loop], loops: true });
    const byName = Object.fromEntries(refs.map((ref) => [ref.name, ref]));
    expect(Object.keys(byName).sort()).toEqual(["Registered", explicit.split("/").pop(), "game-octo", "game-opus"].sort());
    expect(byName["game-octo"]).toMatchObject({ id: "game-octo", kind: "octoswarm", sources: ["root"] });
    expect(byName["game-opus"]?.sources.sort()).toEqual(["path", "root"]);
    expect(byName.Registered).toMatchObject({ id: "registered", sources: ["registry"], kind: "octoswarm" });

    expect(discoverProjects({ registry: false, registryFile, roots: [root], loops: true }).map((ref) => ref.name).sort()).toEqual(["game-octo", "game-opus"]);
    expect(discoverProjects({ registry: false, registryFile, roots: [root] }).map((ref) => ref.name)).toEqual(["game-octo"]);
  });

  it("keeps ids unique when two folders share a name", () => {
    const one = join(tempDir("one"), "shared");
    const two = join(tempDir("two"), "shared");
    writeLoop(one);
    writeLoop(two);
    const ids = discoverProjects({ registry: false, paths: [one, two], loops: true }).map((ref) => ref.id);
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => /^shared-[0-9a-f]{6}$/.test(id))).toBe(true);
  });
});

describe("checks", () => {
  it("parses pass/total groups, skips malformed entries and sorts milestones numerically", () => {
    expect(checkGroup("headless", { m10: { pass: 1, total: 2 }, m2: { pass: 2, total: 2 }, bad: { pass: "x" }, neg: { pass: -1, total: 1 } })).toEqual({
      name: "headless",
      items: [
        { id: "m2", pass: 2, total: 2 },
        { id: "m10", pass: 1, total: 2 },
      ],
      pass: 3,
      total: 4,
    });
    expect(checkGroup("x", [])).toBeUndefined();
    expect(checkGroups({ a: { m1: { pass: 1, total: 1 } }, b: "nope" }).map((group) => group.name)).toEqual(["a"]);
    const weakest = weakestGroup([checkGroup("a", { m1: { pass: 1, total: 1 } })!, checkGroup("b", { m1: { pass: 1, total: 4 } })!]);
    expect(weakest?.name).toBe("b");
  });

  it("reads .octoswarm/checks.json", () => {
    const project = tempDir("checks");
    expect(readChecksFile(project)).toBeUndefined();
    mkdirSync(join(project, ".octoswarm"));
    writeFileSync(join(project, ".octoswarm", "checks.json"), JSON.stringify({ updatedAt: TS, groups: { unit: { api: { pass: 40, total: 42 } } } }));
    expect(readChecksFile(project)).toMatchObject({ source: ".octoswarm/checks.json", updatedAt: TS, groups: [{ name: "unit", pass: 40, total: 42 }] });
    writeFileSync(join(project, ".octoswarm", "checks.json"), "{");
    expect(readChecksFile(project)).toBeUndefined();
  });
});

describe("loop folders", () => {
  it("parses progress lines, driver log lines and the loop's checks and backend", () => {
    const { sessions, lastCommit } = parseProgress(`${JSON.stringify(SESSION)}\nnot json\n\n${JSON.stringify({ cost_usd: 1, tests_unit: { a: { pass: 1, total: 1 } } })}\n`);
    expect(sessions).toHaveLength(2);
    expect(sessions[0]).toMatchObject({ session: 1, durationS: 7200, exitCode: 0, costUsd: 3.5, newCommits: 12, declaredDone: false });
    expect(sessions[0]?.checks.map((group) => [group.name, group.pass, group.total])).toEqual([
      ["headless", 9, 14],
      ["browser", 6, 6],
    ]);
    expect(sessions[1]).toMatchObject({ session: 2, costUsd: 1 });
    expect(lastCommit).toBe("Fog pass");
    expect(parseLogLine("[2026-10-18T05:03:03Z] session 1 start")).toEqual({ ts: "2026-10-18T05:03:03Z", text: "session 1 start" });
    expect(parseLogLine("plain")).toEqual({ text: "plain" });

    const project = tempDir("loop");
    writeLoop(project, {
      sessions: [SESSION],
      log: ["[2026-10-18T05:00:00Z] session 1 start", "[2026-10-18T07:00:00Z] session 1 done", "[2026-10-18T07:01:00Z] session 2 start"],
      transcript: [JSON.stringify({ type: "thread.started", thread_id: "t1" }), JSON.stringify({ type: "turn.started", model: "gpt-6-astra" })],
    });
    const loop = readLoop(project);
    expect(loop.costUsd).toBe(3.5);
    expect(loop.summary).toMatchObject({ sessions: 1, current: { session: 2, startedAt: "2026-10-18T07:01:00Z" }, backend: "codex", lastCommit: "Fog pass" });
    expect(loop.checks?.source).toBe(".loop/progress.jsonl");
    expect(loop.startedAt).toBe("2026-10-18T05:00:00Z");

    writeFileSync(join(project, ".loop", "loop.json"), JSON.stringify({ backend: "claude-code", model: "claude-opus" }));
    expect(readLoop(project).summary).toMatchObject({ backend: "claude-code", model: "claude-opus" });
  });

  it("derives status from STOPPED, the driver's last line and recent activity", () => {
    const project = tempDir("status");
    const now = Date.now();
    const state = (stopped?: string, log: string[] = [], activityAgoMs = 0) => {
      writeLoop(project, { log });
      const loop = { ...readLoop(project), stopped, lastActivityMs: now - activityAgoMs };
      return loopStatus(loop, now);
    };
    expect(state("done: all M1-M8 tests pass")).toEqual({ status: "done", detail: "done: all M1-M8 tests pass" });
    expect(state("stuck after 3 sessions").status).toBe("failed");
    expect(state("operator stop").status).toBe("stopped");
    expect(state(undefined, ["[2026-10-18T05:00:00Z] driver interrupted"]).status).toBe("stopped");
    const iso = new Date(now - LOOP_STALE_MS - 60_000).toISOString();
    expect(state(undefined, [`[${iso}] backing off 600s`], LOOP_STALE_MS + 60_000)).toMatchObject({ status: "running", detail: "Backing off" });
    expect(state(undefined, ["[2026-10-18T05:00:00Z] session 1 start"], 1_000).status).toBe("running");
    expect(state(undefined, ["[2026-10-18T05:00:00Z] session 1 start"], LOOP_STALE_MS + 1).status).toBe("idle");
  });
});

describe("log lines", () => {
  it("turns run events, driver lines and Claude and Codex transcripts into leveled lines", () => {
    expect(runEventLines({ type: "tool_call", seq: 4, ts: TS, agentId: "a1", callId: "c1", name: "Bash", input: "ls" } as never)).toEqual([{ key: "e4", ts: TS, level: "tool", source: "a1", text: "Bash ls" }]);
    expect(runEventLines({ type: "usage", seq: 5, ts: TS, agentId: "a1" } as never)).toEqual([]);
    expect(driverLogLine("[2026-10-18T05:00:00Z] session 2 agent exited rc=1 error", "d1")).toMatchObject({ ts: "2026-10-18T05:00:00Z", level: "error", source: "driver" });
    expect(driverLogLine("[x] backing off 60s", "d2").level).toBe("warn");

    const claude = transcriptLines(
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Fixing fog." }, { type: "tool_use", name: "Bash", input: { command: "npm test" } }] } }),
      "t1",
    );
    expect(claude.map((line) => [line.level, line.text])).toEqual([
      ["message", "Fixing fog."],
      ["tool", 'Bash {"command":"npm test"}'],
    ]);
    const codex = transcriptLines(JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "npm test", aggregated_output: "FAIL", exit_code: 1 } }), "t2");
    expect(codex).toMatchObject([{ level: "error", text: "FAIL\n(exit 1)" }]);
    expect(transcriptLines("not json", "t3")).toMatchObject([{ level: "debug", text: "not json" }]);
  });
});

describe("run aggregation", () => {
  it("maps run states to project statuses", () => {
    const state = createRunState();
    state.status = "running";
    expect(runProjectStatus(state, 0)).toBe("running");
    expect(runProjectStatus(state, 2)).toBe("needs-you");
    state.status = "completed";
    expect(runProjectStatus(state, 0)).toBe("done");
    state.status = "failed";
    expect(runProjectStatus(state, 0)).toBe("failed");
    state.status = "stopped";
    expect(runProjectStatus(state, 1)).toBe("blocked");
    expect(runProjectStatus(state, 0)).toBe("stopped");
  });

  it("folds appended events incrementally and settles abandoned runs", () => {
    const project = tempDir("cache");
    const dir = writeRun(project, "20261018-100000-cache", started("20261018-100000-cache", project), { lock: true });
    const cache = new RunCache();
    const first = cache.summarize(dir)!;
    expect(first).toMatchObject({ status: "running", live: true, tasks: { done: 0, total: 2 }, agents: { running: 1, total: 1 } });
    expect(first.agentList.map((agent) => agent.id)).toEqual(["alpha-a1"]);

    new EventLog(runPaths(dir).events).append({ type: "task_status", taskId: "alpha", status: "done", ts: TS });
    expect(cache.summarize(dir)?.tasks).toEqual({ done: 1, total: 2 });

    writeFileSync(runPaths(dir).lock, "999999999");
    const settled = cache.summarize(dir)!;
    expect(settled).toMatchObject({ live: false, statusInferred: true });
    expect(settled.status).not.toBe("running");
    expect(cache.summarize(dir)).toBe(settled);
  });

  it("clocks a resumed run from its new session and drops the earlier attempt's reason", () => {
    const project = tempDir("resumed");
    const runId = "20261018-100000-resumed";
    const dir = join(project, ".octoswarm", "runs", runId);
    mkdirSync(dir, { recursive: true });
    const log = new EventLog(runPaths(dir).events);
    const [first, ...rest] = started(runId, project);
    log.append({ ...first!, ts: "2026-10-18T10:00:00.000Z" });
    log.append({ type: "run_finished", status: "failed", reason: "git commit-tree failed", ts: "2026-10-18T10:00:10.000Z" });
    log.append({ type: "run_resumed", interruptedAgents: [], requeuedTasks: [], ts: "2026-10-18T10:05:00.000Z" });
    for (const input of rest) log.append({ ...input, ts: "2026-10-18T10:05:01.000Z" });
    writeFileSync(runPaths(dir).lock, String(process.pid));
    const summary = new RunCache().summarize(dir, Date.parse("2026-10-18T10:15:00.000Z"))!;
    expect(summary).toMatchObject({ status: "running", finishReason: undefined, endedAt: undefined });
    expect(summary.wallMs).toBe(10_000 + 10 * 60_000);
  });

  it("sorts active projects first, then by last activity", () => {
    const rows = [
      { name: "old-done", status: "done" as const, lastActivity: "2026-10-01T00:00:00Z" },
      { name: "new-done", status: "done" as const, lastActivity: "2026-10-18T00:00:00Z" },
      { name: "running", status: "running" as const, lastActivity: "2026-09-01T00:00:00Z" },
      { name: "needs", status: "needs-you" as const, lastActivity: "2026-10-17T00:00:00Z" },
    ];
    expect(rows.sort(compareProjects).map((row) => row.name)).toEqual(["needs", "running", "new-done", "old-done"]);
  });
});

describe("projects API", () => {
  function fixture() {
    const root = tempDir("api");
    const atlas = join(root, "atlas");
    const billing = join(root, "billing");
    const loop = join(root, "lanternfall-opus");
    writeRun(atlas, "20261018-090000-old", [...started("20261018-090000-old", atlas), { type: "run_finished", status: "completed", reason: "goal complete" }]);
    writeRun(atlas, "20261018-100000-live", started("20261018-100000-live", atlas), { lock: true });
    const billingRun = writeRun(billing, "20261018-100000-blocked", blockedRun("20261018-100000-blocked", billing), { lock: true });
    writeLoop(loop, { stopped: "done: all tests pass", sessions: [SESSION], log: ["[2026-10-18T05:00:00Z] session 1 start", "[2026-10-18T07:00:00Z] driver stopped: done"] });
    return { root, atlas, billing, billingRun, loop, catalog: new ProjectCatalog({ registry: false, roots: [root], hostName: "test-host", loops: true }) };
  }

  it("serves the overview, project details and project-scoped run events", async () => {
    const { catalog } = fixture();
    const { url } = await serve(catalog);
    const info = (await (await fetch(`${url}/api/info`)).json()) as { projects: boolean };
    expect(info.projects).toBe(true);

    const overview = (await (await fetch(`${url}/api/projects`)).json()) as Overview;
    expect(overview.host).toEqual({ id: "test-host", name: "test-host" });
    const rows = overview.projects.map((project) => [project.id, project.kind, project.status]);
    expect(rows.slice(0, 2).sort()).toEqual([
      ["atlas", "octoswarm", "running"],
      ["billing", "octoswarm", "needs-you"],
    ]);
    expect(rows[2]).toEqual(["lanternfall-opus", "loop", "done"]);
    const atlas = overview.projects.find((project) => project.id === "atlas")!;
    expect(atlas).toMatchObject({ runId: "20261018-100000-live", runCount: 2, agents: { running: 1 } });
    expect(overview.projects.find((project) => project.id === "billing")?.needsYou).toBeGreaterThan(0);
    const loop = overview.projects.find((project) => project.id === "lanternfall-opus")!;
    expect(loop).toMatchObject({ detail: "done: all tests pass", costUsd: 3.5, runCount: 1 });
    expect(loop.checks?.groups.map((group) => group.name)).toEqual(["headless", "browser"]);

    const detail = (await (await fetch(`${url}/api/projects/lanternfall-opus`)).json()) as ProjectDetail;
    expect(detail.loop?.sessions).toHaveLength(1);
    expect(detail.loop?.logTail.at(-1)).toContain("driver stopped");
    expect((await fetch(`${url}/api/projects/nope`)).status).toBe(404);

    const runs = (await (await fetch(`${url}/api/projects/atlas/runs`)).json()) as { runId: string }[];
    expect(runs.map((run) => run.runId).sort()).toEqual(["20261018-090000-old", "20261018-100000-live"]);
    expect((await fetch(`${url}/api/projects/atlas/runs/..%2F..%2Fetc/events?follow=0`)).status).toBe(404);
    expect((await fetch(`${url}/api/projects/atlas/runs/20261018-999999-missing/events?follow=0`)).status).toBe(404);

    const events = await fetch(`${url}/api/projects/atlas/runs/20261018-090000-old/events?follow=0`);
    expect(events.status).toBe(200);
    expect(await events.text()).toContain("goal complete");
  });

  it("streams the overview and pushes an update when a new project appears", async () => {
    const { root, catalog } = fixture();
    const { url } = await serve(catalog, 50);
    const stream = sse(`${url}/api/projects/stream`);
    try {
      const first = JSON.parse((await stream.next((event) => event.event === "overview")).data) as Overview;
      expect(first.projects).toHaveLength(3);
      writeLoop(join(root, "nightjar-astra"), { log: ["[2026-10-18T05:00:00Z] session 1 start"] });
      const next = await stream.next((event) => event.event === "overview" && (JSON.parse(event.data) as Overview).projects.length === 4);
      expect((JSON.parse(next.data) as Overview).projects.some((project) => project.id === "nightjar-astra" && project.status === "running")).toBe(true);
    } finally {
      stream.close();
    }
  });

  it("streams a loop's driver log and transcript, then appended lines", async () => {
    const { loop, catalog } = fixture();
    writeFileSync(join(loop, ".loop", "transcripts", "session-1.jsonl"), `${JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Hello from the agent" }] } })}\n`);
    const { url } = await serve(catalog);
    expect((await fetch(`${url}/api/projects/atlas/log`)).status).toBe(404);
    const stream = sse(`${url}/api/projects/lanternfall-opus/log`);
    try {
      await stream.next((event) => event.event === "ready");
      const lines = stream.all.filter((event) => event.event === "lines").flatMap((event) => JSON.parse(event.data) as LogLine[]);
      expect(lines.some((line) => line.source === "driver" && line.text === "session 1 start")).toBe(true);
      expect(lines.some((line) => line.source === "agent" && line.text === "Hello from the agent")).toBe(true);
      appendFileSync(join(loop, ".loop", "driver.log"), "[2026-10-18T08:00:00Z] session 2 start\n");
      await stream.next((event) => event.event === "lines" && (JSON.parse(event.data) as LogLine[]).some((line) => line.text === "session 2 start"));
    } finally {
      stream.close();
    }
  });

  it("accepts answers for a project's run only from the page, with its token", async () => {
    const { billingRun, catalog } = fixture();
    const { url, port, server } = await serve(catalog);
    const path = "/api/projects/billing/runs/20261018-100000-blocked/answers";
    const body = JSON.stringify({ target: "alpha", text: "Use KEY_B", action: "requeue" });
    const origin = `http://127.0.0.1:${port}`;
    const token = server.token;

    expect((await post(port, path, body, { origin: "https://evil.example", "x-octoswarm-token": token })).status).toBe(403);
    expect((await post(port, path, body, { "x-octoswarm-token": token })).status).toBe(403);
    expect((await post(port, path, body, { origin, host: `evil.example:${port}`, "x-octoswarm-token": token })).status).toBe(403);
    expect((await post(port, path, body, { origin })).status).toBe(403);
    expect((await post(port, path, body, { origin, "x-octoswarm-token": "wrong" })).status).toBe(403);
    expect(existsSync(inboxDir(billingRun))).toBe(false);
    expect((await post(port, "/api/projects/nope/runs/20261018-100000-blocked/answers", body, { origin, "x-octoswarm-token": token })).status).toBe(404);

    const ok = await post(port, path, body, { origin, "x-octoswarm-token": token });
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toMatchObject({ taskId: "alpha", action: "requeue", source: "ui", live: true });
    expect(readdirSync(inboxDir(billingRun)).filter((name) => name.endsWith(".json"))).toHaveLength(1);
    const pending = (await (await fetch(`${url}${path}`)).json()) as { pending: unknown[] };
    expect(pending.pending).toHaveLength(1);
  });

  it("returns 404 for project routes on a single-repository tracker", async () => {
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [], mode: "live" });
    servers.push(server);
    const url = await server.listen();
    expect((await fetch(`${url}/api/projects`)).status).toBe(404);
    expect(((await (await fetch(`${url}/api/info`)).json()) as { projects: boolean }).projects).toBe(false);
  });
});

describe("resource parsing", () => {
  it("reads docker stats sizes", () => {
    expect(parseDockerBytes("512MiB / 7.6GiB")).toBe(512 * 1024 ** 2);
    expect(parseDockerBytes("1.5GB")).toBe(1.5e9);
    expect(parseDockerBytes("--")).toBeUndefined();
  });
});
