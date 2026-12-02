import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventLog } from "../src/events/log.js";
import type { RunEventInput } from "../src/events/types.js";
import { parsePlanOutput } from "../src/plan/plan-output.js";
import { ProjectCatalog } from "../src/projects/catalog.js";
import type { Overview } from "../src/projects/types.js";
import { TrackerServer } from "../src/server/server.js";
import { derivedGoalTitle, explicitGoalTitle, goalSettings, goalSummary, runTitle, splitGoal } from "../src/state/goal.js";
import { foldEvents, runSummaryOf, runTitleOf } from "../src/state/run-state.js";
import { newRunId, runPaths, type RunSummary } from "../src/state/run-store.js";
import { tempDir } from "./helpers.js";

/** A goal shaped like a long harness prompt: a harness preamble with settings, a rule, then the request. */
const PREAMBLE_GOAL = [
  "This goal runs under Octoswarm: a planner splits the work into tasks and each task gets a worker agent in its own git worktree. The user's choices for this run:",
  "- GPT-6 Astra on Codex (codex:gpt-6-astra) plans and orchestrates.",
  "- Claude Code workers on Claude Opus 5.5 write all the code.",
  "- Nobody is watching this run overnight.",
  "",
  "The game prompt follows. Where it says you work across sessions, read it as: the agents share the repository.",
  "",
  "---",
  "",
  'You are building "NIGHTJAR", an original first-person stealth-action shooter for the browser (TypeScript, Vite, three.js). You work in this repository for many hours.',
  "",
  "How to work:",
  "1. Write the acceptance tests first.",
].join("\n");

const TODO_GOAL = "Build a `todo` CLI in TypeScript with add, list and done commands. Store items in a JSON file.\n\nRequirements:\n- tests";

describe("run titles", () => {
  it("takes an explicit title from a heading, a title: line, front matter or --title", () => {
    expect(explicitGoalTitle("# Atlas rate limits\n\nAdd per-tenant limits.")).toBe("Atlas rate limits");
    expect(explicitGoalTitle("Title: Invoices page\nList, filters and PDF export.")).toBe("Invoices page");
    expect(explicitGoalTitle("---\ntitle: Docs search\nworkers: 2\n---\nAdd search to the docs.")).toBe("Docs search");
    expect(explicitGoalTitle("Add search.\n\n# Notes")).toBeUndefined();
    expect(runTitle({ goal: "# From the goal\n\nBody.", title: "From the flag" })).toBe("From the flag");
    expect(runTitle({ goal: "# From the goal\n\nBody.", plannerTitle: "From the planner" })).toBe("From the goal");
  });

  it("prefers the planner's title over one derived from the goal", () => {
    expect(runTitle({ goal: TODO_GOAL, plannerTitle: "Todo CLI" })).toBe("Todo CLI");
    expect(runTitle({ goal: PREAMBLE_GOAL, plannerTitle: "  " })).toBe("NIGHTJAR");
  });

  it("skips a harness preamble and keeps its list as settings", () => {
    const parts = splitGoal(PREAMBLE_GOAL);
    expect(parts.preamble).toMatch(/^This goal runs under Octoswarm/);
    expect(parts.body).toMatch(/^You are building "NIGHTJAR"/);
    expect(derivedGoalTitle(PREAMBLE_GOAL)).toBe("NIGHTJAR");
    expect(goalSummary(PREAMBLE_GOAL, "NIGHTJAR")).toBe("An original first-person stealth-action shooter for the browser (TypeScript, Vite, three.js).");
    expect(goalSettings(PREAMBLE_GOAL).map((setting) => setting.text)).toEqual([
      "GPT-6 Astra on Codex (codex:gpt-6-astra) plans and orchestrates.",
      "Claude Code workers on Claude Opus 5.5 write all the code.",
      "Nobody is watching this run overnight.",
    ]);
    const noRule = "This goal runs under Octoswarm: planners plan.\n\nThe user's choices for this run:\n- Codex plans\n\nAdd invoices to the billing UI. Include PDF export.";
    expect(runTitle({ goal: noRule })).toBe("Add invoices to the billing UI");
    expect(goalSummary(noRule, "Add invoices to the billing UI")).toBe("Include PDF export.");
  });

  it("falls back to the first sentence, cut at a word", () => {
    const title = runTitle({ goal: TODO_GOAL });
    expect(title).toBe("Build a todo CLI in TypeScript with add, list and done\u2026");
    expect(goalSummary(TODO_GOAL, title)).toBe("Store items in a JSON file.");
    expect(runTitle({ goal: "Please fix the flaky login test in auth/session.ts: it times out on CI." })).toBe("Fix the flaky login test in auth/session.ts");
    expect(runTitle({ goal: "   " })).toBe("Untitled run");
    expect(runTitle({ goal: "x".repeat(200) })).toHaveLength(60);
  });

  it("names new run ids after the title, not the preamble", () => {
    expect(newRunId(runTitle({ goal: PREAMBLE_GOAL }), new Date("2026-10-18T08:11:35Z"))).toBe("20261018-081135-nightjar");
  });

  it("reads the planner's title from plan output and folds it into the run state", () => {
    const plan = parsePlanOutput('```json\n{"title":"  Nightjar  campaign ","summary":"s","tasks":[]}\n```', { revision: 1, existingTaskIds: new Set(), profiles: new Set(["worker"]) });
    expect(plan.title).toBe("Nightjar campaign");
    expect(parsePlanOutput('{"summary":"s"}', { revision: 1, existingTaskIds: new Set(), profiles: new Set(["worker"]) }).title).toBeUndefined();

    const events = runEvents("r1", PREAMBLE_GOAL, [{ type: "plan_revised", revision: 1, trigger: "Initial planning.", agentId: "planner-1", summary: "Tests first.", title: "Nightjar campaign", added: [], cancelled: [], goalComplete: false, tasks: [] }]);
    const state = foldEvents(events.map((event, index) => ({ ...event, seq: index + 1, ts: "2026-10-18T10:00:00.000Z" }) as never));
    expect(runTitleOf(state)).toBe("Nightjar campaign");
    expect(state.plans).toEqual([expect.objectContaining({ revision: 1, trigger: "Initial planning.", summary: "Tests first.", title: "Nightjar campaign" })]);
    expect(runSummaryOf(state)).toMatch(/^You are building "NIGHTJAR"/);
  });
});

