import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent, RunEventInput } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { parsePlanOutput } from "../src/plan/plan-output.js";
import { ProjectCatalog } from "../src/projects/catalog.js";
import { Launcher, SESSION_COOKIE, redact } from "../src/server/launch.js";
import { TrackerServer } from "../src/server/server.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { controlDir, readStops, submitStop } from "../src/steering/control.js";
import { SteerError, submitSteer } from "../src/steering/inbox.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(prefix = "octo-launch-"): string {
  const repo = tempDir(prefix);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "t", scripts: { test: "node --test" } }));
  writeFileSync(join(repo, "GOAL.md"), "Build the thing.\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript = defaultWork, configure: (config: Config) => void = () => {}) {
  const repo = makeRepo();
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  configure(config);
  const adapter = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { adapter, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn,
  definitionOfDone: [`${id}.txt exists`],
  ...extra,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

const dashboard = { via: "dashboard" as const, user: "tester", client: "127.0.0.1" };

describe("Task requests", () => {
  it("routes a request through the planner, which links the task it adds to it", async () => {
    const prompts: string[] = [];
    let runDir = "";
    const events = () => readEvents(join(runDir, "events.jsonl"));
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) {
        const request = /task request `([^`]+)`/.exec(prompt)?.[1];
        return { summary: "placed it", finishWhenDone: true, tasks: [task("docs", [], { request })], prioritize: ["docs"] };
      }
      return { summary: "done", goalComplete: true };
    };
    let sent = false;
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "a" && !sent) {
        sent = true;
        submitSteer(runDir, { agentId: "planner", text: "", source: "ui", task: { title: "Write docs", description: "Create docs.txt describing a.", priority: "high", mode: "planner" }, by: dashboard });
        expect(await waitFor(() => ofType(events(), "plan_revised").length >= 2)).toBe(true);
      }
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build a", options);
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const steer = outcome.state.steers.find((item) => item.task);
    expect(steer?.task).toMatchObject({ title: "Write docs", mode: "planner", priority: "high" });
    expect(steer?.by?.via).toBe("dashboard");
    expect(steer?.tasks).toEqual(["docs"]);
    expect(outcome.state.tasks.docs?.spec.request).toBe(steer?.steerId);
    expect(outcome.state.tasks.docs?.status).toBe("done");
    const second = prompts[1] ?? "";
    expect(second).toContain("Write docs");
    expect(second).toContain(`task request \`${steer?.steerId}\``);
    expect(second).toContain('set `"request": "<request id>"`');
    expect(second).toContain("Priority: high");
  }, 60_000);

  it("creates a direct request as a task at once, and the planner only plans around it", async () => {
    const prompts: string[] = [];
    let runDir = "";
    const events = () => readEvents(join(runDir, "events.jsonl"));
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", finishWhenDone: true, tasks: [task("a")] };
      return { summary: "noted", finishWhenDone: true };
    };
    let sent = false;
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "a" && !sent) {
        sent = true;
        submitSteer(runDir, { agentId: "planner", text: "", source: "ui", task: { title: "Add notes", description: "Create notes.txt with one line.", mode: "direct" }, by: dashboard });
        expect(await waitFor(() => ofType(events(), "task_added").length > 0)).toBe(true);
      }
      return defaultWork(taskId, request, onEvent);
    };
    const { adapter, options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build a", options);
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const added = ofType(readEvents(join(runDir, "events.jsonl")), "task_added");
    expect(added).toHaveLength(1);
    const steer = outcome.state.steers.find((item) => item.task);
    expect(added[0]?.task).toMatchObject({ id: "user-add-notes", title: "Add notes", objective: "Create notes.txt with one line.", dependsOn: [], ownedPaths: [], request: steer?.steerId });
    expect(added[0]?.steerId).toBe(steer?.steerId);
    expect(steer?.tasks).toEqual(["user-add-notes"]);
    expect(outcome.state.tasks["user-add-notes"]?.status).toBe("done");
    expect(adapter.calls).toContain("work:user-add-notes");
    // The planner hears about it once, as already created, and never adds a copy.
    const told = prompts.filter((prompt) => prompt.includes("Add notes"));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("already created as `user-add-notes`");
    expect(Object.keys(outcome.state.tasks).sort()).toEqual(["a", "user-add-notes"]);
  }, 60_000);

  it("keeps a task's request only when it names a request of this pass", () => {
    const output = (body: object) => `\`\`\`json\n${JSON.stringify({ summary: "s", ...body })}\n\`\`\``;
    const context = { revision: 2, existingTaskIds: new Set<string>(), profiles: new Set(["worker"]), requests: new Set(["req-1"]) };
    const plan = parsePlanOutput(output({ tasks: [task("x", [], { request: "req-1" }), task("y", [], { request: "made-up" })] }), context);
    expect(plan.tasks.map((item) => [item.id, item.request])).toEqual([
      ["x", "req-1"],
      ["y", undefined],
    ]);
  });

  it("refuses task requests that are not for the planner, on finished runs, or direct without a live run", () => {
    const repo = makeRepo();
    const dir = join(repo, ".octoswarm", "runs", "r1");
    mkdirSync(dir, { recursive: true });
    const log = new EventLog(runPaths(dir).events);
    const ts = new Date().toISOString();
    const start: RunEventInput = { type: "run_started", runId: "r1", goal: "g", repo, baseSha: "abc", integrationBranch: "b", concurrency: 2, budget: {} };
    log.append({ ...start, ts });
    log.append({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator", ts });
    const request = { title: "T", description: "D", mode: "planner" as const };
    expect(() => submitSteer(dir, { agentId: "orchestrator", text: "", source: "ui", task: request })).toThrow(SteerError);
    expect(() => submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: { ...request, title: " " } })).toThrow(/title/);
    expect(() => submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: { ...request, description: "" } })).toThrow(/description/);
    expect(() => submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: { ...request, model: "gpt" } })).toThrow(SteerError);
    expect(() => submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: { ...request, mode: "direct" } })).toThrow(/running/);
    // Planner requests wait for the next session, like other feedback.
    expect(submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: request }).live).toBe(false);
    log.append({ type: "run_finished", status: "completed", reason: "done", ts });
    expect(() => submitSteer(dir, { agentId: "planner", text: "", source: "ui", task: request })).toThrow(/complete/);
  });
});

