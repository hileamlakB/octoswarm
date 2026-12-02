/**
 * One orchestrator session for the chaos test, run as its own process so the test can kill -9 it.
 *
 *   tsx tests/chaos/chaos-run.ts <repo> new <seed>
 *   tsx tests/chaos/chaos-run.ts <repo> resume <seed> <run-id>
 *
 * Prints "RUN <id>" once the run exists. Workers sleep between commits and fail at random, so
 * kills land at different points: mid-plan, mid-attempt, between commit and merge, mid-merge.
 * Exits 0 when the run completes, 3 when it ends any other way.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { AdapterRegistry } from "../../src/agents/registry.js";
import { DEFAULT_CONFIG } from "../../src/config/config.js";
import { Orchestrator } from "../../src/orchestrator/orchestrator.js";
import { FakeAdapter, commitFile } from "../fake-adapter.js";

export const CHAOS_TASKS = ["alpha", "beta", "gamma", "delta", "epsilon"];

const [repo, mode, seedText, runId] = process.argv.slice(2);
if (!repo || (mode !== "new" && mode !== "resume")) throw new Error("usage: chaos-run.ts <repo> new|resume <seed> [run-id]");

let seed = Number(seedText ?? 1) || 1;
function random(): number {
  seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31;
  return seed / 2 ** 31;
}
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Write ${id}`, ownedPaths: [`${id}*`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

const adapter = new FakeAdapter(
  (revision) =>
    revision === 1
      ? { summary: "five tasks", finishWhenDone: true, tasks: [task("alpha"), task("beta", ["alpha"]), task("gamma"), task("delta", ["beta", "gamma"]), task("epsilon")] }
      : { summary: "keep going with the current tasks", tasks: [] },
  async (taskId, request, onEvent) => {
    onEvent({ kind: "tool_call", callId: `${taskId}-1`, name: "Write", input: `${taskId}.txt`, files: [`${taskId}.txt`] });
    await sleep(10 + random() * 60);
    await commitFile(request.cwd, `${taskId}.txt`, `${taskId} ${request.agentId} ${random()}\n`);
    if (random() < 0.15) return "fail";
    await sleep(10 + random() * 60);
    await commitFile(request.cwd, `${taskId}-notes.txt`, `notes for ${taskId} by ${request.agentId} ${random()}\n`);
    onEvent({ kind: "usage", inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0, costUsd: 0.01 });
    writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
    return "handoff";
  },
);
const registry = new AdapterRegistry();
registry.register(adapter);

const config = structuredClone(DEFAULT_CONFIG);
config.roles.planner = { backend: "fake", model: "fake-planner" };
config.roles.worker = { backend: "fake", model: "fake-worker" };
config.concurrency = 3;
config.preflight = false;
config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
config.explicit = ["planner", "worker", "concurrency"];
config.maxAttempts = 8;
config.maxPlanRevisions = 50;
config.cleanup = "never";
// Scheduling must not depend on how full the test machine's memory or disk is.
config.resources = { ...config.resources, enabled: false };
config.recovery = { ...config.recovery, retryBaseSeconds: 0, heartbeatSeconds: 1, checkpointMinutes: 0 };
const options = { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };

const orchestrator = mode === "new" ? await Orchestrator.create("Chaos goal", options) : await Orchestrator.open(runId!, options);
process.stdout.write(`RUN ${orchestrator.runId}\n`);
const outcome = await orchestrator.execute();
process.exit(outcome.status === "completed" ? 0 : 3);