function runEvents(runId: string, goal: string, rest: RunEventInput[] = [], title?: string): RunEventInput[] {
  return [
    { type: "run_started", runId, goal, title, repo: "/repo", baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 1, budget: {} },
    { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
    ...rest,
  ];
}

function writeRun(project: string, runId: string, inputs: RunEventInput[]): string {
  const dir = join(project, ".octoswarm", "runs", runId);
  mkdirSync(dir, { recursive: true });
  const log = new EventLog(runPaths(dir).events);
  for (const input of inputs) log.append(input);
  writeFileSync(join(dir, "manifest.json"), "{}");
  return dir;
}

const servers: TrackerServer[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

async function serve(options: ConstructorParameters<typeof TrackerServer>[0]): Promise<string> {
  const server = new TrackerServer(options);
  servers.push(server);
  return server.listen();
}

describe("title API fields", () => {
  it("lists runs with their title and summary", async () => {
    const project = tempDir("octo-title-runs-");
    const ghost = writeRun(project, "20261018-081135-this-goal-runs-under-oct", runEvents("20261018-081135-this-goal-runs-under-oct", PREAMBLE_GOAL));
    const flagged = writeRun(project, "20261018-090000-flagged", runEvents("20261018-090000-flagged", TODO_GOAL, [], "Todo CLI"));
    const url = await serve({ port: 0, uiDir: tmpdir(), runDirs: [ghost, flagged], mode: "replay" });
    const runs = (await (await fetch(`${url}/api/runs`)).json()) as RunSummary[];
    const byId = Object.fromEntries(runs.map((run) => [run.runId, run]));
    expect(byId["20261018-081135-this-goal-runs-under-oct"]).toMatchObject({ title: "NIGHTJAR", summary: expect.stringMatching(/^An original first-person/) });
    expect(byId["20261018-090000-flagged"]).toMatchObject({ title: "Todo CLI", summary: expect.stringMatching(/^Build a todo CLI/) });
  });

  it("puts run titles and summaries in the projects overview", async () => {
    const root = tempDir("octo-title-overview-");
    writeRun(join(root, "nightjar-octo"), "20261018-081135-this-goal-runs-under-oct", runEvents("20261018-081135-this-goal-runs-under-oct", PREAMBLE_GOAL));
    const url = await serve({ port: 0, uiDir: tmpdir(), mode: "live", catalog: new ProjectCatalog({ registry: false, roots: [root] }) });
    const overview = (await (await fetch(`${url}/api/projects`)).json()) as Overview;
    const project = overview.projects.find((item) => item.id === "nightjar-octo");
    expect(project).toMatchObject({ runTitle: "NIGHTJAR", runSummary: expect.stringMatching(/^An original/) });
    expect(project?.runs[0]).toMatchObject({ title: "NIGHTJAR", summary: expect.stringMatching(/^An original/) });
  });
});
