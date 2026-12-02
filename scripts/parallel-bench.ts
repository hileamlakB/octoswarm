/**
 * Measures how wide and deep a run gets, with no API spend: the real orchestrator drives a
 * scripted backend (tests/fake-adapter.ts) whose workers really commit, pass a command gate and
 * start subagents. Two plan shapes run on a mixed-model pool (fake-strong, fake-light):
 *
 * - "chain": the shape GHOSTLINE's planner produced (a test task, then a strict chain of
 *   lanes) with the concurrency it chose (2);
 * - "lanes": a shared interface task, then one lane per independent unit, each lane's worker
 *   fanning out to subagents at once, with the default concurrency of the commit it runs on;
 * - "tree": the lanes plan, but each lane spawns managed agents on the light model (the
 *   coordination `spawn` tool, over the real MCP endpoint), and each of those spawns its own
 *   before all of them fan out to subagents.
 *
 *   OCTOSWARM_LOG_LEVEL=error pnpm bench:parallel          # both shapes
 *   OCTOSWARM_LOG_LEVEL=error pnpm bench:parallel lanes    # one shape
 *
 * Prints peak concurrent agents and workers, tree depth below the orchestrator, and wall time.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import type { RunState } from "../src/state/run-state.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "../tests/fake-adapter.js";

const LANES = 12;
/** Lanes in the "tree" shape; each spawns CHILDREN managed agents, and each of those CHILDREN more. */
const TREE_LANES = 4;
const CHILDREN = 2;
const SUBAGENTS_PER_WORKER = 4;
const WORK_MS = 1_500;
const SUBAGENT_MS = 1_000;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "octo-bench-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# bench\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=b", "-c", "user.email=b@b", "commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function config(concurrency: number | undefined): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  base.roles = {
    planner: { backend: "fake", model: "fake-planner" },
    worker: { backend: "fake", model: "fake-strong", description: "Strongest; core work" },
    light: { backend: "fake", model: "fake-light", description: "Faster and cheaper; small confined tasks" },
  };
  base.workerPool = ["worker", "light"];
  base.preflight = false;
  base.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  base.explicit = ["planner", "worker", "workers"];
  base.recovery = { ...base.recovery, retryBaseSeconds: 0 };
  base.gates = [{ type: "has-commits" }, { type: "command", run: "sleep 1" }];
  base.maxAttempts = 1;
  if (concurrency !== undefined) {
    base.concurrency = concurrency;
    base.explicit.push("concurrency");
  }
  return base;
}

const unit = (id: string, dependsOn: string[], light: boolean) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn,
  definitionOfDone: [`${id}.txt exists`],
  backend: "fake",
  model: light ? "fake-light" : "fake-strong",
  profileReason: light ? "small and confined" : "core work",
  subagents: "encouraged",
});

const lanes = Array.from({ length: LANES }, (_, index) => `lane-${index + 1}`);

const SHAPES: Record<string, { plan: PlanScript; concurrency: number | undefined; work?: WorkScript }> = {
  chain: {
    concurrency: 2,
    plan: (revision) =>
      revision > 1
        ? { summary: "done", goalComplete: true }
        : {
            summary: "Tests, then the lanes in order",
            finishWhenDone: true,
            run: { concurrency: 2 },
            tasks: [unit("tests", [], false), ...lanes.map((id, index) => unit(id, [index === 0 ? "tests" : (lanes[index - 1] as string)], index % 2 === 1))],
          },
  },
  lanes: {
    concurrency: undefined,
    plan: (revision) =>
      revision > 1
        ? { summary: "done", goalComplete: true }
        : {
            summary: "Interface first, then every lane at once",
            finishWhenDone: true,
            tasks: [unit("interface", [], false), ...lanes.map((id, index) => unit(id, ["interface"], index % 2 === 1))],
          },
  },
  tree: {
    concurrency: undefined,
    plan: (revision) =>
      revision > 1
        ? { summary: "done", goalComplete: true }
        : {
            summary: "Interface first, then lanes that fan out to managed agents",
            finishWhenDone: true,
            tasks: [unit("interface", [], false), ...lanes.slice(0, TREE_LANES).map((id) => unit(id, ["interface"], false))],
          },
    work: async (taskId, request, onEvent) => {
      // Planned lanes and their children spawn; grandchildren only do their own work.
      const level = taskId.split("--").length;
      if (taskId.startsWith("lane-") && level <= 2) {
        const ids: string[] = [];
        for (let index = 1; index <= CHILDREN; index++) {
          const file = `${taskId}--part-${index}.txt`;
          const spawned = await tool(request, "spawn", {
            title: `part ${index}`,
            objective: `Create ${file}`,
            definitionOfDone: [`${file} exists`],
            ownedPaths: [file],
            backendModel: "fake:fake-light",
          });
          ids.push((spawned as { id: string }).id);
        }
        await work(taskId, request, onEvent);
        for (let settled = false; !settled; ) settled = ((await tool(request, "wait", { ids })) as { settled: boolean }).settled;
        return "handoff";
      }
      return work(taskId, request, onEvent);
    },
  },
};

