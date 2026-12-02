import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { formatBlockers, needsYouLines } from "../src/answers/report.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { resolveRecipient, type DirectoryEntry } from "../src/coordination/recipients.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { parseHandoff } from "../src/memory/memory.js";
import { plannerBrief, workerBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { PlanParseError, parsePlanOutput } from "../src/plan/plan-output.js";
import { shippedTemplatePath } from "../src/prompts/templates.js";
import { formatResult, runResult } from "../src/result/result.js";
import { createRunState, decisionsMade, foldEvents, needsYouCount } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-autonomy-");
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
  config.concurrency = 1;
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

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });
const spec = (id: string): TaskSpec => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1 });

function showFile(repo: string, branch: string, path: string): string {
  return execFileSync("git", ["show", `${branch}:${path}`], { cwd: repo, encoding: "utf8" });
}

const ASKING_HANDOFF = `## Summary
Built alpha.

## Needs a decision
- Q: Which database should alpha use?
  Options: A) Postgres B) SQLite
  Recommended: A, because production already runs it
- Q: Should alpha log in UTC?
  Options: A) Yes B) No
  Recommended: A, because servers run in UTC

## Blocked on operator
- A paid map-tiles API key; alpha uses the bundled offline tiles meanwhile
`;

describe("autonomy config", () => {
  it("defaults to asking, accepts full, and rejects other values", () => {
    expect(DEFAULT_CONFIG.autonomy).toBe("ask");
    expect(mergeConfig(DEFAULT_CONFIG, { autonomy: "full" }).autonomy).toBe("full");
    expect(mergeConfig(DEFAULT_CONFIG, {}).autonomy).toBe("ask");
    expect(() => mergeConfig(DEFAULT_CONFIG, { autonomy: "yes" })).toThrow(/autonomy must be one of "ask", "full"/);
  });

  it("refuses full autonomy together with waitForUser", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { autonomy: "full", waitForUser: true })).toThrow(ConfigError);
  });
});

describe("handoffs and plans under full autonomy", () => {
  it("reads Decisions made and Blocked on operator from a handoff", () => {
    const parsed = parseHandoff("## Summary\nDone.\n\n## Decisions made\n- SQLite: no server to run\n\n## Blocked on operator\n- A Steam partner account; builds skip the upload step\n- none\n");
    expect(parsed.decisions).toEqual(["SQLite: no server to run"]);
    expect(parsed.operatorItems).toEqual(["A Steam partner account; builds skip the upload step"]);
    expect(parsed.decisionsNeeded).toEqual([]);
  });

  it("parses the planner's answers and operator items, and rejects a malformed answer", () => {
    const context = { revision: 2, existingTaskIds: new Set(["alpha"]), profiles: new Set(["worker"]) };
    const plan = parsePlanOutput(JSON.stringify({ tasks: [], answers: [{ to: "q12", answer: "B", reason: "no server to run" }, { to: "alpha", answer: "Use port 8080" }], operatorItems: ["A licence call on the soundtrack"] }), context);
    expect(plan.answers).toEqual([{ to: "q12", answer: "B", reason: "no server to run" }, { to: "alpha", answer: "Use port 8080" }]);
    expect(plan.operatorItems).toEqual(["A licence call on the soundtrack"]);
    expect(parsePlanOutput(JSON.stringify({ tasks: [] }), context)).toMatchObject({ answers: [], operatorItems: [] });
    expect(() => parsePlanOutput(JSON.stringify({ tasks: [], answers: [{ to: "q1" }] }), context)).toThrow(PlanParseError);
  });
});

