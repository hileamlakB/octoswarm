import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, describeGates, finalGates, gateWarnings, mergeConfig, mergeGates, type Config } from "../src/config/config.js";
import { suggestGates } from "../src/config/suggest-gates.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { CommandGate, shardCommand } from "../src/gates/gate.js";
import { gatesSection, testTiersForBrief } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { taskHandoffStatusNote } from "../src/state/task-handoff-display.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);

function makeRepo(files: Record<string, string> = {}): string {
  const repo = tempDir("octo-gates-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

describe("gate configuration", () => {
  it("accepts shell commands as plain strings next to the object form", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { gates: ["has-commits", "pnpm test", { type: "command", run: "pnpm run lint", timeoutMinutes: 5 }] });
    expect(config.gates).toEqual([
      { type: "has-commits" },
      { type: "command", run: "pnpm test" },
      { type: "command", run: "pnpm run lint", timeoutMinutes: 5 },
    ]);
  });

  it("parses completion gates and rejects has-commits there", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { completionGates: ["pnpm run build", "pnpm test"] }).completionGates).toEqual([
      { type: "command", run: "pnpm run build" },
      { type: "command", run: "pnpm test" },
    ]);
    expect(() => mergeConfig(DEFAULT_CONFIG, { completionGates: ["has-commits"] })).toThrow(/only commands apply/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { gates: [""] })).toThrow(/must not be empty/);
    expect(DEFAULT_CONFIG.completionGates).toEqual([]);
  });

  it("warns when nothing tests a merge or the finished run, and not once both are set", () => {
    const gated = mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" } });
    const warnings = gateWarnings(gated);
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("Merges are only checked for commits");
    expect(warnings[0]).toContain("init");
    expect(warnings[1]).toContain("No completion gate");
    expect(gateWarnings(mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" }, gates: ["has-commits", "npm test"], completionGates: ["npm test"] }))).toEqual([]);
    expect(gateWarnings(mergeConfig(DEFAULT_CONFIG, { gates: ["has-commits", "npm test"], completionGates: ["npm test"] }))).toEqual([]);
  });
});

