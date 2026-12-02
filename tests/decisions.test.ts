import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { AnswerError, readInbox, submitAnswer } from "../src/answers/inbox.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import { answersForPlanner } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { parsePlanOutput } from "../src/plan/plan-output.js";
import { TrackerServer } from "../src/server/server.js";
import { foldEvents, needsYouCount, openDecisions, unansweredDecisions, type RunState } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);

/** Three items a real run recorded under "Open questions": statements, not questions. */
const NIGHTJAR_ITEMS = [
  "Deep paths of most M2-M4 tests have only been reviewed, not executed, because the skeleton stops at the first assertion. A runtime worker who finds a test defect must report it to the planner with evidence (tests are frozen).",
  "The schema doesn't define guard hitboxes for crouching or moving guards (m2.headshot allows 12 shots).",
  "Some thresholds (elite detection near max range within 8 s, footsteps heard through walls) are now stated in the schema as requirements.",
];

const DATABASE = {
  question: "Which database should alpha use?",
  options: [
    { key: "A", text: "Postgres" },
    { key: "B", text: "SQLite" },
  ],
  recommended: "A",
  reason: "production already runs it",
};

function makeRepo(): string {
  const repo = tempDir("octo-decide-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

const spec = (id: string): TaskSpec => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 });

/**
 * A stopped run: a done task whose legacy "Open questions" were statements, plus a
 * structured decision from another task and a legacy planner question that really is a question.
 */
