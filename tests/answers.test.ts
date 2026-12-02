import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { AnswerError, inboxDir, readInbox, submitAnswer } from "../src/answers/inbox.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import { answerSection, workerBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { TrackerServer } from "../src/server/server.js";
import { blockedTasks, foldEvents, needsYouCount, openDecisions, type RunState } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);

const BLOCKED_NOTE = "## Summary\nNeeds the staging API key.\n\n## Open questions\n- Which key should I use?\n";

function makeRepo(): string {
  const repo = tempDir("octo-answer-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 2;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  return { ...config, ...overrides };
}

function setup(plan: PlanScript, work: WorkScript, overrides: Partial<Config> = {}) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  return { repo, options: { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

function stateOf(runDir: string): RunState {
  return foldEvents(readEvents(runPaths(runDir).events));
}

async function until(check: () => boolean, what: string, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
}

function showFile(repo: string, branch: string, path: string): string {
  return execFileSync("git", ["show", `${branch}:${path}`], { cwd: repo, encoding: "utf8" });
}

/** gamma writes BLOCKED.md on its first attempt and works normally once answered. */
function blockFirst(briefs: string[]): WorkScript {
  return async (taskId, request, onEvent) => {
    if (taskId === "gamma") {
      briefs.push(request.prompt);
      if (briefs.length === 1) {
        writeFileSync(join(request.cwd, "BLOCKED.md"), BLOCKED_NOTE);
        return "blocked";
      }
    }
    return defaultWork(taskId, request, onEvent);
  };
}

/** A run log with one blocked task (gamma), one done task and a planner question, as a run dir in a repo. */
function syntheticRun(): { repo: string; runDir: string; runId: string } {
  const repo = makeRepo();
  const runId = "20261017-120000-synthetic";
  const runDir = join(repo, ".octoswarm", "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const spec = (id: string): TaskSpec => ({ ...task(id), budget: {}, profile: "worker", revision: 1 });
  const ts = "2026-10-17T12:00:00.000Z";
  const inputs: RunEventInput[] = [
    { type: "run_started", runId, goal: "Build things", repo, baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 2, budget: {} },
    { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
    { type: "plan_revised", revision: 1, trigger: "Initial planning.", agentId: "planner-1", summary: "two", tasks: [spec("alpha"), spec("gamma")], added: ["alpha", "gamma"], cancelled: [], goalComplete: false },
    { type: "memory_write", agentId: "planner-1", kind: "question", file: "questions.md", text: "[plan r1] Postgres or SQLite?" },
    { type: "task_status", taskId: "gamma", status: "queued" },
    { type: "task_status", taskId: "gamma", status: "running", agentId: "gamma-a1", attempt: 1 },
    { type: "agent_spawned", agentId: "gamma-a1", parentId: "orchestrator", role: "worker", backend: "fake", model: "fake-worker", title: "Build gamma", taskId: "gamma" },
    { type: "handoff", agentId: "gamma-a1", taskId: "gamma", kind: "blocked", content: BLOCKED_NOTE },
    { type: "agent_status", agentId: "gamma-a1", status: "blocked", reason: "Needs the staging API key." },
    { type: "blocked", taskId: "gamma", agentId: "gamma-a1", reason: "Needs the staging API key." },
    { type: "task_status", taskId: "gamma", status: "blocked", reason: "Needs the staging API key." },
    { type: "memory_write", agentId: "gamma-a1", kind: "question", file: "questions.md", text: "[gamma] Which key should I use?", taskId: "gamma" },
    { type: "run_finished", status: "stopped", reason: "planner added no runnable work" },
  ];
  const log = new EventLog(runPaths(runDir).events);
  for (const input of inputs) log.append({ ...input, ts });
  return { repo, runDir, runId };
}

describe("user answers in the run state", () => {
  it("folds a requeue: the blocked task is queued with fresh attempts, its blocker and questions resolved", () => {
    const { runDir } = syntheticRun();
    const events = readEvents(runPaths(runDir).events);
    const before = foldEvents(events);
    expect(blockedTasks(before).map((item) => item.spec.id)).toEqual(["gamma"]);
    expect(openDecisions(before).map((question) => question.text)).toEqual(["[plan r1] Postgres or SQLite?"]);
    expect(needsYouCount(before)).toBe(2);
    expect(before.tasks.gamma?.attempt).toBe(1);

    const last = events.at(-1)!.seq;
    const answer: RunEvent = { type: "user_answer", seq: last + 1, ts: "2026-10-17T12:05:00.000Z", answerId: "a1", taskId: "gamma", text: "Use STAGING_KEY", action: "requeue", source: "cli" };
    const state = foldEvents([...events, answer, { ...answer, seq: last + 2 }]);
    expect(state.answers).toHaveLength(1);
    expect(state.tasks.gamma).toMatchObject({ status: "queued", attempt: 0, reason: "answered by the user" });
    expect(state.blockers.every((blocker) => blocker.resolved)).toBe(true);
    expect(state.questions.find((question) => question.taskId === "gamma")?.answerId).toBe("a1");
    expect(needsYouCount(state)).toBe(1);
    expect(state.answers[0]?.recorded).toBe(false);

    const recorded = foldEvents([...events, answer, { type: "memory_write", seq: last + 2, ts: answer.ts, agentId: "orchestrator", kind: "decision", file: "decisions.md", text: "[user] x", answerId: "a1" }]);
    expect(recorded.answers[0]?.recorded).toBe(true);
  });

  it("folds a cancel, and answers a planner question by its ref", () => {
    const { runDir } = syntheticRun();
    const events = readEvents(runPaths(runDir).events);
    const seq = events.at(-1)!.seq;
    const questionRef = foldEvents(events).questions[0]!.ref;
    const state = foldEvents([
      ...events,
      { type: "user_answer", seq: seq + 1, ts: "2026-10-17T12:05:00.000Z", answerId: "a1", taskId: "gamma", text: "Not needed", action: "cancel" },
      { type: "user_answer", seq: seq + 2, ts: "2026-10-17T12:06:00.000Z", answerId: "a2", questionRef, text: "SQLite", action: "note" },
    ]);
    expect(state.tasks.gamma?.status).toBe("cancelled");
    expect(openDecisions(state)).toEqual([]);
    expect(needsYouCount(state)).toBe(0);
  });

  it("validates answers before they reach the inbox", () => {
    const { runDir } = syntheticRun();
    expect(() => submitAnswer(runDir, { target: "nope", text: "x", action: "note", source: "cli" })).toThrow(AnswerError);
    expect(() => submitAnswer(runDir, { target: "alpha", text: "x", action: "requeue", source: "cli" })).toThrow(/not blocked/);
    expect(() => submitAnswer(runDir, { target: "gamma", text: "  ", action: "note", source: "cli" })).toThrow(/empty/);
    const { request, live } = submitAnswer(runDir, { target: "gamma", text: "Use STAGING_KEY", action: "requeue", source: "cli" });
    expect(live).toBe(false);
    expect(readInbox(runDir)).toEqual([request]);
  });

  it("puts the BLOCKED note and the answer in the requeued task's brief", () => {
    const { runDir } = syntheticRun();
    const events = readEvents(runPaths(runDir).events);
    const state = foldEvents([...events, { type: "user_answer", seq: 99, ts: "2026-10-17T12:05:00.000Z", answerId: "a1", taskId: "gamma", text: "Use STAGING_KEY", action: "requeue" }]);
    const section = answerSection(state, "gamma");
    expect(section).toContain("Needs the staging API key.");
    expect(section).toContain("> Use STAGING_KEY");
    const brief = workerBrief({
      template: "# Task {{taskId}}: {{title}}\n\n{{objective}}\n\n{{memory}}\n",
      task: state.tasks.gamma!.spec,
      branch: "b",
      integrationBranch: "i",
      memory: { text: "", slices: [] },
      attempt: 1,
      subagents: "off",
      userAnswers: section,
    });
    expect(brief.indexOf("Answer from the user")).toBeLessThan(brief.indexOf("## When you finish"));
    expect(answerSection(state, "alpha")).toBeUndefined();
  });
});

describe("the orchestrator applies answers", () => {
  it("picks up an answer while running: requeues the task, briefs it on the answer, tells the planner, exactly once", async () => {
    const briefs: string[] = [];
    const prompts: string[] = [];
    let runDir = "";
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "two", tasks: [task("gamma"), task("slow")] };
      if (revision === 2) return { summary: "wait for gamma's answer", tasks: [] };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const gammaWork = blockFirst(briefs);
    const work: WorkScript = async (taskId, request, onEvent) => {
      // slow keeps the run busy until the answer is applied, so the answer arrives mid-run.
      if (taskId === "slow") await until(() => stateOf(runDir).answers.length > 0, "the answer to be applied");
      return gammaWork(taskId, request, onEvent);
    };
    const { repo, options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build gamma and slow", options);
    runDir = orchestrator.runDir;
    const running = orchestrator.execute();

    await until(() => stateOf(runDir).tasks.gamma?.status === "blocked", "gamma to block");
    const { live } = submitAnswer(runDir, { target: "gamma", text: "Use STAGING_KEY from .env.staging", action: "requeue", source: "cli" });
    expect(live).toBe(true);
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.gamma?.status).toBe("done");
    expect(briefs).toHaveLength(2);
    expect(briefs[0]).not.toContain("Answer from the user");
    expect(briefs[1]).toContain("Answer from the user");
    expect(briefs[1]).toContain("Use STAGING_KEY from .env.staging");
    expect(briefs[1]).toContain("Needs the staging API key.");
    // The answer may land before or after the replan the blocker triggered; either way one planner gets it.
    expect(prompts.filter((prompt) => prompt.includes("The user answered:\n- Task gamma (requeued): Use STAGING_KEY from .env.staging"))).toHaveLength(1);

    const events = readEvents(runPaths(runDir).events);
    expect(events.filter((event) => event.type === "user_answer")).toHaveLength(1);
    expect(readInbox(runDir)).toEqual([]);
    const memoryBranch = `octoswarm/${outcome.runId}/memory`;
    const decisions = showFile(repo, memoryBranch, "memory/decisions.md");
    expect(decisions.match(/\[user\] Answer for blocked task gamma: Use STAGING_KEY/g)).toHaveLength(1);
    expect(showFile(repo, memoryBranch, "memory/questions.md")).not.toContain("Which key should I use?");
  });

  it("stores an answer while no run is live and applies it exactly once on resume, even after a crash mid-apply", async () => {
    const briefs: string[] = [];
    let resumed = false;
    const plan: PlanScript = (revision) => {
      if (revision === 1) return { summary: "one", tasks: [task("gamma")] };
      if (!resumed) return { summary: "nothing to add", tasks: [] };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan, blockFirst(briefs));
    const first = await Orchestrator.create("Build gamma", options);
    const stopped = await first.execute();
    expect(stopped.status).toBe("stopped");
    expect(stopped.state.tasks.gamma?.status).toBe("blocked");

    const { request, live } = submitAnswer(first.runDir, { target: "gamma", text: "Use STAGING_KEY", action: "requeue", source: "cli" });
    expect(live).toBe(false);
    // A crash right after the orchestrator logged the answer: the inbox file and memory are not done yet.
    const events = readEvents(runPaths(first.runDir).events);
    new EventLog(runPaths(first.runDir).events, events).append({ type: "user_answer", answerId: request.answerId, taskId: "gamma", text: request.text, action: "requeue", source: "cli" });
    expect(readInbox(first.runDir)).toHaveLength(1);

    resumed = true;
    const outcome = await (await Orchestrator.open(stopped.runId, options)).execute();
    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.gamma?.status).toBe("done");
    expect(briefs[1]).toContain("Use STAGING_KEY");
    const after = readEvents(runPaths(first.runDir).events);
    expect(after.filter((event) => event.type === "user_answer")).toHaveLength(1);
    expect(after.filter((event) => event.type === "memory_write" && event.answerId === request.answerId)).toHaveLength(1);
    expect(readInbox(first.runDir)).toEqual([]);
    const decisions = showFile(repo, `octoswarm/${stopped.runId}/memory`, "memory/decisions.md");
    expect(decisions.match(/\[user\] Answer for blocked task gamma/g)).toHaveLength(1);
  });

  it("waits for the user when the planner asks to and the user allowed it", async () => {
    const briefs: string[] = [];
    const plan: PlanScript = (revision) => {
      if (revision === 1) return { summary: "one", tasks: [task("gamma")] };
      if (revision === 2) return { summary: "needs the user's key", tasks: [], waitForUser: true };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const { options } = setup(plan, blockFirst(briefs), { waitForUser: true });
    const orchestrator = await Orchestrator.create("Build gamma", options);
    const running = orchestrator.execute();
    await until(() => stateOf(orchestrator.runDir).waitingForUser, "the run to wait");
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    expect(stateOf(orchestrator.runDir).status).toBe("running");
    submitAnswer(orchestrator.runDir, { target: "gamma", text: "Use STAGING_KEY", action: "requeue", source: "ui" });
    const outcome = await running;
    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.gamma?.status).toBe("done");
  });

  it("ignores a planner's request to wait unless the user allowed it", async () => {
    const plan: PlanScript = (revision) => {
      if (revision === 1) return { summary: "one", tasks: [task("gamma")] };
      return { summary: "would wait", tasks: [], waitForUser: true };
    };
    const { options } = setup(plan, blockFirst([]));
    const outcome = await (await Orchestrator.create("Build gamma", options)).execute();
    expect(outcome.status).toBe("stopped");
    expect(outcome.state.waitingForUser).toBe(false);
  });
});

const cli = (repo: string, ...args: string[]) =>
  execFileAsync(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), ...args, "--repo", repo], { env: { ...process.env, NO_COLOR: "1" } });

describe("octoswarm answer and blockers", () => {
  it("lists what needs the user and stores an answer for resume", async () => {
    const { repo, runDir, runId } = syntheticRun();
    const blockers = await cli(repo, "blockers");
    expect(blockers.stdout).toContain("gamma  Build gamma");
    expect(blockers.stdout).toContain("| Needs the staging API key.");
    expect(blockers.stdout).toContain("Postgres or SQLite?");

    const answered = await cli(repo, "answer", "gamma", "Use", "STAGING_KEY", "--requeue", "--run", runId);
    expect(answered.stdout).toContain(`resume ${runId}`);
    expect(readInbox(runDir)).toMatchObject([{ taskId: "gamma", text: "Use STAGING_KEY", action: "requeue", source: "cli" }]);

    const status = await cli(repo, "status");
    expect(status.stdout).toContain("needs you: 1 blocked, 1 decision");
    expect(status.stdout).toContain("ANSWER waiting: gamma  requeue");

    await expect(cli(repo, "answer", "missing", "text")).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('No task or decision "missing"') });
    await expect(cli(repo, "answer", "gamma", "x", "--requeue", "--cancel")).rejects.toMatchObject({ code: 2 });
  });
});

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

