import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEventSink, AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-managed-");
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
  config.concurrency = 1;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  return { ...config, ...overrides };
}

async function start(work: WorkScript, overrides: Partial<Config> = {}) {
  const plan: PlanScript = (revision) =>
    revision === 1
      ? { summary: "One task", tasks: [{ id: "lead", title: "Lead", objective: "Build lead.txt", ownedPaths: ["lead.txt"], dependsOn: [], definitionOfDone: ["lead.txt exists"] }] }
      : { summary: "Done", goalComplete: true, tasks: [] };
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  const adapter = new FakeAdapter(plan, work);
  registry.register(adapter);
  const orchestrator = await Orchestrator.create("Build lead", { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
  const outcome = await orchestrator.execute();
  const events = readEvents(runPaths(orchestrator.runDir).events);
  return { repo, adapter, orchestrator, outcome, events };
}

/** Calls a coordination tool the way an agent's MCP client does; returns the tool's JSON text. */
async function tool(request: AgentRunRequest, name: string, args: Record<string, unknown>): Promise<{ error: boolean; body: any }> {
  const launch = request.coordination!;
  const response = await fetch(launch.url, {
    method: "POST",
    headers: { ...launch.headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const payload = (await response.json()) as { result: { isError?: boolean; content: { text: string }[] } };
  const text = payload.result.content[0]?.text ?? "";
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // Errors are plain text.
  }
  return { error: payload.result.isError === true, body };
}

function handoff(cwd: string, summary: string): void {
  writeFileSync(join(cwd, "HANDOFF.md"), `## Summary\n${summary}\n\n## Decisions\n- none\n\n## Facts\n- none\n\n## Open questions\n- none\n`);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const spawnArgs = (title: string, file: string) => ({ title, objective: `Create ${file}`, definitionOfDone: [`${file} exists`], ownedPaths: [file] });

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

describe("managed agents", () => {
  it("branches a spawned agent from its caller's branch and merges it back into the caller's branch", async () => {
    const seen: Record<string, string> = {};
    const work: WorkScript = async (taskId, request, onEvent: AgentEventSink) => {
      onEvent({ kind: "usage", inputTokens: 10, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.001 });
      if (taskId === "lead") {
        await commitFile(request.cwd, "lead.txt", "lead\n");
        const spawned = await tool(request, "spawn", { ...spawnArgs("Write the child", "child.txt"), wait: true });
        expect(spawned.error).toBe(false);
        seen.wait = JSON.stringify(spawned.body);
        seen.childInLead = existsSync(join(request.cwd, "child.txt")) ? "yes" : "no";
        const status = await tool(request, "status", {});
        seen.status = JSON.stringify(status.body);
        handoff(request.cwd, "Lead done with a managed child.");
        return "handoff";
      }
      seen.childBase = existsSync(join(request.cwd, "lead.txt")) ? "has lead.txt" : "no lead.txt";
      seen.childPrompt = request.prompt;
      await commitFile(request.cwd, "child.txt", "child\n");
      handoff(request.cwd, "Child wrote child.txt.");
      return "handoff";
    };
    const { repo, outcome, events } = await start(work);

    expect(outcome.status).toBe("completed");
    const childId = "lead--write-the-child";
    expect(outcome.state.tasks[childId]?.status).toBe("done");
    expect(outcome.state.tasks[childId]?.spec.parent).toEqual({ taskId: "lead", agentId: "lead-a1" });
    // Branched from the caller's branch after its commit, merged into the caller's worktree.
    expect(seen.childBase).toBe("has lead.txt");
    expect(seen.childInLead).toBe("yes");
    expect(seen.childPrompt).toContain("## Who started you");
    expect(JSON.parse(seen.wait!).wait).toMatchObject({ settled: true, agents: [{ id: childId, status: "done", merge: { status: "merged" } }] });
    expect(seen.status).toContain(childId);

    const spawned = ofType(events, "agent_spawned").find((event) => event.taskId === childId);
    expect(spawned).toMatchObject({ role: "worker", parentId: "lead-a1", managed: true });
    const merges = ofType(events, "merge_succeeded");
    const childMerge = merges.find((event) => event.taskId === childId);
    expect(childMerge?.into).toMatch(/\/lead$/);
    // The child's work reached the run's result through the caller's merge.
    const integration = outcome.state.integrationBranch;
    expect(git(repo, "show", `${integration}:child.txt`)).toBe("child");
    expect(git(repo, "show", `${integration}:lead.txt`)).toBe("lead");
    // A managed child does not trigger a replan of its own; its result went to the caller.
    expect(ofType(events, "message_sent").some((event) => event.to === "lead-a1" && event.subject.includes(childId))).toBe(true);
  });

  it("lets a managed agent spawn its own managed agent, each merging into its caller", async () => {
    const work: WorkScript = async (taskId, request) => {
      const file = `${taskId.replace(/-+/g, "_")}.txt`;
      await commitFile(request.cwd, file, `${taskId}\n`);
      if (taskId === "lead" || taskId === "lead--middle") {
        const next = taskId === "lead" ? "Middle" : "Leaf";
        const result = await tool(request, "spawn", { ...spawnArgs(next, `${next.toLowerCase()}.txt`), wait: true });
        expect(result.error).toBe(false);
        expect(result.body.wait.settled).toBe(true);
      }
      handoff(request.cwd, `${taskId} done`);
      return "handoff";
    };
    const { repo, outcome, events } = await start(work);
    expect(outcome.status).toBe("completed");
    expect(Object.keys(outcome.state.tasks).sort()).toEqual(["lead", "lead--middle", "lead--middle--leaf"]);
    expect(outcome.state.tasks["lead--middle--leaf"]?.spec.parent?.taskId).toBe("lead--middle");
    const leafSpawn = ofType(events, "agent_spawned").find((event) => event.taskId === "lead--middle--leaf");
    expect(leafSpawn?.parentId).toBe("lead--middle-a1");
    expect(ofType(events, "merge_succeeded").find((event) => event.taskId === "lead--middle--leaf")?.into).toMatch(/\/lead--middle$/);
    const integration = outcome.state.integrationBranch;
    for (const file of ["lead.txt", "lead_middle.txt", "lead_middle_leaf.txt"]) expect(git(repo, "show", `${integration}:${file}`)).toBeTruthy();
  });

  it("does not let a caller finish while a managed agent it spawned is open: it waits, then resumes the caller", async () => {
    const prompts: string[] = [];
    let release!: () => void;
    const childMayFinish = new Promise<void>((resolve) => (release = resolve));
    const work: WorkScript = async (taskId, request) => {
      if (taskId === "lead") {
        prompts.push(request.prompt);
        if (prompts.length === 1) {
          await commitFile(request.cwd, "lead.txt", "lead\n");
          const result = await tool(request, "spawn", spawnArgs("Slow child", "slow.txt"));
          expect(result.body).toMatchObject({ id: "lead--slow-child", status: expect.stringMatching(/queued|running/) });
          setTimeout(release, 300);
          // Ends its turn without waiting.
          return "handoff";
        }
        handoff(request.cwd, "Lead reviewed the child's result.");
        return "handoff";
      }
      await childMayFinish;
      await commitFile(request.cwd, "slow.txt", "slow\n");
      handoff(request.cwd, "Slow child done.");
      return "handoff";
    };
    const { outcome, events } = await start(work);
    expect(outcome.status).toBe("completed");
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("You ended your turn while managed agents you spawned were still running");
    expect(prompts[1]).toContain("lead--slow-child");
    expect(prompts[1]).toContain("merged into");
    const continued = ofType(events, "continuation_requested").find((event) => event.agentId === "lead-a1");
    expect(continued?.reason).toBe("managed_children");
    // The caller's own finish comes after its child settled.
    const childDone = events.findIndex((event) => event.type === "task_status" && event.taskId === "lead--slow-child" && event.status === "done");
    const leadFinished = events.findIndex((event) => event.type === "agent_finished" && event.agentId === "lead-a1");
    expect(childDone).toBeGreaterThan(0);
    expect(leadFinished).toBeGreaterThan(childDone);
  });

  it("cancels a running managed agent when its caller's task fails for good", async () => {
    let childStopped = false;
    const work: WorkScript = async (taskId, request) => {
      if (taskId === "lead") {
        const spawned = await tool(request, "spawn", spawnArgs("Orphan", "orphan.txt"));
        expect(spawned.error).toBe(false);
        return "fail";
      }
      if (!request.signal.aborted) await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
      childStopped = true;
      return "abort";
    };
    const { outcome } = await start(work, { maxAttempts: 1 });
    expect(childStopped).toBe(true);
    expect(outcome.state.tasks.lead?.status).toBe("failed");
    expect(outcome.state.tasks["lead--orphan"]).toMatchObject({ status: "cancelled", reason: "its caller lead failed" });
    expect(outcome.state.agents["lead--orphan-a1"]?.status).toBe("cancelled");
  });

  it("refuses a spawn that would nest deeper than limits.maxDepth", async () => {
    const errors: string[] = [];
    const work: WorkScript = async (taskId, request) => {
      if (taskId === "lead") {
        const nested = await tool(request, "spawn", { ...spawnArgs("Inner", "inner.txt"), wait: true });
        if (nested.error) errors.push(String(nested.body));
      } else {
        const tooDeep = await tool(request, "spawn", spawnArgs("Deeper", "deeper.txt"));
        if (tooDeep.error) errors.push(String(tooDeep.body));
      }
      await commitFile(request.cwd, `${taskId}.txt`, "x\n");
      handoff(request.cwd, "done");
      return "handoff";
    };
    const { outcome } = await start(work, { limits: { ...DEFAULT_CONFIG.limits, maxDepth: 1 } });
    expect(outcome.status).toBe("completed");
    expect(errors).toEqual([expect.stringContaining("at most 1 deep")]);
    expect(Object.keys(outcome.state.tasks).sort()).toEqual(["lead", "lead--inner"]);
  });
});