function syntheticRun(): { repo: string; runDir: string; runId: string; events: RunEvent[] } {
  const repo = makeRepo();
  const runId = "20261018-081135-decisions";
  const runDir = join(repo, ".octoswarm", "runs", runId);
  mkdirSync(runDir, { recursive: true });
  const inputs: RunEventInput[] = [
    { type: "run_started", runId, goal: "Build a stealth game", repo, baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 2, budget: {} },
    { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
    { type: "plan_revised", revision: 1, trigger: "Initial planning.", agentId: "planner-1", summary: "two", tasks: [spec("acceptance-engine"), spec("alpha")], added: ["acceptance-engine", "alpha"], cancelled: [], goalComplete: false },
    { type: "memory_write", agentId: "planner-1", kind: "question", file: "questions.md", text: "[plan r1] Should levels unlock in order?" },
    ...NIGHTJAR_ITEMS.map((text): RunEventInput => ({ type: "memory_write", agentId: "acceptance-engine-a1", kind: "question", file: "questions.md", text: `[acceptance-engine] ${text}`, taskId: "acceptance-engine" })),
    { type: "task_status", taskId: "acceptance-engine", status: "done" },
    { type: "memory_write", agentId: "alpha-a1", kind: "question", file: "questions.md", text: "[alpha] Which database should alpha use? Options: A) Postgres; B) SQLite.", taskId: "alpha", decision: DATABASE },
    { type: "memory_write", agentId: "alpha-a1", kind: "note", file: "notes.md", text: "[alpha] Seed data is synthetic.", taskId: "alpha" },
    { type: "task_status", taskId: "alpha", status: "done" },
    { type: "run_finished", status: "stopped", reason: "planner added no runnable work" },
  ];
  const log = new EventLog(runPaths(runDir).events);
  for (const input of inputs) log.append({ ...input, ts: "2026-10-18T08:42:05.000Z" });
  return { repo, runDir, runId, events: readEvents(runPaths(runDir).events) };
}

describe("planner output: decisions_needed and notes", () => {
  const context = { revision: 1, existingTaskIds: new Set<string>(), profiles: new Set(["worker"]) };

  it("reads decisions with options, a recommendation and a default, and notes", () => {
    const plan = parsePlanOutput(
      JSON.stringify({
        tasks: [],
        decisions_needed: [
          { question: "Which database?", options: ["Postgres", "SQLite"], recommended: "A", reason: "already deployed", default: "Postgres is used" },
          { question: "Ship dark mode?", options: ["Yes", "No"], recommended: "No" },
          { question: "The API is slow." },
        ],
        notes: ["Fixtures are generated."],
      }),
      context,
    );
    expect(plan.decisionsNeeded).toEqual([
      { question: "Which database?", options: [{ key: "A", text: "Postgres" }, { key: "B", text: "SQLite" }], recommended: "A", reason: "already deployed", ifUnanswered: "Postgres is used" },
      { question: "Ship dark mode?", options: [{ key: "A", text: "Yes" }, { key: "B", text: "No" }], recommended: "B", reason: undefined, ifUnanswered: undefined },
    ]);
    expect(plan.notes).toEqual(["Fixtures are generated.", "The API is slow."]);
  });

  it("splits a legacy questions list into decisions and notes", () => {
    const plan = parsePlanOutput(JSON.stringify({ tasks: [], questions: ["Is gamma needed?", "Gamma depends on a paid API."] }), context);
    expect(plan.decisionsNeeded).toEqual([{ question: "Is gamma needed?", options: [] }]);
    expect(plan.notes).toEqual(["Gamma depends on a paid API."]);
  });
});

describe("decisions and notes in the run state", () => {
  it("folds legacy open questions that are statements as notes, which never count toward Needs you", () => {
    const { events } = syntheticRun();
    const state = foldEvents(events);
    expect(state.notes.filter((note) => note.taskId === "acceptance-engine").map((note) => note.text)).toEqual(NIGHTJAR_ITEMS);
    expect(state.notes.find((note) => note.taskId === "alpha")).toMatchObject({ text: "Seed data is synthetic.", source: "alpha" });
    expect(state.questions.map((question) => question.ask.question)).toEqual(["Should levels unlock in order?", "Which database should alpha use?"]);
    expect(state.questions[0]?.ask.options).toEqual([]);
    expect(needsYouCount(state)).toBe(2);
  });

  it("counts only blocked tasks and decisions: a run whose only items are notes needs nothing", () => {
    const { events } = syntheticRun();
    const ghostOnly = events.filter((event) => !(event.type === "memory_write" && (event.taskId === "alpha" || event.text.startsWith("[plan r1]"))));
    const state = foldEvents(ghostOnly);
    expect(state.notes).toHaveLength(3);
    expect(state.questions).toEqual([]);
    expect(needsYouCount(state)).toBe(0);
  });

  it("stops counting a decision once the planner took its default, but keeps it answerable", () => {
    const { events } = syntheticRun();
    const ref = foldEvents(events).questions[1]!.ref;
    const seq = events.at(-1)!.seq;
    const taken: RunEvent = { type: "memory_write", seq: seq + 1, ts: "2026-10-18T09:00:00.000Z", agentId: "orchestrator", kind: "decision", file: "decisions.md", text: "[plan r2] default taken: Which database should alpha use? -> A) Postgres", defaultFor: ref };
    const state = foldEvents([...events, taken]);
    expect(state.questions[1]?.defaultTaken).toMatchObject({ option: "A" });
    expect(openDecisions(state).map((question) => question.ref)).not.toContain(ref);
    expect(unansweredDecisions(state).map((question) => question.ref)).toContain(ref);
    expect(needsYouCount(state)).toBe(1);

    const answered = foldEvents([...events, taken, { type: "user_answer", seq: seq + 2, ts: "2026-10-18T09:05:00.000Z", answerId: "a1", questionRef: ref, taskId: "alpha", text: "B) SQLite", option: "B", action: "note" }]);
    expect(answered.questions[1]?.answerId).toBe("a1");
    expect(answered.answers[0]?.option).toBe("B");
    expect(answersForPlanner(answered)).toBe(
      'The user answered:\n- Decision "Which database should alpha use?": B) SQLite; this overrides the default you went ahead with (A) Postgres)',
    );
  });
});

describe("answering a decision", () => {
  it("takes an option letter as the answer and refuses notes", () => {
    const { runDir, events } = syntheticRun();
    const state = foldEvents(events);
    const database = state.questions[1]!;
    const { request } = submitAnswer(runDir, { target: database.ref, text: "b", action: "note", source: "cli" });
    expect(request).toMatchObject({ questionRef: database.ref, taskId: "alpha", option: "B", text: "B) SQLite" });
    const free = submitAnswer(runDir, { target: state.questions[0]!.ref, text: "Yes, in order", action: "note", source: "cli" }).request;
    expect(free.option).toBeUndefined();
    expect(free.text).toBe("Yes, in order");
    expect(() => submitAnswer(runDir, { target: state.notes[0]!.ref, text: "ok", action: "note", source: "cli" })).toThrow(/is a note/);
    expect(() => submitAnswer(runDir, { target: database.ref, text: "x", action: "requeue", source: "cli" })).toThrow(AnswerError);
    expect(readInbox(runDir)).toHaveLength(2);
  });

  it("settles only the decision answered, not the task's other decisions", () => {
    const { events } = syntheticRun();
    const seq = events.at(-1)!.seq;
    const second: RunEvent = { type: "memory_write", seq: seq + 1, ts: "2026-10-18T09:00:00.000Z", agentId: "alpha-a1", kind: "question", file: "questions.md", text: "[alpha] Cache?", taskId: "alpha", decision: { question: "Cache?", options: [{ key: "A", text: "Yes" }, { key: "B", text: "No" }], recommended: "B" } };
    const ref = foldEvents(events).questions[1]!.ref;
    const state = foldEvents([...events, second, { type: "user_answer", seq: seq + 2, ts: "2026-10-18T09:05:00.000Z", answerId: "a1", questionRef: ref, taskId: "alpha", text: "B) SQLite", option: "B", action: "note" }]);
    expect(state.questions.filter((question) => question.taskId === "alpha" && !question.answerId).map((question) => question.ask.question)).toEqual(["Cache?"]);
  });
});

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 1;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  return { ...config, ...overrides };
}