describe("suggestGates", () => {
  it("suggests the package.json checks with the repository's package manager", () => {
    const repo = tempDir("octo-suggest-");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { dev: "vite", build: "tsc && vite build", typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" } }));
    writeFileSync(join(repo, "pnpm-lock.yaml"), "");
    const suggestion = suggestGates(repo);
    expect(suggestion.gates).toEqual(["has-commits", "pnpm run typecheck", "pnpm run lint", "pnpm test"]);
    expect(suggestion.completionGates).toEqual(["pnpm run build", "pnpm test"]);
    expect(suggestion.sources[0]).toContain("typecheck, lint, test, build");
  });

  it("skips npm's placeholder test script", () => {
    const repo = tempDir("octo-suggest-");
    writeFileSync(join(repo, "package.json"), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1', build: "tsc" } }));
    expect(suggestGates(repo)).toMatchObject({ gates: ["has-commits"], completionGates: ["npm run build"] });
  });

  it("falls back to Makefile targets, then Cargo and Go", () => {
    const make = tempDir("octo-suggest-");
    writeFileSync(join(make, "Makefile"), "VAR := 1\nlint:\n\truff .\ntest: lint\n\tpytest\n");
    expect(suggestGates(make)).toMatchObject({ gates: ["has-commits", "make lint", "make test"], completionGates: ["make test"] });
    const cargo = tempDir("octo-suggest-");
    writeFileSync(join(cargo, "Cargo.toml"), "[package]\n");
    expect(suggestGates(cargo).completionGates).toEqual(["cargo build", "cargo test"]);
    const go = tempDir("octo-suggest-");
    writeFileSync(join(go, "go.mod"), "module x\n");
    expect(suggestGates(go).gates).toEqual(["has-commits", "go vet ./...", "go test ./..."]);
    expect(suggestGates(tempDir("octo-suggest-"))).toEqual({ gates: ["has-commits"], completionGates: [], sources: [] });
  });
});

describe("planner brief", () => {
  it("names the gates and keeps the final completion check away from workers", () => {
    const withGates = gatesSection({ gates: [{ type: "has-commits" }, { type: "command", run: "pnpm test" }], completionGates: [{ type: "command", run: "pnpm run build" }], tests: DEFAULT_CONFIG.tests });
    expect(withGates).toContain("has-commits, `pnpm test`");
    expect(withGates).toContain("completion gates on the integration branch: `pnpm run build`");
    expect(withGates).toContain("Do not hand the final completion check to a worker");
    const without = gatesSection(DEFAULT_CONFIG);
    expect(without).toContain("No completion gate is configured");
    expect(without).toContain("check it yourself on the next pass");
  });
});

describe("test tiers", () => {
  it("parses fast, merge and final, as one command or a list", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: ["has-commits", "pnpm run lint"],
      completionGates: ["pnpm run build"],
      tests: { fast: "pnpm vitest run --changed", merge: ["pnpm test", { run: "pnpm test:m", timeoutMinutes: 30 }], final: { run: "npx playwright test --shard={shard}/{total}", shards: 4 } },
    });
    expect(config.tests).toEqual({
      fast: ["pnpm vitest run --changed"],
      affected: [],
      smoke: [],
      merge: [
        { type: "command", run: "pnpm test" },
        { type: "command", run: "pnpm test:m", timeoutMinutes: 30 },
      ],
      final: [{ type: "command", run: "npx playwright test --shard={shard}/{total}", shards: 4 }],
    });
    expect(describeGates(mergeGates(config))).toBe("has-commits, `pnpm run lint`, `pnpm test`, `pnpm test:m`");
    expect(describeGates(finalGates(config))).toBe("`pnpm run build`, `npx playwright test --shard={shard}/{total}` (4 shards)");
    expect(gateWarnings(config)).toEqual([]);
    expect(DEFAULT_CONFIG.tests).toEqual({ fast: [], affected: [], smoke: [], merge: [], final: [] });
  });

  it("rejects unknown tiers, has-commits in a tier, and shards without a placeholder", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { unit: "pnpm test" } })).toThrow(/tests.unit is not a tier/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { merge: ["has-commits"] } })).toThrow(/only commands apply/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { fast: [""] } })).toThrow(/non-empty shell command/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { final: { run: "pnpm e2e", shards: 3 } } })).toThrow(/needs \{shard\}/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { tests: { final: { run: "pnpm e2e {shard}", shards: 1.5 } } })).toThrow(/whole number/);
  });

  it("tells workers to iterate with the fast tier and leave the rest to Octoswarm", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" }, tests: { fast: ["pnpm vitest run src/foo"], merge: "pnpm test", final: "pnpm e2e" } });
    expect(testTiersForBrief(config)).toEqual({ fast: "  - `pnpm vitest run src/foo`", merge: "`pnpm test`", final: "`pnpm e2e` run on the integration branch when the run completes" });
    expect(testTiersForBrief(mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" } }))).toEqual({ fast: undefined, merge: undefined, final: undefined });
    const section = gatesSection(config);
    expect(section).toContain("has-commits, `pnpm test`");
    expect(section).toContain("Workers iterate with `pnpm vitest run src/foo`");
    expect(section).toContain("do not ask workers to run the full or final test suites");
  });
});

describe("sharded command gates", () => {
  it("fills {shard} and {total} and runs the shards in parallel", async () => {
    expect(shardCommand("x --shard={shard}/{total} {shard}", 2, 4)).toBe("x --shard=2/4 2");
    const dir = tempDir("octo-shards-");
    const gate = new CommandGate('sleep 1; echo "{shard}/{total} $OCTOSWARM_SHARD" > out-{shard}', 30_000, 3);
    const started = Date.now();
    const result = await gate.check({ taskId: "t1", worktree: dir, baseRef: "HEAD", env: { PATH: process.env.PATH ?? "" } });
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(result).toEqual({ passed: true, detail: "exit 0 on all 3 shards" });
    expect([1, 2, 3].map((shard) => readFileSync(join(dir, `out-${shard}`), "utf8").trim())).toEqual(["1/3 1", "2/3 2", "3/3 3"]);
  });

  it("reports the pid of each command it starts, so its heavy slot can measure it", async () => {
    const pids: number[] = [];
    const result = await new CommandGate("true", 30_000, 2).check({ taskId: "t1", worktree: tempDir("octo-spawn-"), baseRef: "HEAD", env: { PATH: process.env.PATH ?? "" }, onSpawn: (pid) => pids.push(pid) });
    expect(result.passed).toBe(true);
    expect(pids).toHaveLength(2);
    expect(pids.every((pid) => Number.isInteger(pid) && pid > 0)).toBe(true);
  });

  it("fails when any shard fails and says which", async () => {
    const result = await new CommandGate("test {shard} -ne 2", 30_000, 3).check({ taskId: "t1", worktree: tempDir("octo-shards-"), baseRef: "HEAD", env: { PATH: process.env.PATH ?? "" } });
    expect(result.passed).toBe(false);
    expect(result.detail).toContain("shard 2/3: exit 1");
    expect(result.detail).not.toContain("shard 1/3");
  });
});

