import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, mergeConfig, type CommandGateConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { batchSize } from "../src/orchestrator/batching.js";
import { gateStage } from "../src/orchestrator/gating.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-batch-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

async function waitFor(path: string): Promise<void> {
  while (!existsSync(path)) await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * Runs `ids` in one plan. The first task finishes at once; the rest wait until its merge check
 * started (the gate touches `started`), so they queue behind it and are batched together.
 */
async function run(ids: string[], options: { gate: (dir: string) => CommandGateConfig[]; edit?: (taskId: string, cwd: string) => Promise<void>; config?: Partial<Config> }) {
  const repo = makeRepo();
  const dir = tempDir("octo-batch-gate-");
  const plan: PlanScript = (revision) => (revision === 1 ? { summary: "batch", finishWhenDone: true, tasks: ids.map((id) => task(id)) } : { summary: "done", goalComplete: true, tasks: [] });
  const work: WorkScript = async (taskId, request) => {
    if (taskId !== ids[0]) await waitFor(join(dir, "started"));
    await (options.edit ?? ((id, cwd) => commitFile(cwd, `${id}.txt`, `${id}\n`)))(taskId, request.cwd);
    writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\n${taskId} done.\n`);
    return "handoff";
  };
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(plan, work));
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.merge.mode = "gated";
  config.concurrency = ids.length;
  config.maxAttempts = 1;
  config.tests = { ...config.tests, merge: options.gate(dir) };
  config.merge = { ...config.merge, batch: { enabled: true, maxSize: 6, maxInFlight: 1 } };
  const orchestrator = await Orchestrator.create("Batched goal", { repo, config: { ...config, ...options.config }, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
  const outcome = await orchestrator.execute();
  const events: RunEvent[] = readEvents(runPaths(orchestrator.runDir).events);
  const runs = () => (existsSync(join(dir, "runs")) ? readFileSync(join(dir, "runs"), "utf8").split("\n").filter(Boolean).length : 0);
  return { outcome, events, runs: runs(), state: foldEvents(events), repo };
}

/**
 * Gates for `count` branches: a per-branch gate marks each branch arriving at the merge queue, and a
 * batch gate counts its runs. Its first run holds until every branch arrived, so the others queue
 * behind it and are batched.
 */
const counting =
  (count: number, check = "true", extra: CommandGateConfig[] = []) =>
  (dir: string): CommandGateConfig[] => [
    { type: "command", run: `touch ${join(dir, "arrived-")}$(basename "$PWD")`, stage: "branch" },
    ...extra,
    {
      type: "command",
      run: `touch ${join(dir, "started")}; if mkdir ${join(dir, "first")} 2>/dev/null; then for i in $(seq 1200); do [ "$(ls ${join(dir, "arrived-")}* | wc -l)" -ge ${count} ] && break; sleep 0.1; done; sleep 0.5; fi; echo run >> ${join(dir, "runs")}; ${check}`,
    },
  ];
const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);

describe("merge batching", () => {
  it("gates branches that wait together once on the combined tree and lands them with a merge record each", async () => {
    const { outcome, events, runs, state } = await run(["one", "two", "three"], { gate: counting(3) });

    expect(outcome.status).toBe("completed");
    expect(runs).toBe(2);
    const [started] = ofType(events, "merge_batch_started");
    expect(started?.members.sort()).toEqual(["three", "two"]);
    expect(ofType(events, "merge_batch_result")).toMatchObject([{ batch: started!.batch, outcome: "landed", culprits: [] }]);
    const merged = ofType(events, "merge_succeeded");
    expect(merged.map((event) => event.taskId).sort()).toEqual(["one", "three", "two"]);
    expect(merged.filter((event) => event.batch === started!.batch)).toHaveLength(2);
    for (const id of ["one", "two", "three"]) {
      expect(state.tasks[id]?.status).toBe("done");
      expect(state.tasks[id]?.mergeSha).toBeTruthy();
    }
    expect(state.mergeBatches).toMatchObject([{ batch: started!.batch, status: "landed" }]);
  }, 120_000);

  it("bisects a failing batch, lands the good branches and fails the culprit", async () => {
    const { events, state } = await run(["one", "two", "bad", "four"], { gate: counting(4, "! test -f bad.txt") });

    const [result] = ofType(events, "merge_batch_result");
    expect(result).toMatchObject({ outcome: "bisected", culprits: ["bad"] });
    expect(result?.landed.sort()).toEqual(["four", "two"]);
    expect(state.tasks.bad?.status).toBe("failed");
    expect(state.tasks.bad?.reason ?? "").toContain("merge batch");
    for (const id of ["one", "two", "four"]) expect(state.tasks[id]?.status).toBe("done");
  }, 120_000);

  it("drops a branch whose merge conflicts from the batch and sends it down the usual conflict path", async () => {
    const edit = async (taskId: string, cwd: string) => {
      if (taskId === "one" || taskId === "clash") await commitFile(cwd, "README.md", `# ${taskId}\n`);
      else await commitFile(cwd, `${taskId}.txt`, `${taskId}\n`);
    };
    const { events, state } = await run(["one", "clash", "three", "four"], { gate: counting(4), edit });

    const [started] = ofType(events, "merge_batch_started");
    expect(started?.dropped).toMatchObject([{ taskId: "clash", files: ["README.md"] }]);
    expect(started?.members.sort()).toEqual(["four", "three"]);
    expect(ofType(events, "merge_conflict").map((event) => event.taskId)).toEqual(["clash"]);
    expect(state.tasks.clash?.status).toBe("failed");
    expect(state.tasks.three?.status).toBe("done");
  }, 120_000);

  it("merges one branch at a time with merge.batch.enabled false", async () => {
    const { outcome, events, runs } = await run(["one", "two", "three"], { gate: counting(3), config: { merge: { ...DEFAULT_CONFIG.merge, mode: "gated", batch: { enabled: false, maxSize: 6 } } } });

    expect(outcome.status).toBe("completed");
    expect(runs).toBe(3);
    expect(ofType(events, "merge_batch_started")).toEqual([]);
    expect(ofType(events, "merge_succeeded").every((event) => event.batch === undefined)).toBe(true);
  }, 120_000);

  it("fails a branch on its per-branch gates before it can join a batch", async () => {
    const { events, state } = await run(["one", "two", "three", "four"], { gate: counting(4, "true", [{ type: "command", run: "! test -f two.txt", stage: "branch" }]) });

    expect(state.tasks.two?.status).toBe("failed");
    const [started] = ofType(events, "merge_batch_started");
    expect(started?.members.sort()).toEqual(["four", "three"]);
  }, 120_000);
});

describe("merge batching settings", () => {
  it("runs has-commits and stage branch gates per branch, the rest per batch", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { gates: ["has-commits", { run: "lint", stage: "branch" }, "pnpm test"] });
    expect(config.gates.map(gateStage)).toEqual(["branch", "branch", "batch"]);
    expect(() => mergeConfig(DEFAULT_CONFIG, { gates: [{ run: "lint", stage: "later" }] })).toThrow(/stage/);
  });

  it("parses merge.batch.maxInFlight", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { batch: { maxInFlight: 2 } } }).merge.batch).toEqual({ enabled: true, maxSize: 6, maxInFlight: 2 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { batch: { maxInFlight: 0 } } })).toThrow(/maxInFlight/);
  });

  it("shrinks batches as the batch failure rate rises", () => {
    expect(batchSize(0, 6)).toBe(6);
    expect(batchSize(0.1, 6)).toBe(3);
    expect(batchSize(0.3, 6)).toBe(1);
  });
});