const DECIDING_HANDOFF = `## Summary
Built alpha.

## Notes
- Seed data is synthetic.

## Needs a decision
- Q: Which database should alpha use?
  Options: A) Postgres B) SQLite
  Recommended: A, because production already runs it
`;

const decidingWork: WorkScript = async (taskId, request) => {
  await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
  writeFileSync(join(request.cwd, "HANDOFF.md"), DECIDING_HANDOFF);
  return "handoff";
};

function setup(plan: PlanScript, overrides: Partial<Config> = {}) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, decidingWork));
  return { repo, options: { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });

function showFile(repo: string, branch: string, path: string): string {
  return execFileSync("git", ["show", `${branch}:${path}`], { cwd: repo, encoding: "utf8" });
}

describe("the planner takes defaults for decisions nobody answered", () => {
  it("goes ahead with the recommended option, records it, and sees a later answer as an override", async () => {
    const prompts: string[] = [];
    let resumed = false;
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", tasks: [task("alpha")], notes: ["Art is placeholder."] };
      if (!resumed) return { summary: "nothing to add", tasks: [] };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan);
    const first = await (await Orchestrator.create("Build alpha", options)).execute();
    expect(first.status).toBe("stopped");

    const state = first.state;
    const question = state.questions[0]!;
    expect(question.ask).toEqual({ ...DATABASE, ifUnanswered: undefined });
    expect(question.defaultTaken).toMatchObject({ option: "A" });
    expect(needsYouCount(state)).toBe(0);
    expect(state.notes.map((note) => note.text)).toEqual(["Art is placeholder.", "Seed data is synthetic."]);
    expect(prompts[1]).toContain('go ahead with the defaults (the user may still override them):\n- "Which database should alpha use?": A) Postgres');
    const memoryBranch = `octoswarm/${first.runId}/memory`;
    expect(showFile(repo, memoryBranch, "memory/decisions.md")).toContain("[plan r2] default taken: Which database should alpha use? -> A) Postgres");
    expect(showFile(repo, memoryBranch, "memory/questions.md")).not.toContain("Which database");
    expect(showFile(repo, memoryBranch, "memory/notes.md")).toContain("[alpha] Seed data is synthetic.");

    const runDir = join(repo, ".octoswarm", "runs", first.runId);
    submitAnswer(runDir, { target: question.ref, text: "B", action: "note", source: "ui" });
    resumed = true;
    const outcome = await (await Orchestrator.open(first.runId, options)).execute();
    expect(outcome.status).toBe("completed");
    expect(prompts.at(-1)).toContain('- Decision "Which database should alpha use?": B) SQLite; this overrides the default you went ahead with (A) Postgres)');
    expect(showFile(repo, memoryBranch, "memory/decisions.md")).toContain('[user] Answer to "Which database should alpha use?": B) SQLite (overrides the default taken)');
    expect(readEvents(runPaths(runDir).events).filter((event) => event.type === "memory_write" && event.defaultFor)).toHaveLength(1);
  });

  it("keeps decisions waiting when the run waits for the user", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "one", tasks: [task("alpha")] } : { summary: "nothing to add", tasks: [] };
    };
    const { options } = setup(plan, { waitForUser: true });
    const outcome = await (await Orchestrator.create("Build alpha", options)).execute();
    expect(outcome.state.questions[0]?.defaultTaken).toBeUndefined();
    expect(needsYouCount(outcome.state)).toBe(1);
    expect(prompts[1]).not.toContain("go ahead with the defaults");
  });
});

