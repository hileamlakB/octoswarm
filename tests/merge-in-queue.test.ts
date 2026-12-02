import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { foldEvents, integrationStatusLine, type RunState } from "../src/state/run-state.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);

function makeRepo(): string {
  const repo = tempDir("octo-queue-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

/** A run on the default merge mode ("mergeInQueue"), with `tune` applied to its config. */
function setup(plan: PlanScript, work: WorkScript, tune: (config: Config) => void = () => undefined) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  tune(config);
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

/** Promotions only when the run completes. */
const atCompletion = (config: Config): void => {
  config.merge.promote = { onIdle: false, onFail: "report" };
};

const task = (id: string, dir: string, dependsOn: string[] = [], objective = `Create ${dir}/${id}.txt`) => ({ id, title: `Build ${id}`, objective, ownedPaths: [`${dir}/**`], dependsOn, definitionOfDone: ["done"] });
const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);
const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
const command = (run: string) => ({ type: "command" as const, run });
const tip = (repo: string, ref: string) => execFileSync("git", ["rev-parse", ref], { cwd: repo, encoding: "utf8" }).trim();
const filesOn = (repo: string, ref: string) => execFileSync("git", ["ls-tree", "-r", "--name-only", ref], { cwd: repo, encoding: "utf8" });

const workIn =
  (dirs: Record<string, string>, seen: Record<string, string[]> = {}): WorkScript =>
  async (taskId, request) => {
    seen[taskId] = execFileSync("git", ["ls-files"], { cwd: request.cwd, encoding: "utf8" }).split("\n").filter(Boolean);
    const dir = dirs[taskId] ?? "misc";
    mkdirSync(join(request.cwd, dir), { recursive: true });
    await commitFile(request.cwd, `${dir}/${taskId}.txt`, `${taskId}\n`);
    writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
    return "handoff";
  };

/** Every commit the base branch moved to passed the promotion gates. */
function expectOnlyGreenLanded(events: RunEvent[]): void {
  const green = new Set(ofType(events, "integration_gate_result").filter((event) => event.passed).map((event) => event.sha));
  const landed = ofType(events, "landed");
  expect(landed.length).toBeGreaterThan(0);
  for (const event of landed) expect(green.has(event.toSha)).toBe(true);
}

const expectReplayMatches = (events: RunEvent[], live: RunState): void => {
  const replayed = foldEvents(events).integrationGates;
  expect(replayed).toEqual(live.integrationGates);
  expect(integrationStatusLine({ integrationGates: replayed })).toContain("queue:");
};

const CHAIN = [task("one", "alpha"), task("two", "beta", ["one"]), task("three", "gamma", ["two"])];

/** How many promotion failure reports the planner got. */
const reportsIn = (prompts: string[]): number => prompts.join("\n").split('Promotion gate "').length - 1;
const revertsOn = (repo: string, ref: string): string[] => execFileSync("git", ["log", "--format=%s", ref], { cwd: repo, encoding: "utf8" }).split("\n").filter((subject) => subject.startsWith("Revert"));

/** `work`, except the task `fix` deletes `beta/two.txt`. */
const withFix =
  (work: WorkScript): WorkScript =>
  async (taskId, request, onEvent) => {
    if (taskId !== "fix") return work(taskId, request, onEvent);
    // Async: the commit hook calls back into this process.
    await execFileAsync("git", ["rm", "-q", "beta/two.txt"], { cwd: request.cwd });
    await execFileAsync("git", ["-c", "user.name=fake", "-c", "user.email=fake@test", "commit", "-q", "-m", "remove beta/two.txt"], { cwd: request.cwd });
    writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nRemoved beta/two.txt.\n");
    return "handoff";
  };

describe("merge mode mergeInQueue (the default)", () => {
  it("merges finished branches at once, checked only for commits, so dependents build on them", async () => {
    const seen: Record<string, string[]> = {};
    const plan: PlanScript = () => ({ summary: "pair", finishWhenDone: true, tasks: [task("one", "alpha"), task("two", "beta", ["one"])] });
    const { repo, options } = setup(plan, workIn({ one: "alpha", two: "beta" }, seen), (config) => {
      atCompletion(config);
      config.gates = ["has-commits", "test -f alpha/one.txt"].map((gate) => (gate === "has-commits" ? { type: "has-commits" as const } : command(gate)));
      config.tests.merge = [command("test -f beta/two.txt")];
    });
    const orchestrator = await Orchestrator.create("Queue lands at once", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(ofType(events, "run_started")[0]?.mergeMode).toBe("mergeInQueue");
    const gates = ofType(events, "gate_result");
    expect(gates.map((event) => [event.taskId, event.gate, event.passed])).toEqual([
      ["one", "has-commits", true],
      ["two", "has-commits", true],
    ]);
    expect(ofType(events, "merge_batch_started")).toEqual([]);
    expect(seen.two).toContain("alpha/one.txt");
    // Branch one alone fails `test -f beta/two.txt`, yet it merged: only the promotion runs the gates, on the full queue.
    const started = ofType(events, "integration_gate_started");
    expect(started.map((event) => [event.reason, event.merges])).toEqual([["completion", 2]]);
    expect(started[0]?.gates).toEqual(["command: test -f alpha/one.txt", "command: test -f beta/two.txt"]);
    const [promoted] = ofType(events, "promoted");
    expect(promoted).toMatchObject({ landed: true, branch: "main" });
    expect(tip(repo, "main")).toBe(promoted?.sha);
    expectOnlyGreenLanded(events);
  }, 180_000);

  it("promotes the queue head on a cadence while the run goes on, and main advances to each green head", async () => {
    const plan: PlanScript = () => ({ summary: "chain", finishWhenDone: true, tasks: CHAIN });
    const { repo, options } = setup(plan, workIn({ one: "alpha", two: "beta", three: "gamma" }), (config) => {
      config.merge.promote = { everyMerges: 1, onIdle: false, onFail: "report" };
      config.tests.merge = [command("test -f alpha/one.txt")];
    });
    const orchestrator = await Orchestrator.create("Queue promotes", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const promoted = ofType(events, "promoted");
    const finished = ofType(events, "run_finished")[0];
    expect(promoted.length).toBeGreaterThan(1);
    expect(promoted.every((event) => event.landed)).toBe(true);
    const midRun = promoted.filter((event) => ofType(events, "integration_gate_started").some((start) => start.sha === event.sha && start.reason === "merges"));
    expect(midRun.length).toBeGreaterThan(0);
    const lastMerge = ofType(events, "merge_succeeded").at(-1);
    expect(midRun.some((event) => event.seq < (lastMerge?.seq ?? 0))).toBe(true);
    expect(promoted.every((event) => event.seq < (finished?.seq ?? 0))).toBe(true);
    expect(tip(repo, "main")).toBe(outcome.state.integrationGates.lastGreenSha);
    expect(tip(repo, "main")).toBe(finished?.integrationSha);
    expectOnlyGreenLanded(events);
    expectReplayMatches(events, outcome.state);
  }, 180_000);

  it("reports a failed promotion once with the merges since last green, reverts nothing, and a later green promotion advances main", async () => {
    const prompts: string[] = [];
    const mainAtReport: string[] = [];
    let repoDir = "";
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (prompt.includes('Promotion gate "')) mainAtReport.push(tip(repoDir, "main"));
      if (revision === 1) return { summary: "chain", finishWhenDone: true, tasks: CHAIN };
      // Insisting on the same head re-tests it at completion: it fails the same way and is not reported again.
      if (revision === 2) return { summary: "insist", goalComplete: true, tasks: [] };
      if (revision === 3) return { summary: "fix", finishWhenDone: true, tasks: [task("fix", "beta", [], "Delete beta/two.txt")] };
      return { summary: "stop", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan, withFix(workIn({ one: "alpha", two: "beta", three: "gamma" })), (config) => {
      atCompletion(config);
      config.tests.merge = [command("test ! -f beta/two.txt")];
    });
    repoDir = repo;
    const base = tip(repo, "main");
    const orchestrator = await Orchestrator.create("Queue reports", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const results = ofType(events, "integration_gate_result");
    expect(results.map((event) => [event.reason, event.passed])).toEqual([
      ["completion", false],
      ["completion", false],
      ["completion", true],
    ]);
    expect(results[1]?.sha).toBe(results[0]?.sha);
    expect(ofType(events, "integration_bisect_result")).toEqual([]);
    expect(revertsOn(repo, outcome.state.integrationBranch)).toEqual([]);

    // One report for the failing head, sent while main stayed at the last green commit (the base here).
    expect(reportsIn(prompts)).toBe(1);
    expect(mainAtReport).toEqual([base]);
    const report = prompts.find((prompt) => prompt.includes('Promotion gate "'))!;
    const head = results[0]!.sha;
    expect(report).toContain(`Promotion gate "command: test ! -f beta/two.txt" failed on the integration branch (the merge queue) at ${head.slice(0, 10)}`);
    expect(report).toContain(`Nothing was promoted or reverted: the base branch stays at the run's base commit ${base.slice(0, 10)}`);
    expect(report).toContain("Merged since the run's base commit (3):");
    const merges = ofType(events, "merge_succeeded");
    for (const merge of merges.filter((event) => CHAIN.some((spec) => spec.id === event.taskId))) {
      expect(report).toContain(`- ${merge.sha.slice(0, 10)} task ${merge.taskId} ("Build ${merge.taskId}"), branch ${merge.branch}`);
    }
    expect(report).toContain("Gate output:");

    // The fix merged on top of the failing head; its green promotion advanced main.
    const promoted = ofType(events, "promoted");
    expect(promoted.map((event) => event.sha)).toEqual([results[2]?.sha]);
    expect(tip(repo, "main")).toBe(results[2]?.sha);
    expectOnlyGreenLanded(events);
    const files = filesOn(repo, "main");
    for (const file of ["alpha/one.txt", "gamma/three.txt"]) expect(files).toContain(file);
    expect(files).not.toContain("beta/two.txt");
    expect(outcome.state.integrationGates.lastFailure).toBeUndefined();
    expectReplayMatches(events, outcome.state);
  }, 180_000);

  it("keeps main at the last green commit while later heads fail, with one report per failing head", async () => {
    const prompts: string[] = [];
    const mainAtReport: string[] = [];
    let repoDir = "";
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (prompt.includes('Promotion gate "')) mainAtReport.push(tip(repoDir, "main"));
      if (revision === 1) return { summary: "chain", finishWhenDone: true, tasks: CHAIN };
      if (revision === 2) return { summary: "fix", finishWhenDone: true, tasks: [task("fix", "beta", [], "Delete beta/two.txt")] };
      return { summary: "stop", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan, withFix(workIn({ one: "alpha", two: "beta", three: "gamma" })), (config) => {
      config.merge.promote = { everyMerges: 1, onIdle: false, onFail: "report" };
      config.tests.merge = [command("test ! -f beta/two.txt")];
    });
    repoDir = repo;
    const orchestrator = await Orchestrator.create("Queue keeps last green", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const results = ofType(events, "integration_gate_result");
    const failed = results.filter((event) => !event.passed);
    expect(failed.length).toBeGreaterThan(0);
    // One report per failing head; a later head's report can still be pending when the fix lands green and the run finishes.
    const reported = prompts.join("\n").match(/Promotion gate "[^"]+" failed on the integration branch \(the merge queue\) at [0-9a-f]+/g) ?? [];
    expect(new Set(reported).size).toBe(reported.length);
    expect(reported[0]).toContain(failed[0]!.sha.slice(0, 10));
    expect(reported.length).toBeLessThanOrEqual(new Set(failed.map((event) => `${event.sha} ${event.gate}`)).size);
    // Merge one's head was green and landed; main stayed there through every failure.
    const firstGreen = results.find((event) => event.passed)!;
    expect(firstGreen.seq).toBeLessThan(failed[0]!.seq);
    expect(new Set(mainAtReport)).toEqual(new Set([firstGreen.sha]));
    expect(prompts.find((prompt) => prompt.includes('Promotion gate "'))).toContain(`the base branch stays at the last green commit ${firstGreen.sha.slice(0, 10)}`);
    expect(ofType(events, "integration_bisect_result")).toEqual([]);
    expect(revertsOn(repo, "main")).toEqual([]);
    expect(tip(repo, "main")).toBe(outcome.state.integrationGates.lastGreenSha);
    expect(tip(repo, "main")).toBe(ofType(events, "run_finished")[0]?.integrationSha);
    expectOnlyGreenLanded(events);
    expectReplayMatches(events, outcome.state);
  }, 180_000);

  it("promotes every 6 merges by default", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
    const tasks = ids.map((id, index) => task(id, id, index > 0 ? [ids[index - 1]!] : []));
    const plan: PlanScript = () => ({ summary: "seven", finishWhenDone: true, tasks });
    const { options } = setup(plan, workIn(Object.fromEntries(ids.map((id) => [id, id]))), (config) => {
      config.merge.promote.onIdle = false;
      config.tests.merge = [command("test -f README.md")];
    });
    expect(options.config.merge.promote.everyMerges).toBe(6);
    expect(options.config.merge.promote.everyMinutes).toBeUndefined();
    const orchestrator = await Orchestrator.create("Queue cadence", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const started = ofType(events, "integration_gate_started");
    const sixth = ofType(events, "merge_succeeded")[5]!;
    const byMerges = started.filter((event) => event.reason === "merges");
    expect(byMerges.length).toBe(1);
    expect(byMerges[0]!.merges).toBeGreaterThanOrEqual(6);
    expect(byMerges[0]!.seq).toBeGreaterThan(sixth.seq);
    expect(started.every((event) => event.reason === "merges" || event.reason === "completion")).toBe(true);
    expect(started[0]).toBe(byMerges[0]);
    expectReplayMatches(events, outcome.state);
  }, 180_000);

  it("completes only after a green promotion of the final head, and lands nothing else", async () => {
    const prompts: string[] = [];
    let revisions = 0;
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      revisions = revision;
      if (revision === 1) return { summary: "one", finishWhenDone: true, tasks: [task("one", "alpha")] };
      if (revision === 2) return { summary: "fix", finishWhenDone: true, tasks: [task("fixed", "fix")] };
      return { summary: "stop", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan, workIn({ one: "alpha", fixed: "fix" }), (config) => {
      atCompletion(config);
      config.tests.merge = [command("test -f fix/fixed.txt")];
    });
    const base = tip(repo, "main");
    const orchestrator = await Orchestrator.create("Queue completion", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.reason).toContain("completion gates passed");
    const events = eventsOf(orchestrator);
    const results = ofType(events, "integration_gate_result");
    expect(results[0]).toMatchObject({ reason: "completion", passed: false });
    expect(results.at(-1)).toMatchObject({ reason: "completion", passed: true });
    // The failing final head goes to the planner as a report (with the merge list), and the run goes on.
    expect(ofType(events, "integration_bisect_result")).toEqual([]);
    expect(prompts.some((prompt) => prompt.includes("The goal is not complete"))).toBe(true);
    const report = prompts.find((prompt) => prompt.includes('Promotion gate "'));
    expect(report).toContain("Nothing was promoted or reverted");
    expect(report).toContain('task one ("Build one")');
    expect(revisions).toBeGreaterThanOrEqual(2);
    const promoted = ofType(events, "promoted");
    const finished = ofType(events, "run_finished")[0];
    expect(promoted).toHaveLength(1);
    expect(promoted.at(-1)?.sha).toBe(finished?.integrationSha);
    expect(promoted.at(-1)?.seq).toBeLessThan(finished?.seq ?? 0);
    expect(tip(repo, "main")).toBe(finished?.integrationSha);
    expect(tip(repo, "main")).not.toBe(base);
    expectOnlyGreenLanded(events);
  }, 180_000);

  it("keeps merges untested until completion when no gate is configured, as before", async () => {
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one", "alpha")] });
    const { repo, options } = setup(plan, workIn({ one: "alpha" }));
    const orchestrator = await Orchestrator.create("Queue without gates", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(events.some((event) => event.type.startsWith("integration_") || event.type === "promoted")).toBe(false);
    expect(tip(repo, "main")).toBe(ofType(events, "run_finished")[0]?.integrationSha);
  }, 180_000);
});

describe('merge mode "gated"', () => {
  it("gates every branch before it merges, and never promotes", async () => {
    const plan: PlanScript = () => ({ summary: "pair", finishWhenDone: true, tasks: [task("one", "alpha"), task("two", "beta", ["one"])] });
    const { repo, options } = setup(plan, workIn({ one: "alpha", two: "beta" }), (config) => {
      config.merge.mode = "gated";
      config.tests.merge = [command("test -n \"$(git ls-files alpha beta)\"")];
    });
    const orchestrator = await Orchestrator.create("Gated", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(ofType(events, "run_started")[0]?.mergeMode).toBeUndefined();
    const commandGates = ofType(events, "gate_result").filter((event) => event.gate.startsWith("command: "));
    expect(commandGates.filter((event) => event.passed && !event.reused).map((event) => event.taskId).sort()).toEqual(["one", "two"]);
    expect(events.some((event) => event.type.startsWith("integration_") || event.type === "promoted")).toBe(false);
    expect(outcome.state.integrationGates.mode).toBe("gated");
    expect(integrationStatusLine(outcome.state)).toBeUndefined();
    expect(existsSync(join(repo, "alpha", "one.txt"))).toBe(true);
  }, 180_000);
});
