import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type FakeOptions, type PlanScript, type WorkScript } from "./fake-adapter.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { tempDir } from "./helpers.js";

async function coordinationCall(request: AgentRunRequest, name: string, args: Record<string, unknown>) {
  expect(request.coordination).toBeDefined();
  const launch = request.coordination!;
  const response = await fetch(launch.url, {
    method: "POST", headers: { ...launch.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.ok).toBe(true);
  const body = await response.json() as { result: { isError?: boolean } };
  expect(body.result.isError).not.toBe(true);
}

const OUTDATED_CLI =
  "API Error: 400 Claude Code 2.1.238 does not support this model; version 2.1.280 or newer is required. Run 'claude update'.";

function makeRepo(): string {
  const repo = tempDir("octo-e2e-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 2;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  return { ...config, ...overrides };
}

function setup(plan: PlanScript, work: WorkScript = defaultWork, overrides: Partial<Config> = {}, fake: FakeOptions = {}) {
  const repo = makeRepo();
  const adapter = new FakeAdapter(plan, work, fake);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const options = { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
  return { repo, adapter, options };
}

const task = (id: string, dependsOn: string[] = []) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn, definitionOfDone: [`${id}.txt exists`] });

function showFile(repo: string, branch: string, path: string): string {
  return execFileSync("git", ["show", `${branch}:${path}`], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

describe("Orchestrator end to end", () => {
  it("plans, runs workers in worktrees, handles a blocker by re-planning, merges and records memory", async () => {
    const plan: PlanScript = (revision, prompt) => {
      if (revision === 1) return { summary: "Three tasks", tasks: [task("alpha"), { ...task("beta"), dependsOn: [{ task: "alpha", kind: "data", reason: "builds on alpha's handoff" }] }, task("gamma")], decisions: ["Use text files"] };
      if (revision === 2) {
        expect(prompt).toContain("Task gamma is blocked");
        return { summary: "Work around gamma", tasks: [task("delta")], questions: ["Is gamma needed?"] };
      }
      return { summary: "Done", goalComplete: true, tasks: [] };
    };
    const work = async (taskId: string, request: Parameters<typeof defaultWork>[1], onEvent: Parameters<typeof defaultWork>[2]) => {
      if (taskId === "gamma") {
        writeFileSync(join(request.cwd, "BLOCKED.md"), "## Summary\nNeeds an API key that is not available.\n\n## Open questions\n- Where do I get the key?\n");
        return "blocked" as const;
      }
      return defaultWork(taskId, request, onEvent);
    };
    const { repo, adapter, options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build alpha, beta and gamma", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const statuses = Object.fromEntries(Object.entries(outcome.state.tasks).map(([id, item]) => [id, item.status]));
    expect(statuses).toEqual({ alpha: "done", beta: "done", gamma: "blocked", delta: "done" });
    expect(adapter.calls.indexOf("work:alpha")).toBeLessThan(adapter.calls.indexOf("work:beta"));

    const branch = outcome.integrationBranch;
    expect(showFile(repo, branch, "alpha.txt")).toContain("alpha");
    expect(showFile(repo, branch, "delta.txt")).toContain("delta");
    expect(() => showFile(repo, branch, "HANDOFF.md")).toThrow();
    expect(() => showFile(repo, branch, ".octoswarm/memory/GOAL.md")).toThrow();
    const memoryBranch = `octoswarm/${outcome.runId}/memory`;
    expect(showFile(repo, memoryBranch, "memory/decisions.md")).toContain("[plan r1] Use text files");
    expect(showFile(repo, memoryBranch, "memory/facts.md")).toContain("[alpha] alpha.txt holds the output");
    expect(showFile(repo, memoryBranch, "memory/questions.md")).toContain("Where do I get the key?");
    expect(showFile(repo, memoryBranch, "memory/handoffs/gamma.md")).toContain("Needs an API key");
    expect(showFile(repo, memoryBranch, "memory/progress.md")).toContain("[beta] Build beta: Implemented beta.");

    const events = readEvents(runPaths(orchestrator.runDir).events);
    const replayed = foldEvents(events);
    expect(replayed.totals).toEqual(outcome.state.totals);
    expect(replayed.status).toBe("completed");
    const subagent = replayed.agents["alpha-a1/sub1"] ?? Object.values(replayed.agents).find((agent) => agent.role === "subagent");
    expect(subagent?.parentId).toBe("alpha-a1");
    expect(subagent?.files).toContain("alpha.test.txt");
    const betaWorker = replayed.agents["beta-a1"];
    expect(betaWorker?.memoryGiven.map((slice) => slice.source)).toContain("handoffs/alpha.md");
    expect(betaWorker?.brief).toContain("Handoff from dependency alpha");
    expect(replayed.blockers).toEqual([expect.objectContaining({ taskId: "gamma", resolved: false })]);
    expect(replayed.totals.costUsd).toBeCloseTo(0.03 + 3 * 0.05, 5);
    expect(events.some((event) => event.type === "merge_conflict")).toBe(false);
    // TaskSpec.ownedPaths and native subagent events never acquire claims automatically.
    expect(events.some((event) => event.type === "lease_claimed" || event.type === "message_read")).toBe(false);
    const merged = events.filter((event) => event.type === "merge_succeeded");
    expect(merged.map((event) => event.taskId).sort()).toEqual(replayed.taskOrder.filter((id) => replayed.tasks[id]?.status === "done").sort());
    expect(merged.every((event) => event.type === "merge_succeeded" && event.files.length > 0 && event.sha !== event.baseSha)).toBe(true);
    expect(replayed.merges.every((record) => record.status === "merged" && record.agentId)).toBe(true);
    expect(existsSync(join(orchestrator.runDir, "run.lock"))).toBe(false);
  });

  it("stops gracefully on budget and resumes to completion", async () => {
    let hang = true;
    const plan: PlanScript = (revision) =>
      revision === 1 ? { summary: "two", tasks: [task("one"), task("two")] } : { summary: "done", goalComplete: true, tasks: [] };
    const work = async (taskId: string, request: Parameters<typeof defaultWork>[1], onEvent: Parameters<typeof defaultWork>[2]) => {
      if (taskId === "two" && hang) {
        await coordinationCall(request, "claim", { target: "two.txt", ttlSeconds: 60, exclusive: true });
        await coordinationCall(request, "send", { to: "orchestrator", subject: "pending", body: "keep unread" });
        if (!request.signal.aborted) await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
        return "abort" as const;
      }
      return defaultWork(taskId, request, onEvent);
    };
    const config = testConfig();
    config.budget = { ...config.budget, maxCostUsd: 0.055, stopGraceMinutes: 0 };
    const { options } = setup(plan, work, { budget: config.budget });
    const first = await Orchestrator.create("Two step goal", options);
    const stopped = await first.execute();
    expect(stopped.status).toBe("stopped");
    expect(stopped.reason).toMatch(/cost budget/);
    expect(stopped.state.tasks.two?.status).toBe("queued");
    const stoppedEvents = readEvents(runPaths(first.runDir).events);
    // The stop parks the claim for the resume instead of releasing it.
    expect(stoppedEvents.some((event) => event.type === "lease_released" && event.agentId === "two-a1")).toBe(false);
    expect(stoppedEvents.some((event) => event.type === "message_read")).toBe(false);
    expect(existsSync(join(runPaths(first.runDir).coordination, "credentials"))).toBe(false);

    hang = false;
    const resumedOptions = { ...options, config: testConfig() };
    const resumed = await Orchestrator.open(first.runId, resumedOptions);
    const finished = await resumed.execute();
    expect(finished.status).toBe("completed");
    expect(finished.state.tasks.two?.status).toBe("done");
    expect(finished.state.tasks.two?.attempt).toBe(1);
    const events = readEvents(runPaths(first.runDir).events);
    expect(events.some((event) => event.type === "lease_released" && event.agentId === "two-a1" && event.reason === "handed_over")).toBe(true);
    expect(events.some((event) => event.type === "lease_claimed" && event.agentId === "two-a2" && event.target === "two.txt")).toBe(true);
    expect(Object.values(finished.state.coordination?.leases ?? {}).every((lease) => lease.status !== "active")).toBe(true);
    // Mail to the orchestrator reaches the planner's next pass and is then read.
    const revised = events.filter((event) => event.type === "plan_revised").at(-1);
    expect(revised?.type === "plan_revised" && revised.trigger).toContain("keep unread");
    expect(events.some((event) => event.type === "message_read" && event.agentId === "orchestrator")).toBe(true);
    // The revision names the mail it read, so the dashboard can say which pass handled it.
    const mail = events.find((event) => event.type === "message_sent" && event.subject === "pending");
    expect(revised?.type === "plan_revised" && revised.mail).toEqual([mail?.type === "message_sent" && mail.messageId]);
    const message = finished.state.coordination?.messages.find((item) => item.subject === "pending");
    expect(message?.handled).toEqual({ revision: revised?.type === "plan_revised" ? revised.revision : -1, agentId: revised?.type === "plan_revised" ? revised.agentId : "" });
  });

  it("recovers a crashed run by requeueing the task that was in flight", async () => {
    const plan: PlanScript = (revision) =>
      revision === 1 ? { summary: "two", tasks: [task("first"), task("second", ["first"])] } : { summary: "done", goalComplete: true, tasks: [] };
    const { options } = setup(plan, async (taskId, request, onEvent) => {
      if (taskId === "second") await coordinationCall(request, "claim", { target: "second.txt", ttlSeconds: 60, exclusive: true });
      return defaultWork(taskId, request, onEvent);
    });
    const original = await Orchestrator.create("Crash test", options);
    await original.execute();

    const eventsPath = runPaths(original.runDir).events;
    const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
    const crashAt = lines.findIndex((line) => line.includes('"type":"lease_claimed"') && line.includes('"agentId":"second-a1"'));
    expect(crashAt).toBeGreaterThan(0);
    writeFileSync(eventsPath, `${lines.slice(0, crashAt + 1).join("\n")}\n`);
    writeFileSync(runPaths(original.runDir).lock, "999999");

    const resumed = await Orchestrator.open(original.runId, options);
    const outcome = await resumed.execute();
    expect(outcome.status).toBe("completed");
    const events = readEvents(eventsPath);
    const resumedEvent = events.find((event) => event.type === "run_resumed");
    expect(resumedEvent).toMatchObject({ requeuedTasks: ["second"] });
    expect(outcome.state.agents["second-a1"]?.status).toBe("interrupted");
    expect(outcome.state.agents["second-a2"]?.status).toBe("done");
    expect(outcome.state.tasks.second?.status).toBe("done");
    expect(events.some((event) => event.type === "lease_released" && event.agentId === "second-a1" && event.reason === "handed_over")).toBe(true);
    const inherited = events.find((event) => event.type === "message_sent" && event.to === "second-a2" && event.subject.startsWith("Claims carried over"));
    expect(inherited?.type === "message_sent" && inherited.body).toContain("second.txt");
  });
});

describe("Plan revision limit", () => {
  const oneTaskPerRevision = (until: number, prompts: string[]): PlanScript => (revision, prompt) => {
    prompts.push(prompt);
    return revision < until ? { summary: `step ${revision}`, tasks: [task(`step${revision}`)] } : { summary: "done", goalComplete: true, tasks: [] };
  };

  it("re-plans as often as the goal needs when no limit is configured", async () => {
    const prompts: string[] = [];
    const { options } = setup(oneTaskPerRevision(10, prompts));
    expect(options.config.maxPlanRevisions).toBeUndefined();
    const outcome = await (await Orchestrator.create("Ten passes", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(outcome.state.planRevision).toBe(10);
    expect(prompts.some((prompt) => prompt.includes("plan revisions"))).toBe(false);
  }, 120_000);

  it("stops at a configured limit and tells the planner how many revisions it has used", async () => {
    const prompts: string[] = [];
    const { options } = setup(oneTaskPerRevision(10, prompts), defaultWork, { maxPlanRevisions: 3 });
    const outcome = await (await Orchestrator.create("Three passes", options)).execute();

    expect(outcome.status).toBe("stopped");
    expect(outcome.reason).toBe("plan revision limit (3) reached");
    expect(prompts[1]).toContain("You have used 1 of 3 plan revisions.");
  });
});

describe("Fail fast on unusable backends", () => {
  const twoTasks: PlanScript = (revision) =>
    revision === 1 ? { summary: "two", tasks: [task("one"), task("two")] } : { summary: "done", goalComplete: true, tasks: [] };

  it("stops the whole run on a systematic worker error instead of retrying or re-planning", async () => {
    const work: WorkScript = async (taskId, request, onEvent) => (taskId === "one" ? { error: OUTDATED_CLI } : defaultWork(taskId, request, onEvent));
    const { adapter, options } = setup(twoTasks, work);
    const orchestrator = await Orchestrator.create("Halting goal", options);
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("CLI version is too old");
    expect(outcome.reason).toContain(`resume ${orchestrator.runId}`);
    expect(adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);
    expect(adapter.calls.filter((call) => call === "work:one")).toHaveLength(1);
    expect(outcome.state.tasks.one).toMatchObject({ status: "queued", attempt: 0 });
  });

  it("stops before planning when the preflight probe reports an unusable model", async () => {
    const { adapter, options } = setup(twoTasks, defaultWork, { preflight: true }, { probeError: OUTDATED_CLI });
    const outcome = await (await Orchestrator.create("Preflight goal", options)).execute();

    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("fake (fake-planner) cannot run");
    expect(adapter.calls.length).toBeGreaterThan(0);
    expect(adapter.calls.every((call) => call === "probe")).toBe(true);
    expect(outcome.state.totals.costUsd).toBeCloseTo(0.001 * adapter.calls.length, 5);
  });

  it("probes each distinct backend and model once, then runs normally", async () => {
    const { adapter, options } = setup(twoTasks, defaultWork, { preflight: true });
    const outcome = await (await Orchestrator.create("Preflight ok", options)).execute();

    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call === "probe")).toHaveLength(2);
  });

  it("records a Ctrl-C stop in the event log", async () => {
    const { options } = setup(twoTasks);
    const orchestrator = await Orchestrator.create("Interrupted goal", options);
    orchestrator.requestStop("interrupted by user (Ctrl-C)", "SIGINT");
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("stopped");
    expect(outcome.reason).toBe("interrupted by user (Ctrl-C)");
    const stops = readEvents(runPaths(orchestrator.runDir).events).filter((event) => event.type === "stop_requested");
    expect(stops).toMatchObject([{ reason: "interrupted by user (Ctrl-C)", signal: "SIGINT" }]);
  });

  it("does not retry the planner on an authentication failure", async () => {
    const { adapter, options } = setup(twoTasks, defaultWork, {}, { plannerError: "unexpected status 401 Unauthorized: Incorrect API key provided" });
    const outcome = await (await Orchestrator.create("Auth goal", options)).execute();

    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("authentication failed");
    expect(adapter.calls).toEqual(["plan:1"]);
  });
});
