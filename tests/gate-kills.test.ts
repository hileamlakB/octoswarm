import { execFile, execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { CommandGate, killOf } from "../src/gates/gate.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { killGuardDir } from "../src/processes/kill-guard.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const execFileAsync = promisify(execFile);
const env = { PATH: process.env.PATH ?? "" };
const check = (worktree: string) => ({ taskId: "t1", worktree, baseRef: "HEAD", env });

describe("gate steps killed by a signal", () => {
  it("classifies SIGTERM/SIGKILL and exit 143/137 as kills, nothing else", () => {
    expect(killOf(null, "SIGTERM")).toEqual({ signal: "SIGTERM" });
    expect(killOf(null, "SIGKILL")).toEqual({ signal: "SIGKILL" });
    expect(killOf(143, null)).toEqual({ signal: "SIGTERM", exitCode: 143 });
    expect(killOf(137, null)).toEqual({ signal: "SIGKILL", exitCode: 137 });
    expect(killOf(1, null)).toBeUndefined();
    expect(killOf(null, "SIGSEGV")).toBeUndefined();
  });

  it("marks a command killed from outside, but not a failure or its own timeout", async () => {
    const dir = tempDir("octo-killed-");
    const self = await new CommandGate("echo before; kill -TERM $$", 30_000).check(check(dir));
    expect(self).toMatchObject({ passed: false, killed: { signal: "SIGTERM" } });
    const child = await new CommandGate("sleep 30 & p=$!; kill -KILL $p; wait $p", 30_000).check(check(dir));
    expect(child).toMatchObject({ passed: false, killed: { signal: "SIGKILL", exitCode: 137 } });
    expect((await new CommandGate("exit 1", 30_000).check(check(dir))).killed).toBeUndefined();
    const timedOut = await new CommandGate("sleep 30", 300).check(check(dir));
    expect(timedOut.detail).toContain("timed out");
    expect(timedOut.killed).toBeUndefined();
  }, 60_000);

  it("counts a sharded gate as killed only when no shard failed on its own", async () => {
    const dir = tempDir("octo-killed-shards-");
    expect((await new CommandGate('[ {shard} = 1 ] && kill -TERM $$; true', 30_000, 2).check(check(dir))).killed).toEqual({ signal: "SIGTERM" });
    expect((await new CommandGate('[ {shard} = 1 ] && kill -TERM $$; exit 1', 30_000, 2).check(check(dir))).killed).toBeUndefined();
  }, 60_000);

  it("logs a readable line for gate_killed", () => {
    const [line] = runEventLines({ seq: 1, ts: "2026-10-19T00:00:00.000Z", type: "gate_killed", taskId: "_integration-check", gate: "command: tools/check.sh", signal: "SIGTERM", exitCode: 143, attempt: 1, retrying: true });
    expect(line?.text).toBe("command: tools/check.sh on _integration-check was killed by SIGTERM from outside Octoswarm; running it again (run 2)");
  });
});

function makeRepo(): string {
  const repo = tempDir("octo-kills-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript, tune: (config: Config) => void) {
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

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: ["done"] });
const eventsOf = (orchestrator: Orchestrator): RunEvent[] => readEvents(runPaths(orchestrator.runDir).events);
const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
const write: WorkScript = async (taskId, request) => {
  await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
  writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
  return "handoff";
};
const once: PlanScript = (revision) => (revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] });
/** A gate command that kills its own shell with SIGTERM the first `times` runs, then passes. */
function killedFirst(times: number): string {
  const dir = tempDir("octo-kill-count-");
  return `n=$(cat ${dir}/n 2>/dev/null || echo 0); echo $((n + 1)) > ${dir}/n; [ "$n" -ge ${times} ] || kill -TERM $$`;
}