describe("briefs under full autonomy", () => {
  const worker = readFileSync(shippedTemplatePath("worker"), "utf8");
  const planner = readFileSync(shippedTemplatePath("planner"), "utf8");
  const workerInput = { template: worker, task: spec("alpha"), branch: "b", integrationBranch: "i", memory: { text: "", slices: [] }, attempt: 1, subagents: "allowed" as const };

  it("tells workers never to ask the user, with Decisions made and Blocked on operator in the handoff", () => {
    const brief = workerBrief({ ...workerInput, autonomous: true, managedBy: { agentId: "lead-a1", branch: "lead" } });
    expect(brief).toContain("## Full autonomy: never ask the user");
    expect(brief).toContain("## Decisions made");
    expect(brief).toContain("## Blocked on operator");
    expect(brief).not.toContain("## Needs a decision");
    expect(brief).not.toContain("ask the user only for a choice");
    expect(brief).toContain("Questions you would have asked the user go to it too (`send` to `parent`)");
  });

  it("keeps the asking brief unchanged by default", () => {
    const brief = workerBrief(workerInput);
    expect(brief).toContain("## Needs a decision");
    expect(brief).toContain("ask the user only for a choice that is genuinely theirs");
    expect(brief).not.toContain("Full autonomy");
  });

  it("has the planner answer questions in answers and list operator items, never waiting", () => {
    const input = { template: planner, goal: "g", memory: { text: "", slices: [] }, state: createRunState(), trigger: "t", revision: 2, catalog: "", overrides: "" };
    const autonomous = plannerBrief({ ...input, autonomous: true, waitForUser: false });
    expect(autonomous).toContain("## Full autonomy: nobody asks the user");
    expect(autonomous).toContain("`answers`");
    expect(autonomous).toContain("`operatorItems`");
    expect(autonomous).toContain("never ask the user");
    expect(autonomous).not.toContain("Ask the user (`decisions_needed`)");
    expect(plannerBrief(input)).not.toContain("Full autonomy");
  });
});

describe("questions for the user go to whoever answers in their place", () => {
  const directory: DirectoryEntry[] = [
    { agentId: "lead-a1", taskId: "lead", live: true },
    { agentId: "child-a1", taskId: "lead--child", parentId: "lead-a1", live: true },
  ];
  it("routes user, human and operator to the planner, or to the parent of a spawned agent", () => {
    expect(resolveRecipient("user", "lead-a1", directory, new Set())).toEqual({ kind: "orchestrator", via: "alias" });
    expect(resolveRecipient("Human", "lead-a1", directory, new Set())).toEqual({ kind: "orchestrator", via: "alias" });
    expect(resolveRecipient("operator", "child-a1", directory, new Set())).toEqual({ kind: "direct", agentId: "lead-a1", via: "alias" });
  });
});

