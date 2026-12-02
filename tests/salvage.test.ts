import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { continuationNote } from "../src/orchestrator/recovery.js";
import type { AgentNode } from "../src/state/run-state.js";
import { FakeAdapter, commitFile, defaultWork, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-salvage-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

const plannerPrompts: string[] = [];

function start(work: WorkScript, overrides: (config: Config) => void = () => {}) {
  const repo = makeRepo();
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.merge.mode = "gated";
  config.recovery = { ...config.recovery, heartbeatSeconds: 1, hungMinutes: 3 / 60, retryBaseSeconds: 0 };
  overrides(config);
  const registry = new AdapterRegistry();
  registry.register(
    new FakeAdapter((revision, prompt) => {
      plannerPrompts.push(prompt);
      if (revision > 1) return { summary: "reviewed the salvaged work", goalComplete: true };
      return { summary: "one task", finishWhenDone: true, tasks: [{ id: "m5", title: "Opening campaign", objective: "Build missions 1-4", ownedPaths: [], definitionOfDone: ["missions pass"] }] };
    }, work),
  );
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const HANDOFF = "## Summary\nMissions 1-4 are built and every M5 test passes.\n\n## Facts\n- the Chromium suite takes 40 minutes\n";

/** Commits the work and writes the handoff, then never returns until the watchdog stops it (GHOSTLINE m5-a1). */
const finishThenHang: WorkScript = async (_taskId, request: AgentRunRequest) => {
  await commitFile(request.cwd, "missions.json", "[1, 2, 3, 4]\n");
  writeFileSync(join(request.cwd, "HANDOFF.md"), HANDOFF);
  await new Promise<void>((resolve) => request.signal.addEventListener("abort", () => resolve(), { once: true }));
  return "abort";
};

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

async function run(work: WorkScript, overrides?: (config: Config) => void) {
  plannerPrompts.length = 0;
  const { options } = start(work, overrides);
  const orchestrator = await Orchestrator.create("Build the opening campaign", options);
  const outcome = await orchestrator.execute();
  return { outcome, events: readEvents(join(orchestrator.runDir, "events.jsonl")) };
}

describe("salvaging an attempt that ended early but left its work", () => {
  it("merges a watchdog-stopped attempt with commits and a handoff instead of retrying it", async () => {
    let calls = 0;
    const { outcome, events } = await run(async (taskId, request, onEvent) => (++calls === 1 ? finishThenHang(taskId, request, onEvent) : defaultWork(taskId, request, onEvent)));

    expect(outcome.status).toBe("completed");
    expect(calls).toBe(1);
    expect(outcome.state.tasks.m5).toMatchObject({ status: "done", attempt: 1 });
    expect(outcome.state.tasks.m5?.reason).toContain("merged with caveats");
    expect(ofType(events, "attempt_salvaged")).toEqual([expect.objectContaining({ taskId: "m5", agentId: "m5-a1", commits: 1, reason: expect.stringContaining("no output for") })]);
    expect(ofType(events, "merge_succeeded")).toHaveLength(1);
    const note = ofType(events, "memory_write").find((event) => event.kind === "note" && event.text.includes("Completed with caveats"));
    expect(note?.text).toContain("m5-a1 ended early");
    // The planner looks again at work that merged with caveats.
    expect(plannerPrompts.at(-1)).toContain("Task m5 merged with caveats");
  });

  it("salvages a failed attempt with commits and a handoff", async () => {
    const { outcome, events } = await run(async (taskId, request, onEvent) => {
      await defaultWork(taskId, request, onEvent);
      return { error: "Exited with code 1: stream closed" };
    });
    expect(outcome.state.tasks.m5).toMatchObject({ status: "done", attempt: 1 });
    expect(ofType(events, "attempt_salvaged")[0]?.reason).toContain("stream closed");
  });

  it("retries when the salvaged work fails a gate, saying how the attempt ended", async () => {
    let calls = 0;
    const { outcome, events } = await run(
      async (taskId, request, onEvent) => (++calls === 1 ? finishThenHang(taskId, request, onEvent) : defaultWork(taskId, request, onEvent)),
      (config) => {
        config.gates = [{ type: "has-commits" }, { type: "command", run: "test -f m5.txt" }];
      },
    );
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(2);
    const retry = ofType(events, "task_status").find((event) => event.status === "queued" && event.reason?.includes("retrying"));
    expect(retry?.reason).toContain('gate "command: test -f m5.txt" failed');
    expect(retry?.reason).toContain("the attempt had ended early: no output for");
  });

  it("retries an early end with no commits or no handoff, as before", async () => {
    let calls = 0;
    const { outcome, events } = await run(async (taskId, request, onEvent) => {
      calls++;
      if (calls === 1) {
        writeFileSync(join(request.cwd, "HANDOFF.md"), HANDOFF);
        return "fail";
      }
      return defaultWork(taskId, request, onEvent);
    });
    expect(outcome.status).toBe("completed");
    expect(calls).toBe(2);
    expect(ofType(events, "attempt_salvaged")).toHaveLength(0);
  });
});

describe("the retry brief after an attempt that may have finished", () => {
  function agent(overrides: Partial<AgentNode>): AgentNode {
    return { id: "m5-a1", status: "cancelled", transcript: [], ...overrides } as AgentNode;
  }

  it("says the watchdog stopped it, quotes its last message and warns not to redo recorded work", async () => {
    const repo = makeRepo();
    execFileSync("git", ["checkout", "-q", "-b", "task"], { cwd: repo });
    await commitFile(repo, "missions.json", "[1]\n");
    writeFileSync(join(repo, "HANDOFF.md"), HANDOFF);
    const note = await continuationNote(repo, "main", agent({
      hung: true,
      summary: "Stopped by orchestrator",
      activity: "Bash",
      transcript: [{ kind: "message", seq: 1, ts: "", role: "assistant", text: "Missions 1-4 are finished, and every M5 test passes." }],
    }));
    expect(note).toContain("was stopped by the watchdog after producing no output for too long");
    expect(note).toContain("Its last message: Missions 1-4 are finished");
    expect(note).toContain("may have finished some or all of the work");
    expect(note).not.toContain("going quiet");
    expect(note).not.toContain("Stopped by orchestrator");
    expect(note).toContain("add missions.json");
  });

  it("names a failure and its error", async () => {
    const repo = makeRepo();
    writeFileSync(join(repo, "partial.txt"), "x\n");
    const note = await continuationNote(repo, "main", agent({ status: "failed", summary: "Exited with code 1", activity: "Edit" }));
    expect(note).toContain("failed: Exited with code 1");
    expect(note).toContain("Its last activity: Edit");
    expect(note).not.toContain("may have finished");
  });
});