describe("Stop requests", () => {
  it("stops a run through its control folder and records who asked", async () => {
    let runDir = "";
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "two", tasks: [task("a"), task("b", ["a"])] } : { summary: "done", goalComplete: true });
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "a") {
        submitStop(runDir, { by: dashboard });
        expect(await waitFor(() => ofType(readEvents(join(runDir, "events.jsonl")), "stop_requested").length > 0)).toBe(true);
      }
      return defaultWork(taskId, request, onEvent);
    };
    const { adapter, options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build a and b", options);
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("stopped");
    expect(adapter.calls).not.toContain("work:b");
    const stop = ofType(readEvents(join(runDir, "events.jsonl")), "stop_requested")[0];
    expect(stop?.by).toMatchObject({ via: "dashboard", user: "tester" });
    expect(outcome.state.userActions.map((action) => action.kind)).toEqual(["launch", "stop"]);
    expect(readStops(runDir)).toEqual([]);
    expect(existsSync(controlDir(runDir))).toBe(true);
  }, 60_000);
});

describe("Redaction", () => {
  it("strips secret values and API-key shapes from text shown in the dashboard", () => {
    expect(redact("token abc123secret and sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA end", ["abc123secret"])).toBe("token [redacted] and [redacted] end");
  });
});

// ---------- HTTP ----------

interface Reply {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function call(url: string, method: string, path: string, options: { headers?: Record<string, string>; body?: unknown } = {}): Promise<Reply> {
  const target = new URL(path, url);
  const payload = options.body === undefined ? undefined : typeof options.body === "string" ? options.body : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method, headers: { ...(payload !== undefined ? { "content-type": "application/json" } : {}), ...options.headers } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

const servers: TrackerServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** A stand-in for the CLI: records its arguments and writes the run folder `octoswarm run` would. */
function fakeCli(dir: string): string {
  const file = join(dir, "fake-cli.mjs");
  writeFileSync(
    file,
    `import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const flag = (name) => args[args.indexOf(name) + 1];
appendFileSync(${JSON.stringify(join(dir, "calls.jsonl"))}, JSON.stringify(args) + "\\n");
if (args[0] === "run") {
  const run = join(flag("--repo"), ".octoswarm", "runs", "20261018-000000-fake");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(run, "manifest.json"), JSON.stringify({ runId: "20261018-000000-fake", configPath: flag("--config") }));
  writeFileSync(join(run, "events.jsonl"), "");
}
`,
  );
  return file;
}

async function serveWithLauncher(options: { enabled?: boolean } = {}) {
  const root = tempDir("octo-launch-root-");
  const repo = join(root, "toy");
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "toy", scripts: { test: "node --test" } }));
  writeFileSync(join(repo, "GOAL.md"), "Do the thing.\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  const tools = tempDir("octo-launch-cli-");
  const catalog = new ProjectCatalog({ registry: false, roots: [root] });
  const launcher = new Launcher({
    enabled: options.enabled ?? true,
    roots: [root],
    cli: fakeCli(tools),
    projects: { paths: () => catalog.refs().map((ref) => ref.path), addPath: (path) => catalog.addPath(path) },
  });
  const server = new TrackerServer({ port: 0, uiDir: tmpdir(), mode: "live", catalog, launcher, pollMs: 100 });
  servers.push(server);
  const url = await server.listen();
  return { url, root, repo, tools, launcher, host: new URL(url).host };
}

