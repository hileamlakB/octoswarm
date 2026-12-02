import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config, type MergeConfig } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

/** A fake backend with sessions: every run reports one, and a resumed run keeps the session it continues. */
class SessionFake extends FakeAdapter {
  readonly resumesSessions = true;
  readonly runs: { taskId: string; agentId: string; resumed?: string; prompt: string }[] = [];

  override async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    const taskId = /# Task ([a-z0-9-]+):/.exec(request.prompt)?.[1];
    const sessionId = request.resumeSessionId ?? `session-${request.agentId}`;
    if (!request.readOnly && request.agentId !== "probe") {
      this.runs.push({ taskId: taskId ?? conflictTask(request.prompt) ?? "?", agentId: request.agentId, resumed: request.resumeSessionId, prompt: request.prompt });
      onEvent({ kind: "session", sessionId });
    }
    const result = await super.run(request, onEvent);
    return { ...result, sessionId };
  }
}

/** A conflict retry's prompt has no "# Task" header; the agent id names the task. */
function conflictTask(prompt: string): string | undefined {
  return /conflicted in/.test(prompt) ? "retry" : undefined;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

const execFileAsync = promisify(execFile);

/** Work scripts must not block: the coordination server that checks their commits runs in this process. */
async function agit(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.editor=true", ...args], { cwd });
}

function makeRepo(): string {
  const repo = tempDir("octo-conflict-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

function testConfig(merge: Partial<MergeConfig>): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 2;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  // The merge-time path: without the pre-handoff sync, which would catch these conflicts first.
  config.handoff = { ...config.handoff, sync: "off" };
  config.merge = { ...config.merge, ...merge };
  return config;
}

const task = (id: string, files: string[]) => ({ id, title: `Build ${id}`, objective: `Write ${files.join(", ")}`, ownedPaths: files, dependsOn: [], definitionOfDone: ["done"] });

async function writeAndCommit(cwd: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  await agit(cwd, "add", "-A");
  await agit(cwd, "commit", "-q", "-m", "work");
}

function handoff(cwd: string, taskId: string): void {
  writeFileSync(join(cwd, "HANDOFF.md"), `## Summary\nImplemented ${taskId}.\n`);
}

/** Both tasks write the same files with their own content, so whichever merges second conflicts. */
function clashingWork(files: (taskId: string) => Record<string, string>, onRetry: (cwd: string, integration: string) => Promise<void>): WorkScript {
  return async (taskId, request) => {
    const integration = /git rebase ([^`\s]+)`/.exec(request.prompt)?.[1];
    if (integration) {
      await onRetry(request.cwd, integration);
      return "handoff";
    }
    await writeAndCommit(request.cwd, files(taskId));
    handoff(request.cwd, taskId);
    return "handoff";
  };
}

async function runWith(plan: PlanScript, work: WorkScript, merge: Partial<MergeConfig>) {
  const repo = makeRepo();
  const adapter = new SessionFake(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const options = { repo, config: testConfig(merge), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
  const orchestrator = await Orchestrator.create("Conflict test", options);
  const outcome = await orchestrator.execute();
  const events = readEvents(runPaths(orchestrator.runDir).events) as RunEvent[];
  return { repo, adapter, outcome, events, show: (path: string) => git(repo, "show", `${outcome.integrationBranch}:${path}`) };
}

const ofType = <T extends RunEvent["type"]>(events: RunEvent[], type: T) => events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);

describe("merge conflicts", () => {
  it("resumes the conflicting task's own session, which rebases and lands without the planner", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "Two", tasks: [task("alpha", ["shared.txt"]), task("beta", ["shared.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] };
    };
    const work = clashingWork(
      (id) => ({ "shared.txt": `${id}\n` }),
      async (cwd, integration) => {
        try {
          await agit(cwd, "merge", "--no-edit", integration);
        } catch {
          writeFileSync(join(cwd, "shared.txt"), "alpha\nbeta\n");
          await agit(cwd, "add", "shared.txt");
          await agit(cwd, "commit", "-q", "--no-edit");
        }
      },
    );
    const { adapter, outcome, events, show } = await runWith(plan, work, { conflictRetries: 2 });

    const started = ofType(events, "conflict_retry_started");
    expect(started).toHaveLength(1);
    const loser = started[0]!.taskId;
    expect(started[0]).toMatchObject({ retry: 1, max: 2, attempt: 1, conflictFiles: ["shared.txt"] });
    expect(ofType(events, "conflict_retry_result")).toEqual([expect.objectContaining({ taskId: loser, retry: 1, outcome: "merged" })]);

    const runs = adapter.runs.filter((run) => run.agentId.startsWith(`${loser}-`));
    expect(runs).toHaveLength(2);
    expect(runs[1]!.resumed).toBe(`session-${runs[0]!.agentId}`);
    expect(runs[1]!.prompt).toContain("conflicted in: shared.txt");

    expect(outcome.state.tasks.alpha?.status).toBe("done");
    expect(outcome.state.tasks.beta?.status).toBe("done");
    expect(outcome.state.tasks[loser]?.attempt).toBe(1);
    expect(ofType(events, "task_escalated")).toHaveLength(0);
    expect(show("shared.txt")).toContain("alpha");
    expect(prompts.join("\n")).not.toContain("add a task that merges it");
    // The planner sees the hot file on its next pass.
    expect(prompts.slice(1).join("\n")).toContain("Merge conflict hot files this run:\n- shared.txt: 1 conflict");

    const replayed = foldEvents(events);
    expect(replayed.tasks[loser]?.conflictRetry).toMatchObject({ count: 1, open: false, outcome: "merged", files: ["shared.txt"] });
  }, 180_000);

  it("falls back to the planner once the conflict retries are used up", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "Two", tasks: [task("alpha", ["shared.txt"]), task("beta", ["shared.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] };
    };
    // The retry changes nothing, so the merge conflicts again.
    const work = clashingWork((id) => ({ "shared.txt": `${id}\n` }), async () => undefined);
    const { outcome, events } = await runWith(plan, work, { conflictRetries: 1 });

    const loser = ofType(events, "conflict_retry_started")[0]!.taskId;
    expect(ofType(events, "conflict_retry_started")).toHaveLength(1);
    expect(ofType(events, "conflict_retry_result")).toEqual([expect.objectContaining({ taskId: loser, outcome: "conflict" })]);
    expect(ofType(events, "merge_conflict").filter((event) => event.taskId === loser)).toHaveLength(2);
    expect(outcome.state.tasks[loser]?.status).toBe("failed");
    expect(outcome.state.tasks[loser]?.reason).toContain("merge conflict in shared.txt");
    expect(prompts.join("\n")).toContain(`Merging ${loser} into the integration branch conflicted in: shared.txt`);
  }, 180_000);

  it("sends a conflict straight to the planner with conflictRetries 0, and past maxMergeTasks marks it as needing attention", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "Two", tasks: [task("alpha", ["shared.txt"]), task("beta", ["shared.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] };
    };
    const work = clashingWork((id) => ({ "shared.txt": `${id}\n` }), async () => undefined);
    const { outcome, events } = await runWith(plan, work, { conflictRetries: 0, maxMergeTasks: 0 });

    expect(ofType(events, "conflict_retry_started")).toHaveLength(0);
    const attention = ofType(events, "merge_needs_attention");
    expect(attention).toHaveLength(1);
    const loser = attention[0]!.taskId;
    expect(attention[0]).toMatchObject({ origin: loser, history: [{ taskId: loser, files: ["shared.txt"] }] });
    expect(outcome.state.tasks[loser]?.needsAttention?.origin).toBe(loser);
    expect(prompts.join("\n")).toContain("Do not add another merge task for it");
  }, 180_000);

  it("resolves a conflict in derived files alone without an agent, running the regenerate command", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two", tasks: [task("alpha", ["gen/out.txt"]), task("beta", ["gen/out.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] });
    const work = clashingWork((id) => ({ "gen/out.txt": `${id}\n`, [`${id}.txt`]: `${id}\n` }), async () => undefined);
    const { outcome, events, show } = await runWith(plan, work, { derived: [{ paths: ["gen/**"], regenerate: "echo regenerated > gen/out.txt" }] });

    expect(ofType(events, "merge_conflict")).toHaveLength(0);
    expect(ofType(events, "conflict_retry_started")).toHaveLength(0);
    const derived = ofType(events, "derived_resolved");
    expect(derived).toEqual([expect.objectContaining({ files: ["gen/out.txt"], commands: ["echo regenerated > gen/out.txt"], ok: true })]);
    expect(derived[0]!.sha).toBeTruthy();
    expect(show("gen/out.txt")).toBe("regenerated");
    expect(outcome.state.tasks.alpha?.status).toBe("done");
    expect(outcome.state.tasks.beta?.status).toBe("done");
  }, 180_000);

  it("keeps the integration branch's derived file when there is no regenerate command", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two", tasks: [task("alpha", ["gen/out.txt"]), task("beta", ["gen/out.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] });
    const work = clashingWork((id) => ({ "gen/out.txt": `${id}\n`, [`${id}.txt`]: `${id}\n` }), async () => undefined);
    const { outcome, events, show } = await runWith(plan, work, { derived: [{ paths: ["gen/**"] }] });

    expect(ofType(events, "merge_conflict")).toHaveLength(0);
    const first = ofType(events, "merge_succeeded")[0]!.taskId;
    expect(show("gen/out.txt")).toBe(first);
    expect(ofType(events, "derived_resolved")).toEqual([expect.objectContaining({ files: ["gen/out.txt"], commands: [], ok: true })]);
    expect(outcome.state.tasks.alpha?.status).toBe("done");
    expect(outcome.state.tasks.beta?.status).toBe("done");
  }, 180_000);

  it("merges append-only union files without a conflict", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two", tasks: [task("alpha", ["registry.txt"]), task("beta", ["registry.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] });
    const work = clashingWork((id) => ({ "registry.txt": `${id}\n` }), async () => undefined);
    const { events, show } = await runWith(plan, work, { union: ["registry.txt"] });

    expect(ofType(events, "merge_conflict")).toHaveLength(0);
    expect(show("registry.txt").split("\n").sort()).toEqual(["alpha", "beta"]);
  }, 180_000);

  it("settles derived files in a mixed conflict and sends only the source files to the conflict retry", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "Two", tasks: [task("alpha", ["gen/out.txt", "src.txt"]), task("beta", ["gen/out.txt", "src.txt"])] } : { summary: "Done", goalComplete: true, tasks: [] });
    const work = clashingWork(
      (id) => ({ "gen/out.txt": `${id}\n`, "src.txt": `${id}\n` }),
      async (cwd, integration) => {
        try {
          await agit(cwd, "rebase", integration);
        } catch {
          writeFileSync(join(cwd, "src.txt"), "alpha\nbeta\n");
          await agit(cwd, "add", "src.txt");
          await agit(cwd, "rebase", "--continue");
        }
      },
    );
    const { outcome, events, show } = await runWith(plan, work, { derived: [{ paths: ["gen/**"] }] });

    const conflicts = ofType(events, "merge_conflict");
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.conflictFiles).toEqual(["src.txt"]);
    const loser = conflicts[0]!.taskId;
    expect(ofType(events, "conflict_retry_started")).toEqual([expect.objectContaining({ taskId: loser, conflictFiles: ["src.txt"] })]);
    expect(ofType(events, "conflict_retry_result")).toEqual([expect.objectContaining({ taskId: loser, outcome: "merged" })]);
    expect(show("src.txt")).toBe("alpha\nbeta");
    const winner = loser === "alpha" ? "beta" : "alpha";
    // The rebase kept the integration branch's generated file through the merge driver.
    expect(show("gen/out.txt")).toBe(winner);
    expect(outcome.state.tasks.alpha?.status).toBe("done");
    expect(outcome.state.tasks.beta?.status).toBe("done");
  }, 180_000);
});