describe("gates retry a step something else killed", () => {
  it("re-runs a killed promotion gate and promotes on the pass (mergeInQueue)", async () => {
    const { repo, options } = setup(once, write, (config) => {
      config.merge.promote = { onIdle: false, onFail: "report" };
      config.tests.merge = [{ type: "command", run: killedFirst(1) }];
    });
    const orchestrator = await Orchestrator.create("Killed promotion", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(ofType(events, "gate_killed")).toEqual([expect.objectContaining({ taskId: "_integration-check", signal: "SIGTERM", attempt: 1, retrying: true })]);
    expect(ofType(events, "integration_gate_result").map((event) => event.passed)).toEqual([true]);
    expect(ofType(events, "promoted")).toHaveLength(1);
    expect(execFileSync("git", ["ls-tree", "--name-only", "main"], { cwd: repo, encoding: "utf8" })).toContain("one.txt");
  }, 120_000);

  it("re-runs a killed merge gate in gated mode", async () => {
    const { options } = setup(once, write, (config) => {
      config.merge.mode = "gated";
      config.tests.merge = [{ type: "command", run: killedFirst(2) }];
    });
    const orchestrator = await Orchestrator.create("Killed merge gate", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(ofType(events, "gate_killed").map((event) => [event.taskId, event.attempt, event.retrying])).toEqual([
      ["one", 1, true],
      ["one", 2, true],
    ]);
    expect(ofType(events, "gate_result").filter((event) => event.gate.startsWith("command: ")).map((event) => event.passed)).toEqual([true]);
    expect(outcome.state.tasks.one?.status).toBe("done");
  }, 120_000);

  it("re-runs a killed handoff check instead of sending the worker back", async () => {
    const { options } = setup(once, write, (config) => {
      config.handoff = { ...config.handoff, sync: "off", checks: [{ type: "command", run: killedFirst(1) }] };
    });
    const orchestrator = await Orchestrator.create("Killed handoff check", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const events = eventsOf(orchestrator);
    expect(ofType(events, "gate_killed")).toEqual([expect.objectContaining({ taskId: "one", retrying: true })]);
    expect(ofType(events, "handoff_check_result").map((event) => event.passed)).toEqual([true]);
    expect(ofType(events, "continuation_requested").filter((event) => event.reason === "handoff_check")).toEqual([]);
  }, 120_000);

  it("fails a gate that is killed on every run, saying so", async () => {
    const { options } = setup(once, write, (config) => {
      config.merge.mode = "gated";
      config.maxAttempts = 1;
      config.tests.merge = [{ type: "command", run: "kill -TERM $$" }];
    });
    const orchestrator = await Orchestrator.create("Always killed", options);
    const outcome = await orchestrator.execute();

    const events = eventsOf(orchestrator);
    expect(ofType(events, "gate_killed").map((event) => [event.attempt, event.retrying])).toEqual([
      [1, true],
      [2, true],
      [3, false],
    ]);
    const failed = ofType(events, "gate_result").find((event) => !event.passed);
    expect(failed?.detail).toContain("Killed by SIGTERM from outside Octoswarm on 3 runs in a row");
    expect(outcome.state.tasks.one?.status).not.toBe("done");
  }, 120_000);
});

describe("agents' pkill cannot reach gate commands", () => {
  it("puts the guard first on agents' PATH, and a worker's pkill -f leaves a running promotion gate alone", async () => {
    const dir = tempDir("octo-guard-run-");
    const script = join(dir, "gate-check.sh");
    writeFileSync(script, `touch ${dir}/started\nsleep 4\n`);
    const seen: { path?: string; owner?: string; pkill?: { code: number; stderr: string } } = {};
    const plan: PlanScript = (revision) =>
      revision === 1 ? { summary: "two", finishWhenDone: true, tasks: [task("one"), task("two", ["one"])] } : { summary: "done", goalComplete: true, tasks: [] };
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "two") {
        seen.path = request.env.PATH;
        seen.owner = request.env.OCTOSWARM_OWNER;
        for (let waited = 0; !existsSync(join(dir, "started")) && waited < 30_000; waited += 100) await new Promise((resolve) => setTimeout(resolve, 100));
        try {
          await execFileAsync("sh", ["-c", "pkill -f gate-check.sh"], { env: request.env, cwd: request.cwd });
          seen.pkill = { code: 0, stderr: "" };
        } catch (error) {
          const failure = error as { code: number; stderr: string };
          seen.pkill = { code: failure.code, stderr: failure.stderr };
        }
      }
      return write(taskId, request, onEvent);
    };
    const { options } = setup(plan, work, (config) => {
      config.merge.promote = { everyMerges: 1, onIdle: false, onFail: "report" };
      config.tests.merge = [{ type: "command", run: `sh ${script}` }];
    });
    const orchestrator = await Orchestrator.create("Guarded gate", options);
    const runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(seen.path?.split(":")[0]).toBe(killGuardDir(runDir));
    expect(seen.owner).toMatch(/^two-/);
    expect(seen.pkill?.code).toBe(1);
    expect(seen.pkill?.stderr).toMatch(/pkill \(octoswarm\): left [1-9]\d* matching process\(es\) alone/);
    const events = eventsOf(orchestrator);
    expect(ofType(events, "gate_killed")).toEqual([]);
    expect(ofType(events, "integration_gate_result").every((event) => event.passed)).toBe(true);
  }, 180_000);
});