describe("a fully autonomous run", () => {
  it("has the planner answer workers' questions, records why, and lists operator items without blocking", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", tasks: [task("alpha")] };
      const ref = /`(q\d+)` \(from task `alpha`\): Which database/.exec(prompt)?.[1];
      return { summary: "done", goalComplete: true, tasks: [], answers: [{ to: ref, answer: "B", reason: "alpha ships as a desktop app with no server" }], decisions_needed: [{ question: "Dark mode?", options: ["Yes", "No"], recommended: "A", reason: "the spec's screenshots are dark" }] };
    };
    const work: WorkScript = async (taskId, request) => {
      prompts.push(request.prompt);
      await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
      writeFileSync(join(request.cwd, "HANDOFF.md"), ASKING_HANDOFF);
      return "handoff";
    };
    const { repo, options } = setup(plan, work, { autonomy: "full" });
    const outcome = await (await Orchestrator.create("Build alpha", options)).execute();
    expect(outcome.status).toBe("completed");

    const workerPrompt = prompts.find((prompt) => prompt.includes("# Task alpha"))!;
    expect(workerPrompt).toContain("## Full autonomy: never ask the user");
    expect(prompts[0]).toContain("## Full autonomy: nobody asks the user");
    const second = prompts.at(-1)!;
    expect(second).toContain("Agents asked these questions. Answer each in `answers` by its ref");
    expect(second).not.toContain("go ahead with the defaults");

    const state = outcome.state;
    expect(state.autonomy).toBe("full");
    expect(needsYouCount(state)).toBe(0);
    const [database, utc] = state.questions;
    expect(state.answers).toMatchObject([{ questionRef: database!.ref, text: "B) SQLite", option: "B", source: "planner", agentId: "planner-2", reason: "alpha ships as a desktop app with no server" }]);
    expect(utc?.defaultTaken).toMatchObject({ option: "A" });
    expect(decisionsMade(state).map((item) => `${item.question} -> ${item.choice}`)).toEqual(["Should alpha log in UTC? -> A) Yes", "Which database should alpha use? -> B) SQLite"]);
    expect(state.operatorItems.map((item) => item.text)).toEqual(["A paid map-tiles API key; alpha uses the bundled offline tiles meanwhile"]);

    const memoryBranch = `octoswarm/${outcome.runId}/memory`;
    const decisions = showFile(repo, memoryBranch, "memory/decisions.md");
    expect(decisions).toContain('[planner-2] Answer to "Which database should alpha use?": B) SQLite, because alpha ships as a desktop app with no server');
    expect(decisions).toContain("[plan r2] decided without asking (full autonomy): Dark mode? -> A) Yes, because the spec's screenshots are dark");
    expect(decisions).toContain("[plan r2] default taken: Should alpha log in UTC? -> A) Yes");
    expect(showFile(repo, memoryBranch, "memory/operator.md")).toContain("[alpha] A paid map-tiles API key");
    expect(showFile(repo, memoryBranch, "memory/questions.md")).not.toContain("Dark mode?");

    const events = readEvents(runPaths(join(repo, ".octoswarm", "runs", outcome.runId)).events);
    expect(events.find((event) => event.type === "run_started")).toMatchObject({ autonomy: "full" });

    const blockers = formatBlockers(state, [], false);
    expect(blockers).toContain("Full autonomy: nothing waits for you.");
    expect(blockers).toContain("Decisions made (2)");
    expect(blockers).toContain("Which database should alpha use?  -> B) SQLite  (alpha ships as a desktop app with no server)");
    expect(blockers).toContain("Operator items (non-blocking");
    expect(blockers).not.toContain("Nothing needs you");
    expect(needsYouLines(state, [])[0]).toContain("autonomy: full, nothing waits for you; 2 decisions made in your place");

    const summary = formatResult(await runResult(state));
    expect(summary).toContain("Decisions made in your place (2):");
    expect(summary).toContain("Operator items (non-blocking; the run worked around them):\n  - A paid map-tiles API key; alpha uses the bundled offline tiles meanwhile (alpha)");
  }, 60_000);

  it("answers a blocked task in the user's place and requeues it with the answer", async () => {
    const prompts: string[] = [];
    let attempts = 0;
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", tasks: [task("alpha")] };
      if (prompt.includes("These tasks are blocked")) return { summary: "answered", tasks: [], answers: [{ to: "alpha", answer: "Use port 8080", reason: "the spec's examples use it" }] };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const work: WorkScript = async (taskId, request) => {
      attempts++;
      prompts.push(request.prompt);
      if (attempts === 1) {
        writeFileSync(join(request.cwd, "BLOCKED.md"), "## Summary\nThe spec does not say which port alpha listens on.\n");
        return "blocked";
      }
      await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
      writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nBuilt alpha on 8080.\n");
      return "handoff";
    };
    const { options } = setup(plan, work, { autonomy: "full" });
    const outcome = await (await Orchestrator.create("Build alpha", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(attempts).toBe(2);
    const retry = prompts.filter((prompt) => prompt.includes("# Task alpha"))[1]!;
    expect(retry).toContain("## Answer from the planner");
    expect(retry).toContain("> Use port 8080\n> (why: the spec's examples use it)");
    expect(outcome.state.answers).toMatchObject([{ taskId: "alpha", action: "requeue", source: "planner" }]);
    expect(outcome.state.tasks.alpha?.status).toBe("done");
  }, 60_000);

  it("ignores planner answers when the run asks the user", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "one", tasks: [task("alpha")] } : { summary: "done", goalComplete: true, tasks: [], answers: [{ to: "alpha", answer: "x" }] });
    const work: WorkScript = async (taskId, request) => {
      await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
      writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
      return "handoff";
    };
    const { options } = setup(plan, work);
    const outcome = await (await Orchestrator.create("Build alpha", options)).execute();
    expect(outcome.state.answers).toEqual([]);
    expect(outcome.state.autonomy).toBe("ask");
  }, 60_000);
});

describe("autonomy in the run state", () => {
  it("follows the latest session: a resume can turn full autonomy on", () => {
    const base = [
      { type: "run_started", seq: 1, ts: "t", runId: "r", goal: "g", repo: "/r", baseSha: "a", integrationBranch: "i", budget: {} },
      { type: "run_resumed", seq: 2, ts: "t", interruptedAgents: [], requeuedTasks: [], autonomy: "full" },
    ] as RunEvent[];
    expect(foldEvents(base.slice(0, 1)).autonomy).toBe("ask");
    expect(foldEvents(base).autonomy).toBe("full");
  });
});
