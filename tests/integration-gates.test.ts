import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type IntegrationGatesConfig } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { HeavySlots } from "../src/resources/heavy.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-integ-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript, integrationGates?: IntegrationGatesConfig) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.merge.mode = "gated";
  if (integrationGates) config.integrationGates = integrationGates;
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dir: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${dir}/${id}.txt`, ownedPaths: [`${dir}/**`], dependsOn, definitionOfDone: ["done"] });
const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);
const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
const command = (run: string) => ({ type: "command" as const, run });

const workIn =
  (dirs: Record<string, string>): WorkScript =>
  async (taskId, request) => {
    const dir = dirs[taskId] ?? "misc";
    mkdirSync(join(request.cwd, dir), { recursive: true });
    await commitFile(request.cwd, `${dir}/${taskId}.txt`, `${taskId}\n`);
    writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
    return "handoff";
  };

/** Passes once task two's merge is on the integration branch: it times out if merges wait for the check. */
const WAIT_FOR_MERGE_TWO =
  "for i in $(seq 600); do git log --format=%s $(git for-each-ref --format='%(refname)' 'refs/heads/octoswarm/*/integration') | grep -q 'merge two' && exit 0; sleep 0.2; done; exit 1";

const CHAIN = [task("one", "alpha"), task("two", "beta", ["one"]), task("three", "gamma", ["two"])];

describe("integration gates", () => {
  it("runs at completion, bisects a failure to the first bad merge and hands it back as a fix", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "chain", finishWhenDone: true, tasks: CHAIN };
      return { summary: "fix", finishWhenDone: true, tasks: [task("fixed", "fix")] };
    };
    const gate = command("test ! -f beta/two.txt || test -f fix/fixed.txt");
    const { options } = setup(plan, workIn({ one: "alpha", two: "beta", three: "gamma", fixed: "fix" }), { gates: [gate], onFail: "fix" });
    const orchestrator = await Orchestrator.create("Integration bisect", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const results = ofType(events, "integration_gate_result");
    expect(results.map((event) => [event.reason, event.passed])).toEqual([
      ["completion", false],
      ["completion", true],
    ]);
    const [bisect] = ofType(events, "integration_bisect_result");
    const two = ofType(events, "merge_succeeded").find((event) => event.taskId === "two");
    expect(bisect).toMatchObject({ culpritTaskId: "two", culpritSha: two?.sha, action: "fix", candidates: 3, gate: `command: ${gate.run}` });
    expect(bisect?.tests).toBeGreaterThan(0);
    expect(bisect?.tests).toBeLessThanOrEqual(3);
    const handedBack = prompts.find((prompt) => prompt.includes("the first bad one is"));
    expect(handedBack).toContain("from task two");
    expect(handedBack).toContain("Add a task that fixes it");
  }, 180_000);

  it("checks every N merges in the background without holding merges, and records the head as last green", async () => {
    const plan: PlanScript = () => ({ summary: "pair", finishWhenDone: true, tasks: [task("one", "alpha"), task("two", "beta", ["one"])] });
    const { options } = setup(plan, workIn({ one: "alpha", two: "beta" }), { gates: [command(WAIT_FOR_MERGE_TWO)], everyMerges: 1, onFail: "fix" });
    const orchestrator = await Orchestrator.create("Integration background", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const [first] = ofType(events, "integration_gate_started");
    expect(first?.reason).toBe("merges");
    const firstResult = ofType(events, "integration_gate_result").find((event) => event.sha === first?.sha);
    const merges = ofType(events, "merge_succeeded");
    expect(firstResult?.passed).toBe(true);
    expect(merges.some((merge) => merge.taskId === "two" && merge.seq > (first?.seq ?? 0) && merge.seq < (firstResult?.seq ?? 0))).toBe(true);
    const passed = ofType(events, "integration_gate_result").filter((event) => event.passed);
    expect(passed.at(-1)?.sha).toBe(merges.at(-1)?.sha);
    expect(passed.at(-1)?.merges).toBe(2);
  }, 180_000);

  it("reverts the culprit with onFail revert, then rechecks the reverted head", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "chain", finishWhenDone: true, tasks: CHAIN };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const { repo, options } = setup(plan, workIn({ one: "alpha", two: "beta", three: "gamma" }), { gates: [command("test ! -f beta/two.txt")], onFail: "revert" });
    const orchestrator = await Orchestrator.create("Integration revert", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    const [bisect] = ofType(events, "integration_bisect_result");
    expect(bisect).toMatchObject({ culpritTaskId: "two", action: "revert" });
    expect(bisect?.revertSha).toMatch(/^[0-9a-f]{40}$/);
    const results = ofType(events, "integration_gate_result");
    expect(results.at(-1)).toMatchObject({ sha: bisect?.revertSha, passed: true });
    expect(prompts.some((prompt) => prompt.includes("That merge was reverted on the integration branch"))).toBe(true);
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "main"], { cwd: repo, encoding: "utf8" });
    expect(files).toContain("alpha/one.txt");
    expect(files).toContain("gamma/three.txt");
    expect(files).not.toContain("beta/two.txt");
  }, 180_000);

  it("changes nothing when unset", async () => {
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one", "alpha")] });
    const { options } = setup(plan, workIn({ one: "alpha" }));
    const orchestrator = await Orchestrator.create("Integration unset", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(eventsOf(orchestrator).filter((event) => event.type.startsWith("integration_"))).toEqual([]);
  }, 120_000);
});

describe("integration check slots", () => {
  it("gives integration checks a lane of their own, outside maxGates", async () => {
    const slots = new HeavySlots(1, () => ({ level: "ok", usedBytes: 0, softBytes: 1e12, maxGates: 1 }));
    const integration = await slots.acquire("i1", "integration check", { gate: true, lane: "integration" }, 10);
    const merge = await slots.acquire("m1", "merge check", { gate: true }, 10);
    expect(integration).toBeDefined();
    expect(merge).toBeDefined();
    expect(await slots.acquire("m2", "merge check", { gate: true }, 10)).toBeUndefined();
    expect(await slots.acquire("i2", "integration check", { gate: true, lane: "integration" }, 10)).toBeUndefined();
    slots.cancel("m2");
    slots.cancel("i2");
  });
});
