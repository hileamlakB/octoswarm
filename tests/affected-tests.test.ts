import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, gateWarnings, mergeConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { affectedForPaths, selectAffected, shellQuote } from "../src/gates/affected.js";
import { gatesSection, testTiersForBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const MISSIONS = {
  affected: [
    { paths: "src/missions/m3/**", run: "npm run test -- m3" },
    { paths: ["src/**/*.ts"], run: "npx vitest related --run {changedFiles}", timeoutMinutes: 5 },
  ],
  smoke: "npm run test:smoke",
  final: [{ run: "npx playwright test --shard={shard}/{total}", shards: 4 }],
  finalEvery: 3,
};

describe("tests.affected configuration", () => {
  it("parses path mappings, smoke and finalEvery", () => {
    const { tests } = mergeConfig(DEFAULT_CONFIG, { tests: MISSIONS });
    expect(tests.affected).toEqual([
      { paths: ["src/missions/m3/**"], run: ["npm run test -- m3"] },
      { paths: ["src/**/*.ts"], run: ["npx vitest related --run {changedFiles}"], timeoutMinutes: 5 },
    ]);
    expect(tests.smoke).toEqual([{ type: "command", run: "npm run test:smoke" }]);
    expect(tests.finalEvery).toBe(3);
    expect(gateWarnings(mergeConfig(DEFAULT_CONFIG, { tests: { affected: MISSIONS.affected, final: "npm test" } }))).toEqual([]);
  });

  it("rejects mappings without paths or commands, bad globs and fractional finalEvery", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { affected: [{ run: "npm test" }] } })).toThrow(/paths must list at least one/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { affected: [{ paths: "src/**" }] } })).toThrow(/run must list at least one/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { affected: [{ paths: "../x", run: "t" }] } })).toThrow(/escapes the repository/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { affected: [{ paths: "x", run: "t", cmd: "y" }] } })).toThrow(/cmd is not a setting/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { finalEvery: 1.5 } })).toThrow(/whole number/);
  });
});

describe("selecting affected tests", () => {
  const { tests } = mergeConfig(DEFAULT_CONFIG, { tests: MISSIONS });

  it("gives each changed file to the first mapping that covers it and fills in {changedFiles}", () => {
    const selection = selectAffected(tests.affected, ["src/missions/m3/guard.ts", "src/core/sim.ts", "src/ui/it's.ts", "README.md"]);
    expect(selection.gates).toEqual([
      { type: "command", run: "npm run test -- m3" },
      { type: "command", run: "npx vitest related --run src/core/sim.ts 'src/ui/it'\\''s.ts'", timeoutMinutes: 5 },
    ]);
    expect(selection.unmapped).toEqual(["README.md"]);
    expect(selectAffected(tests.affected, ["docs/a.md"]).gates).toEqual([]);
    expect(shellQuote("a b")).toBe("'a b'");
  });

  it("lists the mappings that overlap a task's owned paths", () => {
    expect(affectedForPaths(tests.affected, ["src/missions/m3/**"]).map((entry) => entry.run[0])).toEqual(["npm run test -- m3", "npx vitest related --run {changedFiles}"]);
    expect(affectedForPaths(tests.affected, ["docs/**"])).toEqual([]);
  });

  it("tells workers to iterate with the mapped tests and never the browser suite", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { tests: MISSIONS, merge: { mode: "gated" } });
    const brief = testTiersForBrief(config, ["src/missions/m3/**"]);
    expect(brief.fast).toContain("`npm run test -- m3` (covers `src/missions/m3/**`)");
    expect(brief.fast).toContain("with {changedFiles} replaced by the files you changed");
    expect(brief.merge).toBe("the tests mapped to the files you changed, then `npm run test:smoke`");
    expect(brief.final).toBe("`npx playwright test --shard={shard}/{total}` (4 shards) run on the integration branch when the run completes and after every 3 merges");
    expect(gatesSection(config)).toContain("plus the tests mapped to the files it changed");
    expect(gatesSection(config)).toContain("give tasks precise ownedPaths");
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-affected-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript, tests: Partial<Config["tests"]>) {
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
  config.tests = { ...config.tests, ...tests };
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dir: string) => ({ id, title: `Build ${id}`, objective: `Create ${dir}/${id}.txt`, ownedPaths: [`${dir}/**`], dependsOn: [], definitionOfDone: ["done"] });
const lines = (file: string) => (existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : []);
const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);

const workIn =
  (dirs: Record<string, string>, prompts: string[] = []): WorkScript =>
  async (taskId, request) => {
    prompts.push(request.prompt);
    const dir = dirs[taskId] ?? "misc";
    mkdirSync(join(request.cwd, dir), { recursive: true });
    await commitFile(request.cwd, `${dir}/${taskId}.txt`, `${taskId}\n`);
    writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
    return "handoff";
  };

describe("affected tests in a run", () => {
  it("runs only the tests mapped to what a branch changed, plus smoke", async () => {
    const out = join(tempDir("octo-affected-out-"), "runs");
    const prompts: string[] = [];
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one", "alpha")] });
    const { options } = setup(plan, workIn({ one: "alpha" }, prompts), {
      affected: [
        { paths: ["alpha/**"], run: [`echo alpha {changedFiles} >> ${out}`] },
        { paths: ["beta/**"], run: [`echo beta >> ${out}`] },
      ],
      smoke: [{ type: "command", run: `echo smoke >> ${out}` }],
    });
    const orchestrator = await Orchestrator.create("Affected only", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(lines(out)).toEqual(["alpha alpha/one.txt", "smoke"]);
    const selected = eventsOf(orchestrator).find((event) => event.type === "tests_selected");
    expect(selected).toMatchObject({ taskId: "one", files: 1, commands: [`echo alpha alpha/one.txt >> ${out}`], unmapped: [] });
    expect(prompts[0]).toContain(`\`echo alpha {changedFiles} >> ${out}\`, with {changedFiles} replaced by the files you changed (covers \`alpha/**\`)`);
    expect(prompts[0]).not.toContain("echo beta");
    expect(prompts[0]).toContain("Do not run the full suite or a browser or end-to-end suite yourself unless your task is that final verification");
  }, 120_000);

  it("runs the final checks every N merges and sends a failure to the planner", async () => {
    const out = join(tempDir("octo-affected-out-"), "final");
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "two", tasks: [task("one", "alpha"), { ...task("two", "beta"), dependsOn: ["one"] }] };
      if (revision === 2) return { summary: "fix", finishWhenDone: true, tasks: [task("fixed", "fix")] };
      return { summary: "done", goalComplete: true, tasks: [] };
    };
    const { options } = setup(plan, workIn({ one: "alpha", two: "beta", fixed: "fix" }), {
      final: [{ type: "command", run: `echo final >> ${out}; test -f beta/two.txt || exit 0; test -f fix/fixed.txt` }],
      finalEvery: 1,
    });
    const orchestrator = await Orchestrator.create("Periodic final", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const finals = eventsOf(orchestrator).filter((event) => event.type === "completion_gate");
    const periodic = finals.filter((event) => event.type === "completion_gate" && event.afterMerges !== undefined);
    expect(periodic.map((event) => event.type === "completion_gate" && [event.afterMerges, event.passed])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect(prompts.some((prompt) => prompt.includes("The final checks failed on the integration branch after 2 merges"))).toBe(true);
    const [line] = periodic[1] ? runEventLines(periodic[1]) : [];
    expect(line?.text).toContain("after 2 merges failed on the integration branch");
  }, 180_000);
});