const cli = (repo: string, ...args: string[]) =>
  execFileAsync(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), ...args, "--repo", repo], { env: { ...process.env, NO_COLOR: "1" } });

describe("octoswarm blockers and answer for decisions", () => {
  it("lists decisions with their options, keeps notes out, and answers by option letter", async () => {
    const { repo, runDir, runId, events } = syntheticRun();
    const ref = foldEvents(events).questions[1]!.ref;
    const blockers = (await cli(repo, "blockers")).stdout;
    expect(blockers).toContain(`${ref}  Which database should alpha use?  (Build alpha)`);
    expect(blockers).toContain("A) Postgres  (recommended)");
    expect(blockers).toContain("4 notes, no answer needed (--notes to list them)");
    expect(blockers).not.toContain("guard hitboxes");
    expect(blockers).toContain(`octoswarm answer`);
    expect((await cli(repo, "blockers", "--notes")).stdout).toContain("guard hitboxes");

    const answered = await cli(repo, "answer", ref, "B", "--run", runId);
    expect(answered.stdout).toContain(`Picked B) SQLite for ${ref}.`);
    expect(readInbox(runDir)).toMatchObject([{ questionRef: ref, option: "B", text: "B) SQLite" }]);

    const status = (await cli(repo, "status")).stdout;
    expect(status).toContain("needs you: 2 decisions");
    expect(status).toContain("notes: 4 (no answer needed)");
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

describe("tracker API for decisions", () => {
  it("accepts an option pick, and serves events that fold to notes and decisions", async () => {
    const { runDir, runId, events } = syntheticRun();
    const state: RunState = foldEvents(events);
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [runDir], mode: "live" });
    const url = await server.listen();
    const port = Number(new URL(url).port);
    try {
      const headers = { origin: `http://127.0.0.1:${port}`, "x-octoswarm-token": server.token };
      const path = `/api/runs/${runId}/answers`;
      const picked = await post(port, path, JSON.stringify({ target: state.questions[1]!.ref, text: "A", action: "note" }), headers);
      expect(picked.status).toBe(200);
      expect(JSON.parse(picked.body)).toMatchObject({ option: "A", text: "A) Postgres", source: "ui" });
      const note = await post(port, path, JSON.stringify({ target: state.notes[0]!.ref, text: "ok", action: "note" }), headers);
      expect(note.status).toBe(400);
      expect(JSON.parse(note.body).error).toMatch(/is a note/);
      const pending = (await (await fetch(`${url}${path}`)).json()) as { pending: { option?: string }[] };
      expect(pending.pending.map((item) => item.option)).toEqual(["A"]);
    } finally {
      await server.close();
    }
  });
});