describe("octoswarm init", () => {
  const cli = (repo: string, ...args: string[]) =>
    execFileAsync(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "init", "--repo", repo, ...args], { env: { ...process.env, NO_COLOR: "1" } });

  it("writes a config with the suggested gates, and leaves an existing one alone", async () => {
    const repo = makeRepo({ "package.json": JSON.stringify({ scripts: { test: "node --test", build: "tsc" } }) });
    const first = await cli(repo);
    const path = join(repo, ".octoswarm", "config.json");
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ gates: ["has-commits", "npm test"], completionGates: ["npm run build", "npm test"] });
    expect(first.stdout).toContain("package.json scripts: test, build");

    writeFileSync(path, '{"concurrency": 2}\n');
    const second = await cli(repo);
    expect(readFileSync(path, "utf8")).toBe('{"concurrency": 2}\n');
    expect(second.stdout).toContain("left as is");
    expect(second.stdout).toContain('"npm test"');
  }, 60_000);
});

describe("completion gates in a run", () => {
  function setup(plan: PlanScript, overrides: Partial<Config>) {
    const repo = makeRepo();
    const adapter = new FakeAdapter(plan, defaultWork);
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker"];
  config.merge.mode = "gated";
    return { repo, adapter, options: { repo, config: { ...config, ...overrides }, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
  }
  const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });
  const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);

  it("does not complete on finishWhenDone until the completion gate passes; the failure goes to the planner", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [task("one")] } : { summary: "fix", finishWhenDone: true, tasks: [task("fixed")] };
    };
    const { options } = setup(plan, { completionGates: [{ type: "command", run: "test -f fixed.txt" }] });
    const orchestrator = await Orchestrator.create("Gated goal", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.reason).toContain("completion gates passed");
    const checks = eventsOf(orchestrator).filter((event) => event.type === "completion_gate");
    expect(checks.map((event) => event.type === "completion_gate" && event.passed)).toEqual([false, true]);
    expect(prompts[1]).toContain("The goal is not complete: completion gate command: test -f fixed.txt failed on the integration branch");
    expect(prompts[0]).toContain("`test -f fixed.txt`");
  }, 120_000);

  it("fails the run when the completion gate keeps failing", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "one", tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] });
    const { adapter, options } = setup(plan, { completionGates: [{ type: "command", run: "exit 3" }] });
    const orchestrator = await Orchestrator.create("Never accepted", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("completion gate command: exit 3 failed");
    expect(outcome.reason).toContain("3 times in a row");
    expect(eventsOf(orchestrator).filter((event) => event.type === "completion_gate")).toHaveLength(3);
    expect(adapter.calls.filter((call) => call.startsWith("plan:")).length).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it("does not rerun a gate that already passed on the same tree", async () => {
    const counter = join(tempDir("octo-reuse-"), "runs");
    const count = () => (existsSync(counter) ? readFileSync(counter, "utf8").split("\n").filter(Boolean).length : 0);
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
    const prompts: string[] = [];
    const work: WorkScript = async (taskId, request, onEvent) => {
      prompts.push(request.prompt);
      return defaultWork(taskId, request, onEvent);
    };
    const { repo, options } = setup(plan, { tests: { ...DEFAULT_CONFIG.tests, fast: ["test -f one.txt"], merge: [{ type: "command", run: `echo run >> ${counter}` }], final: [{ type: "command", run: `echo run >> ${counter}` }] } });
    const adapter = new FakeAdapter(plan, work);
    options.registry = new AdapterRegistry();
    options.registry.register(adapter);
    const orchestrator = await Orchestrator.create("Reused gate", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.reason).toContain("completion gates passed");
    expect(count()).toBe(1);
    const events = eventsOf(orchestrator);
    const merge = events.find((event) => event.type === "gate_result" && event.gate.startsWith("command:"));
    const final = events.find((event) => event.type === "completion_gate");
    expect(merge).toMatchObject({ passed: true });
    expect(merge?.type === "gate_result" && merge.reused).toBeFalsy();
    expect(final).toMatchObject({ passed: true, reused: true });
    expect(final?.type === "completion_gate" && final.tree).toBe(merge?.type === "gate_result" && merge.tree);
    expect(prompts[0]).toContain("Tests to iterate with:");
    expect(prompts[0]).toContain("`test -f one.txt`");
    expect(prompts[0]).toContain(`Octoswarm runs \`echo run >> ${counter}\` on it`);
    expect(existsSync(join(repo, "one.txt"))).toBe(true);
  }, 120_000);

  it("reuses passes from the failed attempt when the retry leaves the code unchanged", async () => {
    const dir = tempDir("octo-reuse-");
    const counter = join(dir, "runs");
    const flag = join(dir, "flag");
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
    const work: WorkScript = async (taskId, request) => {
      if (!existsSync(join(request.cwd, "one.txt"))) await commitFile(request.cwd, "one.txt", "one\n");
      writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
      return "handoff";
    };
    const { options } = setup(plan, { tests: { ...DEFAULT_CONFIG.tests, merge: [{ type: "command", run: `echo run >> ${counter}` }, { type: "command", run: `test -f ${flag} || { touch ${flag}; exit 1; }` }] } });
    options.registry = new AdapterRegistry();
    options.registry.register(new FakeAdapter(plan, work));
    const orchestrator = await Orchestrator.create("Flaky gate", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(readFileSync(counter, "utf8").split("\n").filter(Boolean)).toHaveLength(1);
    const counted = eventsOf(orchestrator).filter((event) => event.type === "gate_result" && event.gate.includes(counter));
    expect(counted.map((event) => event.type === "gate_result" && [event.passed, Boolean(event.reused)])).toEqual([
      [true, false],
      [true, true],
    ]);
  }, 120_000);

  it("records the missing-gate warnings on run_started", async () => {
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
    const { options } = setup(plan, {});
    const orchestrator = await Orchestrator.create("Ungated goal", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    const started = eventsOf(orchestrator).find((event) => event.type === "run_started");
    expect(started?.type === "run_started" && started.warnings).toHaveLength(2);
    const lines = started ? runEventLines(started) : [];
    expect(lines.filter((line) => line.level === "warn")).toHaveLength(2);
    expect(existsSync(join(options.repo, "one.txt"))).toBe(true);
  }, 120_000);
});

describe("gate log lines", () => {
  it("shows failed gates as warnings with their output", () => {
    const base = { seq: 3, ts: "2026-10-18T00:00:00Z" };
    const [failed] = runEventLines({ ...base, type: "completion_gate", gate: "command: pnpm test", passed: false, detail: "exit 1\n2 failed", sha: "abc" });
    expect(failed).toMatchObject({ level: "warn" });
    expect(failed?.text).toContain("completion gate command: pnpm test failed on the integration branch: exit 1");
    const [merge] = runEventLines({ ...base, type: "gate_result", taskId: "t1", gate: "command: pnpm test", passed: false, detail: "exit 1" });
    expect(merge?.text).toBe("gate command: pnpm test failed for t1: exit 1");
    const [reused] = runEventLines({ ...base, type: "completion_gate", gate: "command: pnpm test", passed: true, detail: "", sha: "abc", tree: "def", reused: true });
    expect(reused?.text).toBe("completion gate command: pnpm test passed on the integration branch (same tree passed earlier, not run again)");
  });

  it("shows handoff sync and check results", () => {
    const base = { seq: 4, ts: "2026-10-18T00:00:00Z", taskId: "t3", agentId: "t3-a1" };
    const [conflict] = runEventLines({
      ...base,
      type: "handoff_sync_result",
      mode: "merge",
      base: "octoswarm/run",
      outcome: "conflict",
      files: ["a.ts", "b.ts"],
      round: 1,
    });
    expect(conflict).toMatchObject({ level: "warn" });
    expect(conflict?.text).toBe("t3 handoff sync (merge from octoswarm/run): conflict in a.ts, b.ts (round 1)");
    const [check] = runEventLines({
      ...base,
      type: "handoff_check_result",
      gate: "command: npm run lint",
      name: "lint",
      passed: false,
      detail: "exit 1",
      round: 1,
    });
    expect(check?.text).toBe('handoff check lint failed for t3 (round 1): exit 1');
  });

  it("summarizes task handoff state for status output", () => {
    expect(
      taskHandoffStatusNote({
        status: "running",
        handoff: {
          agentId: "t1-a1",
          sync: { outcome: "conflict", base: "main", files: ["a.ts", "b.ts"], round: 0, seq: 1 },
        },
      }),
    ).toBe("handoff: sync conflict (2 files)");
    expect(
      taskHandoffStatusNote({
        status: "gating",
        handoff: {
          agentId: "t1-a1",
          check: { gate: "command: npm run lint", name: "lint", passed: false, round: 1, seq: 2 },
        },
      }),
    ).toBe('handoff: check "lint" failed (round 1)');
    expect(taskHandoffStatusNote({ status: "done", handoff: { agentId: "t1-a1", sync: { outcome: "conflict", base: "main", round: 0, seq: 1 } } })).toBeUndefined();
  });
});
