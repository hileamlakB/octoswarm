import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { choosePlanner, renderCatalog, type Catalog } from "../src/catalog/catalog.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { TemplateError, renderTemplate } from "../src/prompts/templates.js";
import { readEvents } from "../src/events/log.js";
import { parsePlanOutput } from "../src/plan/plan-output.js";
import { foldEvents } from "../src/state/run-state.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-steer-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

/** The planner is not fixed by the user here: only the catalog constrains its choices. */
function config(): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  base.roles.planner = { backend: "fake", model: "fake-planner" };
  base.roles.worker = { backend: "fake", model: "fake-worker" };
  base.preflight = false;
  base.catalog = { discover: [], models: { fake: ["fake-alt"] }, probeCacheHours: 0 };
  base.explicit = ["planner"];
  return base;
}

function start(plan: PlanScript, work: WorkScript = defaultWork, repo = makeRepo()) {
  const adapter = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { repo, adapter, options: { repo, config: config(), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, extra: object = {}) => ({ id, title: `Task ${id}`, objective: `Do ${id}`, ownedPaths: [`${id}/**`], definitionOfDone: [`${id} exists`], ...extra });

describe("prompt templates", () => {
  it("fills variables and keeps or drops sections", () => {
    const text = renderTemplate("Hi {{name}}.{{#extra}} Extra: {{extra}}.{{/extra}}{{^extra}} Nothing.{{/extra}}", { name: "Ada", extra: "" });
    expect(text).toBe("Hi Ada. Nothing.");
    expect(renderTemplate("{{#on}}A{{#n}}{{n}}{{/n}}{{/on}}", { on: true, n: 2 })).toBe("A2");
  });

  it("rejects unknown variables so a typo in a custom template is caught", () => {
    expect(() => renderTemplate("{{nmae}}", { name: "x" })).toThrow(TemplateError);
  });

  it("uses a repository's own worker template", async () => {
    const repo = makeRepo();
    mkdirSync(join(repo, ".octoswarm", "prompts"), { recursive: true });
    writeFileSync(join(repo, ".octoswarm", "prompts", "worker.md"), "# Task {{taskId}}: {{title}}\n\nHOUSE RULES: tabs only.\n\n{{objective}}\n");
    const prompts: string[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      prompts.push(request.prompt);
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = start(() => ({ summary: "one", finishWhenDone: true, tasks: [task("solo-task")] }), work, repo);
    const outcome = await (await Orchestrator.create("Custom template", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(prompts[0]).toContain("HOUSE RULES: tabs only.");
    expect(prompts[0]).toContain("## When you finish");
  });
});

describe("the planner steers the run", () => {
  it("assigns backend and model per task and sets run-level choices, which are recorded and applied", async () => {
    const models: Record<string, string> = {};
    let running = 0;
    let peak = 0;
    const work: WorkScript = async (taskId, request: AgentRunRequest, onEvent) => {
      models[taskId] = request.model;
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 30));
      running--;
      return defaultWork(taskId, request, onEvent);
    };
    const plan: PlanScript = () => ({
      summary: "two tasks, one at a time as the user asked",
      finishWhenDone: true,
      run: { concurrency: 1, maxCostUsd: 50 },
      choices: [
        { topic: "concurrency", choice: "1 worker at a time", reason: "the goal says one at a time", source: "user" },
        { topic: "workers", choice: "fake-alt for docs", reason: "cheaper for prose", source: "planner" },
      ],
      tasks: [task("code"), task("docs", { backend: "fake", model: "fake-alt", profileReason: "cheaper for prose", subagents: "off" })],
    });
    const { adapter, options } = start(plan, work);
    const outcome = await (await Orchestrator.create("Build it, one worker at a time", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);
    expect(models).toEqual({ code: "fake-worker", docs: "fake-alt" });
    expect(peak).toBe(1);
    expect(outcome.state.runChoices).toMatchObject({ concurrency: 1, maxCostUsd: 50 });
    expect(outcome.state.choices.map((choice) => choice.source)).toEqual(["user", "planner"]);
    expect(outcome.state.tasks.docs?.spec).toMatchObject({ backend: "fake", model: "fake-alt", profileReason: "cheaper for prose", subagents: "off" });
    expect(outcome.state.catalog?.planner).toMatchObject({ backend: "fake", model: "fake-planner" });
    expect(outcome.state.landed?.branch).toBe("main");
  });

  it("a later plan lifts an earlier concurrency cap with null; leaving the field out keeps it (GHOSTLINE r62-r64)", async () => {
    let running = 0;
    let peak = 0;
    let runDir = "";
    const capWhile: Record<string, unknown> = {};
    const work: WorkScript = async (taskId, request, onEvent) => {
      capWhile[taskId] = foldEvents(readEvents(join(runDir, "events.jsonl"))).runChoices.concurrency;
      running++;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 300));
      running--;
      return defaultWork(taskId, request, onEvent);
    };
    const plan: PlanScript = (revision) => {
      if (revision === 1) return { summary: "drain", run: { concurrency: 1, maxAgents: 50 }, tasks: [task("first")] };
      if (revision === 2) return { summary: "kept", run: { subagents: "encouraged" }, tasks: [task("second")] };
      if (revision === 3) return { summary: "lift", finishWhenDone: true, run: { concurrency: null, maxAgents: null }, tasks: [task("a"), task("b"), task("c")] };
      return { summary: "done", goalComplete: true };
    };
    const { options } = start(plan, work);
    const orchestrator = await Orchestrator.create("Drain, then lift the cap", options);
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(capWhile).toMatchObject({ first: 1, second: 1, a: undefined });
    expect(outcome.state.runChoices.concurrency).toBeUndefined();
    expect(outcome.state.runChoices.maxAgents).toBeUndefined();
    expect(outcome.state.runChoices.subagents).toBe("encouraged");
    expect(peak).toBeGreaterThanOrEqual(3);
  });

  it("parses null limits as clearing and absent ones as keeping", () => {
    const context = { revision: 2, existingTaskIds: new Set<string>(), profiles: new Set(["worker"]) };
    expect(parsePlanOutput(JSON.stringify({ summary: "s", run: { concurrency: null, maxCostUsd: null } }), context).run).toMatchObject({ concurrency: null, maxCostUsd: null });
    const kept = parsePlanOutput(JSON.stringify({ summary: "s", run: { subagents: "off" } }), context).run;
    expect(kept?.concurrency).toBeUndefined();
    expect(parsePlanOutput(JSON.stringify({ summary: "s", run: { concurrency: 2.7 } }), context).run?.concurrency).toBe(2);
    expect(() => parsePlanOutput(JSON.stringify({ summary: "s", run: { concurrency: 0 } }), context)).toThrow(/run.concurrency must be a positive number/);
  });

  it("rejects a model that is not available and lets the planner pick again", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (_revision, prompt) => {
      prompts.push(prompt);
      const model = prompts.length === 1 ? "imaginary-model" : "fake-alt";
      return { summary: "one", finishWhenDone: true, tasks: [task("only", { backend: "fake", model })] };
    };
    const { options } = start(plan);
    const outcome = await (await Orchestrator.create("Pick a model", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(prompts[1]).toContain("fake/imaginary-model, which is not available");
    expect(outcome.state.tasks.only?.spec.model).toBe("fake-alt");
  });

  it("enforces a spending cap the planner read from the goal", async () => {
    const plan: PlanScript = () => ({ summary: "cap", run: { maxCostUsd: 0.02 }, tasks: [task("a"), task("b", { dependsOn: ["a"] })] });
    const { options } = start(plan);
    const outcome = await (await Orchestrator.create("Spend at most two cents", options)).execute();

    expect(outcome.status).toBe("stopped");
    expect(outcome.reason).toContain("cost budget reached");
    expect(outcome.state.tasks.b?.status).not.toBe("done");
  });

  it("treats a task's planned budget as advice: overspending it neither stops nor retries the task", async () => {
    const prompts: string[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      prompts.push(request.prompt);
      return defaultWork(taskId, request, onEvent);
    };
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("big", { budget: { maxMinutes: 1, maxCostUsd: 0.001 } })] });
    const { options } = start(plan, work);
    const outcome = await (await Orchestrator.create("Build it", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.tasks.big).toMatchObject({ status: "done", attempt: 1 });
    expect(outcome.state.agents["big-a1"]?.costUsd).toBeGreaterThan(0.001);
    expect(prompts[0]).toContain("Planned spend: about $0.001.");
  });
});

describe("planner bootstrap", () => {
  const catalog = (available: [string, string][]): Catalog => ({
    backends: ["codex", "claude-code"].map((backend) => ({
      backend,
      installed: true,
      version: "1",
      models: available.filter(([name]) => name === backend).map(([, model]) => ({ model, status: "ok" as const })),
    })),
    machine: { platform: "test", cpus: 4, memoryGb: 8, freeMemoryGb: 4 },
  });

  it("takes the first available entry of the preference list, then any working model", () => {
    const preference = [
      { backend: "codex", model: "gpt-6-astra" },
      { backend: "claude-code", model: "claude-opus-5-5" },
    ];
    expect(choosePlanner(catalog([["claude-code", "claude-opus-5-5"]]), preference)?.runner).toEqual({ backend: "claude-code", model: "claude-opus-5-5" });
    expect(choosePlanner(catalog([["claude-code", "claude-sonnet-5-5"]]), preference)?.runner.model).toBe("claude-sonnet-5-5");
    expect(choosePlanner(catalog([]), preference)).toBeUndefined();
    expect(renderCatalog(catalog([["codex", "gpt-6-astra"]]))).toContain("| codex | gpt-6-astra | available |");
  });
});

describe("cleanup after a run", () => {
  const branches = (repo: string): string[] =>
    execFileSync("git", ["for-each-ref", "--format=%(refname:short)", "refs/heads/octoswarm/"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean);
  const plan: PlanScript = () => ({ summary: "one task", finishWhenDone: true, tasks: [task("code")] });

  it("removes worktrees and merged task branches once the result landed, keeping memory", async () => {
    const { repo, options } = start(plan);
    const outcome = await (await Orchestrator.create("Build it", options)).execute();

    expect(outcome.state.landed?.branch).toBe("main");
    expect(existsSync(join(repo, ".octoswarm", "worktrees", outcome.runId))).toBe(false);
    expect(branches(repo).sort()).toEqual([`octoswarm/${outcome.runId}/integration`, `octoswarm/${outcome.runId}/memory`]);
    expect(execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], { cwd: repo, encoding: "utf8" })).not.toContain(".octoswarm");
  });

  it("keeps everything with cleanup set to never", async () => {
    const { repo, options } = start(plan);
    options.config.cleanup = "never";
    const outcome = await (await Orchestrator.create("Build it", options)).execute();

    expect(existsSync(join(repo, ".octoswarm", "worktrees", outcome.runId, "code"))).toBe(true);
    expect(branches(repo)).toContain(`octoswarm/${outcome.runId}/code`);
  });
});
