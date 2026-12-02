import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { commitLeftovers } from "../src/git/git.js";
import { AgentRunner } from "../src/orchestrator/agent-runner.js";
import type { RunContext } from "../src/orchestrator/context.js";
import { HEARTBEAT_LOG_MS, Watchdog, type WatchedTask } from "../src/orchestrator/recovery.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { createRunState, foldEvents } from "../src/state/run-state.js";
import { FakeAdapter, defaultWork } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

type Draft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq" | "ts"> : never) : never;
const at = (minute: number): string => new Date(Date.UTC(2026, 9, 18, 8, minute)).toISOString();
const events = (...drafts: [number, Draft][]): RunEvent[] => drafts.map(([minute, draft], index) => ({ ...draft, seq: index + 1, ts: at(minute) }) as RunEvent);

const started: Draft = {
  type: "run_started", runId: "r", goal: "g", repo: "/r", baseSha: "a", integrationBranch: "octoswarm/r", concurrency: 1, budget: {},
};
const orchestrator: Draft = { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" };

describe("replaying a resumed run", () => {
  it("clears the earlier end and revives the orchestrator", () => {
    const state = foldEvents(
      events(
        [0, started],
        [0, orchestrator],
        [1, { type: "agent_finished", agentId: "orchestrator", status: "failed", summary: "git identity missing" }],
        [1, { type: "run_finished", status: "failed", reason: "git identity missing" }],
        [5, { type: "run_resumed", interruptedAgents: [], requeuedTasks: [] }],
      ),
    );
    expect(state.status).toBe("running");
    expect(state.endedAt).toBeUndefined();
    expect(state.finishReason).toBeUndefined();
    expect(state.agents.orchestrator).toMatchObject({ status: "running", finishedAt: undefined, summary: undefined });
    expect(state.totals.failed).toBe(0);
    expect(state.totals.active).toBe(1);
  });

  it("still ends the resumed session normally", () => {
    const state = foldEvents(
      events(
        [0, started],
        [0, orchestrator],
        [1, { type: "agent_finished", agentId: "orchestrator", status: "failed" }],
        [1, { type: "run_finished", status: "failed", reason: "first" }],
        [5, { type: "run_resumed", interruptedAgents: [], requeuedTasks: [] }],
        [9, { type: "agent_finished", agentId: "orchestrator", status: "done", summary: "goal complete" }],
        [9, { type: "run_finished", status: "completed", reason: "goal complete" }],
      ),
    );
    expect(state).toMatchObject({ status: "completed", finishReason: "goal complete", endedAt: at(9) });
    expect(state.agents.orchestrator).toMatchObject({ status: "done", summary: "goal complete" });
    expect(state.totals).toMatchObject({ done: 1, failed: 0, active: 0 });
  });
});

describe("an agent the watchdog stopped", () => {
  it("shows as failed with the reason, not cancelled", () => {
    const worker: Draft = { type: "agent_spawned", agentId: "m5-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "M5", taskId: "m5" };
    const state = foldEvents(
      events([0, started], [0, orchestrator], [1, worker], [30, { type: "agent_hung", agentId: "m5-a1", idleSeconds: 1213 }], [30, { type: "agent_finished", agentId: "m5-a1", status: "cancelled" }]),
    );
    expect(state.agents["m5-a1"]).toMatchObject({ status: "failed", hung: true, summary: "Stopped by the watchdog: no output for too long" });
  });

  it("leaves a deliberate stop as cancelled", () => {
    const worker: Draft = { type: "agent_spawned", agentId: "m5-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "M5", taskId: "m5" };
    const state = foldEvents(events([0, started], [0, orchestrator], [1, worker], [3, { type: "agent_finished", agentId: "m5-a1", status: "cancelled" }]));
    expect(state.agents["m5-a1"]?.status).toBe("cancelled");
  });
});

describe("watchdog heartbeats", () => {
  it("are logged on a change or every few minutes, not on every beat", () => {
    const dir = tempDir("octo-beat-");
    const log = new EventLog(join(dir, "events.jsonl"));
    const state = createRunState();
    const tasks: WatchedTask[] = [];
    const context = { state, log, config: { ...DEFAULT_CONFIG, recovery: { ...DEFAULT_CONFIG.recovery, hungMinutes: 0 } } } as unknown as RunContext;
    const watchdog = new Watchdog(context, () => tasks);
    const start = Date.parse(at(0));
    for (let beat = 0; beat < 20; beat++) watchdog.beat(start + beat * 30_000);
    expect(readEvents(log.path).filter((event) => event.type === "heartbeat")).toHaveLength(2);

    tasks.push({ taskId: "t", agentId: "a", abort: () => undefined } as unknown as WatchedTask);
    watchdog.beat(start + 20 * 30_000);
    watchdog.beat(start + 21 * 30_000);
    expect(readEvents(log.path).filter((event) => event.type === "heartbeat")).toHaveLength(3);
    expect(HEARTBEAT_LOG_MS).toBe(5 * 60_000);
  });
});

describe("leftover auto-commit", () => {
  it("commits edits and new files but leaves new symlinks out", async () => {
    const repo = tempDir("octo-leftover-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    writeFileSync(join(repo, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });

    const shared = tempDir("octo-shared-");
    mkdirSync(join(shared, "node_modules"));
    symlinkSync(join(shared, "node_modules"), join(repo, "node_modules"));
    writeFileSync(join(repo, "a.txt"), "a changed\n");
    mkdirSync(join(repo, "src"));
    writeFileSync(join(repo, "src", "new.ts"), "export {};\n");

    const result = await commitLeftovers(repo, "leftovers");
    expect(result.skipped).toEqual(["node_modules"]);
    expect(result.committed.sort()).toEqual(["a.txt", "src/new.ts"]);
    const tracked = execFileSync("git", ["ls-files"], { cwd: repo, encoding: "utf8" }).split("\n");
    expect(tracked).not.toContain("node_modules");
    expect(tracked).toContain("src/new.ts");

    const [line] = runEventLines({ seq: 1, ts: at(0), type: "leftovers_committed", taskId: "t", agentId: "t-a1", files: result.committed, skipped: result.skipped });
    expect(line).toMatchObject({ level: "warn" });
    expect(line?.text).toContain("left out symlinks: node_modules");
  });

  it("commits nothing when only a symlink is new", async () => {
    const repo = tempDir("octo-leftover-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
    symlinkSync("/tmp", join(repo, "link"));
    expect(await commitLeftovers(repo, "leftovers")).toEqual({ committed: [], skipped: ["link"], truncated: [] });
    expect(execFileSync("git", ["rev-list", "--count", "HEAD"], { cwd: repo, encoding: "utf8" }).trim()).toBe("1");
  });

  it("restores tracked files that a cut-short write left empty instead of committing them", async () => {
    const repo = tempDir("octo-leftover-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "scene.import"), "[remap]\nimporter=\"scene\"\n");
    writeFileSync(join(repo, "keep.txt"), "");
    writeFileSync(join(repo, "a.txt"), "a\n");
    execFileSync("git", ["add", "."], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
    writeFileSync(join(repo, "scene.import"), "");
    writeFileSync(join(repo, "a.txt"), "a changed\n");
    writeFileSync(join(repo, "new-empty.txt"), "");

    const result = await commitLeftovers(repo, "leftovers");
    expect(result.truncated).toEqual(["scene.import"]);
    expect(result.committed.sort()).toEqual(["a.txt", "new-empty.txt"]);
    expect(readFileSync(join(repo, "scene.import"), "utf8")).toBe("[remap]\nimporter=\"scene\"\n");
    expect(execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" })).toBe("");

    const [line] = runEventLines({ seq: 1, ts: at(0), type: "leftovers_committed", taskId: "t", agentId: "t-a1", files: result.committed, skipped: result.skipped, truncated: result.truncated });
    expect(line).toMatchObject({ level: "warn" });
    expect(line?.text).toContain("restored truncated (empty) files from HEAD: scene.import");
  });
});

describe("the full brief", () => {
  it("is stored as a run artifact when the logged copy is clipped", async () => {
    const dir = tempDir("octo-brief-");
    const raw = join(dir, "raw");
    const log = new EventLog(join(dir, "events.jsonl"));
    const prompt = `# Planning (revision 1)\n\n${"Long goal text. ".repeat(3000)}`;
    const adapter = new FakeAdapter(() => ({ summary: "s", tasks: [] }), defaultWork);
    await new AgentRunner(log, raw, {}, {}).run(
      adapter,
      { agentId: "planner-1", parentId: "orchestrator", role: "planner", title: "Plan", profile: { backend: "fake", model: "m" }, prompt, cwd: dir, readOnly: true, allowSubagents: false, writableDirs: [] },
      new AbortController().signal,
    );
    const spawned = readEvents(log.path).find((event) => event.type === "agent_spawned");
    expect(spawned?.type === "agent_spawned" && spawned.briefPath).toBe("raw/planner-1.brief.md");
    expect(spawned?.type === "agent_spawned" && spawned.brief).toContain("[truncated; the full brief is in raw/planner-1.brief.md]");
    expect(existsSync(join(raw, "planner-1.brief.md"))).toBe(true);
    expect(readFileSync(join(raw, "planner-1.brief.md"), "utf8")).toBe(prompt);
  });
});