describe("Launch endpoints", () => {
  it("are off without --allow-launch", async () => {
    const catalog = new ProjectCatalog({ registry: false, roots: [tempDir("octo-launch-off-")] });
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), mode: "live", catalog });
    servers.push(server);
    const url = await server.listen();
    expect(JSON.parse((await call(url, "GET", "/api/info")).body).launch).toEqual({ enabled: false, signedIn: false });
    expect((await call(url, "POST", "/api/launch", { body: {} })).status).toBe(403);
    expect((await call(url, "GET", "/api/launch/projects")).status).toBe(403);
    expect((await call(url, "GET", "/auth?code=x")).status).toBe(403);
  });

  it("require the token, a loopback Host, the same origin and JSON", async () => {
    const { url, launcher, host } = await serveWithLauncher();
    const bearer = { authorization: `Bearer ${launcher.token}` };
    expect(JSON.parse((await call(url, "GET", "/api/info")).body).launch).toEqual({ enabled: true, signedIn: false });
    expect((await call(url, "GET", "/api/launch/projects")).status).toBe(401);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    expect((await call(url, "GET", "/api/launch/projects", { headers: bearer })).status).toBe(200);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { ...bearer, host: `evil.example:${new URL(url).port}` } })).status).toBe(403);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { ...bearer, origin: "http://evil.example" } })).status).toBe(403);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { ...bearer, origin: `http://${host}` } })).status).toBe(200);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { ...bearer, "sec-fetch-site": "cross-site" } })).status).toBe(403);
    expect((await call(url, "POST", "/api/launch", { headers: { ...bearer, "content-type": "text/plain" }, body: "{}" })).status).toBe(415);
  });

  it("sign a browser in once with the printed link, or with the token", async () => {
    const { url, launcher } = await serveWithLauncher();
    const path = launcher.signInPath() as string;
    const first = await call(url, "GET", path);
    expect(first.status).toBe(302);
    const cookie = String(first.headers["set-cookie"]).split(";")[0] as string;
    expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true);
    expect(String(first.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict/);
    expect((await call(url, "GET", path)).status).toBe(403);
    expect(launcher.signInPath()).toBeUndefined();
    expect(JSON.parse((await call(url, "GET", "/api/info", { headers: { cookie } })).body).launch.signedIn).toBe(true);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { cookie } })).status).toBe(200);

    expect((await call(url, "POST", "/api/auth", { body: { token: "nope" } })).status).toBe(401);
    const pasted = await call(url, "POST", "/api/auth", { body: { token: launcher.token } });
    expect(pasted.status).toBe(200);
    const second = String(pasted.headers["set-cookie"]).split(";")[0] as string;
    expect((await call(url, "POST", "/api/auth/signout", { headers: { cookie: second }, body: {} })).status).toBe(200);
    expect((await call(url, "GET", "/api/launch/projects", { headers: { cookie: second } })).status).toBe(401);
  });

  it("list git repositories under the roots and refuse folders outside them", async () => {
    const { url, launcher, repo } = await serveWithLauncher();
    const bearer = { authorization: `Bearer ${launcher.token}` };
    const candidates = JSON.parse((await call(url, "GET", "/api/launch/projects", { headers: bearer })).body) as { name: string }[];
    expect(candidates.map((item) => item.name)).toEqual(["toy"]);
    const info = JSON.parse((await call(url, "GET", `/api/launch/repo?path=${encodeURIComponent(repo)}`, { headers: bearer })).body);
    expect(info).toMatchObject({ name: "toy", branch: "main", hasCommits: true, suggested: { gates: ["has-commits", "npm test"], completionGates: ["npm test"] }, goalFiles: ["GOAL.md"] });
    expect(JSON.stringify(info)).not.toMatch(/PATH|HOME/);
    const outside = makeRepo("octo-launch-outside-");
    const refused = await call(url, "GET", `/api/launch/repo?path=${encodeURIComponent(outside)}`, { headers: bearer });
    expect(refused.status).toBe(403);
    expect(refused.body).toContain("--launch-root");
    expect((await call(url, "GET", `/api/launch/file?path=${encodeURIComponent(repo)}&file=${encodeURIComponent("../../etc/passwd")}`, { headers: bearer })).status).toBe(400);
    expect(JSON.parse((await call(url, "GET", `/api/launch/file?path=${encodeURIComponent(repo)}&file=GOAL.md`, { headers: bearer })).body).text).toBe("Do the thing.\n");
  });

  it("start a run the way the CLI does, detached, with the actor recorded", async () => {
    const { url, launcher, repo, tools } = await serveWithLauncher();
    const bearer = { authorization: `Bearer ${launcher.token}`, "user-agent": "vitest" };
    const bad = await call(url, "POST", "/api/launch", { headers: bearer, body: { path: repo, goal: "x", workers: [{ model: "not a runner" }] } });
    expect(bad.status).toBe(400);
    const started = await call(url, "POST", "/api/launch", {
      headers: bearer,
      body: { path: repo, goal: "Add subtract.", title: "Subtract", planner: "codex:gpt-6-astra", workers: [{ model: "codex:gpt-6-astra", description: "small edits" }], gates: ["has-commits"], completionGates: ["npm test"], overrides: { concurrency: 3 } },
    });
    expect(started.status).toBe(200);
    const result = JSON.parse(started.body) as { launchId: string; runId: string; projectId?: string };
    expect(result.runId).toBe("20261018-000000-fake");
    expect(result.projectId).toBeDefined();

    const args = JSON.parse(readFileSync(join(tools, "calls.jsonl"), "utf8").trim()) as string[];
    expect(args.slice(0, 3)).toEqual(["run", "--repo", args[2]]);
    expect(args).toEqual(expect.arrayContaining(["--config", "--goal-file", "--title", "Subtract", "--no-ui", "--launch-record"]));
    const launchDir = join(repo, ".octoswarm", "launches", result.launchId);
    const config = JSON.parse(readFileSync(join(launchDir, "config.json"), "utf8"));
    expect(config).toMatchObject({ concurrency: 3, gates: ["has-commits"], completionGates: ["npm test"], roles: { planner: { backend: "codex", model: "gpt-6-astra" } }, workerPool: [{ model: "codex:gpt-6-astra", description: "small edits" }] });
    expect(config.budget ?? {}).toEqual({});
    expect(readFileSync(join(launchDir, "goal.md"), "utf8")).toBe("Add subtract.");
    const record = JSON.parse(readFileSync(join(launchDir, "launch.json"), "utf8"));
    expect(record.actor).toMatchObject({ via: "dashboard", client: "127.0.0.1", userAgent: "vitest", launchId: result.launchId });
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toContain("/.octoswarm/launches/");
    expect(readdirSync(join(repo, ".octoswarm", "launches"))).toEqual([result.launchId]);
  });

  it("stop, resume and add tasks only for signed-in users", async () => {
    const { url, launcher, repo } = await serveWithLauncher();
    const dir = join(repo, ".octoswarm", "runs", "r1");
    mkdirSync(dir, { recursive: true });
    const log = new EventLog(runPaths(dir).events);
    const ts = new Date().toISOString();
    log.append({ type: "run_started", runId: "r1", goal: "g", repo, baseSha: "abc", integrationBranch: "b", concurrency: 2, budget: {}, ts });
    log.append({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator", ts });
    log.append({ type: "run_finished", status: "completed", reason: "done", ts });
    await sleep(300);
    const projects = JSON.parse((await call(url, "GET", "/api/projects")).body) as { projects: { id: string; path: string }[] };
    const project = projects.projects.find((item) => item.path.endsWith("toy"));
    expect(project).toBeDefined();
    const base = `/api/projects/${encodeURIComponent(project?.id ?? "")}/runs/r1`;
    const bearer = { authorization: `Bearer ${launcher.token}` };
    expect((await call(url, "POST", `${base}/tasks`, { body: { title: "T", description: "D" } })).status).toBe(401);
    expect((await call(url, "POST", `${base}/stop`, { headers: bearer, body: {} })).status).toBe(409);
    expect((await call(url, "POST", `${base}/resume`, { headers: bearer, body: {} })).status).toBe(409);
    expect((await call(url, "POST", `${base}/tasks`, { headers: bearer, body: { title: "T", description: "D" } })).status).toBe(400);
    expect(foldEvents(readEvents(runPaths(dir).events)).steers).toEqual([]);
  });
});