describe("tracker answer endpoint", () => {
  it("accepts the tracker page's answers and refuses cross-origin or tokenless ones", async () => {
    const { runDir, runId } = syntheticRun();
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [runDir], mode: "live" });
    const url = await server.listen();
    const port = Number(new URL(url).port);
    try {
      const info = (await (await fetch(`${url}/api/info`)).json()) as { token?: string };
      expect(info.token).toBe(server.token);
      const path = `/api/runs/${runId}/answers`;
      const body = JSON.stringify({ target: "gamma", text: "Use STAGING_KEY", action: "requeue" });
      const origin = `http://127.0.0.1:${port}`;

      expect((await post(port, path, body, { origin: "https://evil.example", "x-octoswarm-token": server.token })).status).toBe(403);
      expect((await post(port, path, body, { origin: `http://localhost:${port}`, "x-octoswarm-token": server.token })).status).toBe(403);
      expect((await post(port, path, body, { "x-octoswarm-token": server.token })).status).toBe(403);
      expect((await post(port, path, body, { origin, host: `evil.example:${port}`, "x-octoswarm-token": server.token })).status).toBe(403);
      expect((await post(port, path, body, { origin })).status).toBe(403);
      expect((await post(port, path, body, { origin, "x-octoswarm-token": "wrong" })).status).toBe(403);
      expect(existsSync(inboxDir(runDir))).toBe(false);

      const invalid = await post(port, path, JSON.stringify({ target: "alpha", text: "x", action: "cancel" }), { origin, "x-octoswarm-token": server.token });
      expect(invalid.status).toBe(400);
      const ok = await post(port, path, body, { origin, "x-octoswarm-token": server.token });
      expect(ok.status).toBe(200);
      expect(JSON.parse(ok.body)).toMatchObject({ taskId: "gamma", action: "requeue", source: "ui", live: false });
      expect(readdirSync(inboxDir(runDir)).filter((name) => name.endsWith(".json"))).toHaveLength(1);
      const pending = (await (await fetch(`${url}${path}`)).json()) as { pending: unknown[] };
      expect(pending.pending).toHaveLength(1);
    } finally {
      await server.close();
    }

    const replay = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [runDir], mode: "replay" });
    const replayUrl = await replay.listen();
    try {
      const replayPort = Number(new URL(replayUrl).port);
      const info = (await (await fetch(`${replayUrl}/api/info`)).json()) as { token?: string };
      expect(info.token).toBeUndefined();
      const refused = await post(replayPort, `/api/runs/${runId}/answers`, JSON.stringify({ target: "gamma", text: "x", action: "note" }), {
        origin: `http://127.0.0.1:${replayPort}`,
        "x-octoswarm-token": replay.token,
      });
      expect(refused.status).toBe(403);
    } finally {
      await replay.close();
    }
  });
});