/** Calls a coordination tool the way an agent's MCP client does. */
async function tool(request: AgentRunRequest, name: string, args: Record<string, unknown>): Promise<unknown> {
  const launch = request.coordination;
  if (!launch) throw new Error("no coordination endpoint in this run");
  const response = await fetch(launch.url, {
    method: "POST",
    headers: { ...launch.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const payload = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = payload.result.content[0]?.text ?? "";
  if (payload.result.isError) throw new Error(`${name}: ${text}`);
  return JSON.parse(text);
}

const work: WorkScript = async (taskId, request, onEvent) => {
  const refs = Array.from({ length: SUBAGENTS_PER_WORKER }, (_, index) => `${taskId}-sub${index + 1}`);
  for (const ref of refs) onEvent({ kind: "subagent_started", ref, title: `piece ${ref}`, agentType: "general-purpose" });
  await sleep(SUBAGENT_MS);
  for (const ref of refs) onEvent({ kind: "subagent_finished", ref, ok: true, summary: "done", totalTokens: 100 });
  await sleep(WORK_MS - SUBAGENT_MS);
  await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
  onEvent({ kind: "usage", inputTokens: 1000, outputTokens: 100, cachedInputTokens: 0, costUsd: request.model === "fake-light" ? 0.01 : 0.05 });
  writeFileSync(join(request.cwd, "HANDOFF.md"), `## Summary\nBuilt ${taskId}.\n`);
  return "handoff";
};

/** Same definitions as `treeShape` in src/state/efficiency.ts, kept here so the script runs on older commits too. */
function shape(state: RunState) {
  const agents = Object.values(state.agents).filter((agent) => agent.role !== "orchestrator");
  const peak = (items: typeof agents): number => {
    const edges = items.flatMap((agent) => [
      { at: Date.parse(agent.spawnedAt), delta: 1 },
      { at: agent.finishedAt ? Date.parse(agent.finishedAt) : Number.POSITIVE_INFINITY, delta: -1 },
    ]);
    edges.sort((a, b) => a.at - b.at || a.delta - b.delta);
    let live = 0;
    let most = 0;
    for (const edge of edges) most = Math.max(most, (live += edge.delta));
    return most;
  };
  const depth = (id: string): number => {
    let levels = 0;
    for (let agent = state.agents[id]; agent && agent.role !== "orchestrator" && levels <= agents.length; agent = agent.parentId ? state.agents[agent.parentId] : undefined) levels++;
    return levels;
  };
  const workers = agents.filter((agent) => agent.role === "worker");
  const models: Record<string, number> = {};
  for (const worker of workers) models[worker.model] = (models[worker.model] ?? 0) + 1;
  return {
    peakAgents: peak(agents),
    peakWorkers: peak(workers),
    maxDepth: agents.reduce((most, agent) => Math.max(most, depth(agent.id)), 0),
    agents: agents.length,
    models,
  };
}

async function bench(name: string): Promise<void> {
  const chosen = SHAPES[name];
  if (!chosen) throw new Error(`unknown shape ${name}; use ${Object.keys(SHAPES).join(" or ")}`);
  const registry = new AdapterRegistry();
  registry.register(new FakeAdapter(chosen.plan, chosen.work ?? work));
  const dir = repo();
  const started = Date.now();
  const orchestrator = await Orchestrator.create(`bench ${name}`, { repo: dir, config: config(chosen.concurrency), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
  const outcome = await orchestrator.execute();
  const seconds = (Date.now() - started) / 1000;
  const done = Object.values(outcome.state.tasks).filter((task) => task.status === "done").length;
  console.log(JSON.stringify({ shape: name, status: outcome.status, tasksDone: done, wallSeconds: Number(seconds.toFixed(1)), ...shape(outcome.state) }));
}

for (const name of process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(SHAPES)) await bench(name);
