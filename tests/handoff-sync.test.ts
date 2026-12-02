import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { foldEvents, gatePassKey } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { STATE_DIR } from "../src/name.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const SESSION = "fake-handoff-session";
const SLOW = 120_000;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** Worker-side commits in tests; bypass hooks so slow hosts do not fail the pre-commit coordination fetch. */
const gitWorker = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

async function workerCommit(cwd: string, file: string, content: string): Promise<void> {
  writeFileSync(join(cwd, file), content);
  gitWorker(cwd, "add", file);
  gitWorker(cwd, "commit", "-q", "-m", `add ${file}`);
}

function writeHandoff(cwd: string, taskId: string): void {
  writeFileSync(join(cwd, "HANDOFF.md"), `## Summary\n${taskId} finished.\n`);
}

async function finishHandoff(taskId: string, request: AgentRunRequest, onEvent: AgentEventSink): Promise<"handoff"> {
  writeHandoff(request.cwd, taskId);
  onEvent({ kind: "usage", inputTokens: 100, outputTokens: 10, cachedInputTokens: 0, costUsd: 0.001 });
  return "handoff";
}

function mergeHeadPresent(cwd: string): boolean {
  try {
    git(cwd, "rev-parse", "-q", "--verify", "MERGE_HEAD");
    return true;
  } catch {
    return false;
  }
}

function makeRepo(files: Record<string, string> = {}): string {
  const repo = tempDir("octo-handoff-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "README.md"), "# test project\n");
  for (const [name, content] of Object.entries(files)) writeFileSync(join(repo, name), content);
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  return repo;
}

/** Integration worktree beside a task worktree (`.../worktrees/<runId>/<task>` → `.../_integration`). */
function integrationBeside(taskWorktree: string): string {
  return join(taskWorktree, "..", "_integration");
}

function commitOnBranch(cwd: string, edits: Record<string, string>, message: string): void {
  for (const [path, content] of Object.entries(edits)) writeFileSync(join(cwd, path), content);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-q", "-m", message);
}

/** Fake backend that reports a stable session so handoff resumes use the same session id. */
class SessionFakeAdapter implements AgentAdapter {
  readonly name = "fake";
  readonly resumesSessions = true;
  readonly shellProbe = { readOnly: true, label: "fake sandbox" };

  constructor(private readonly inner: FakeAdapter) {}

  version(): Promise<string> {
    return this.inner.version();
  }

  async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    onEvent({ kind: "session", sessionId: SESSION });
    const result = await this.inner.run(request, onEvent);
    return { ...result, sessionId: SESSION };
  }
}

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

const task = (id: string) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn: [],
  definitionOfDone: [`${id}.txt exists`],
});

function testConfig(overrides: Partial<Config> = {}): Config {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.gates = [{ type: "has-commits" }];
  config.completionGates = [];
  config.tests = { ...DEFAULT_CONFIG.tests, merge: [], final: [] };
  config.recovery = { ...config.recovery, retryBaseSeconds: 0, retryMaxSeconds: 0 };
  config.budget = { ...config.budget, stopGraceMinutes: 0 };
  config.maxAttempts = 2;
  return { ...config, ...overrides };
}

function setup(plan: PlanScript, work: WorkScript, overrides: Partial<Config> = {}) {
  const repo = makeRepo();
  const fake = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(new SessionFakeAdapter(fake));
  return {
    repo,
    fake,
    options: { repo, config: testConfig(overrides), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry },
  };
}

describe("worker handoff sync and checks", { concurrent: false }, () => {
  it(
    "merges the integration branch into the task branch before gating when integration moved",
    async () => {
      const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
      const work: WorkScript = async (taskId, request, onEvent) => {
        await workerCommit(request.cwd, "one.txt", "worker one\n");
        commitOnBranch(integrationBeside(request.cwd), { "shared.txt": "integration advance\n" }, "advance integration");
        return finishHandoff(taskId, request, onEvent);
      };
      const { repo, fake, options } = setup(plan, work);
      const orchestrator = await Orchestrator.create("Handoff merge", options);
      const outcome = await orchestrator.execute();

      expect(outcome.status).toBe("completed");
      expect(outcome.state.tasks.one?.status).toBe("done");
      expect(fake.calls.filter((call) => call.startsWith("work:one"))).toHaveLength(1);
      const syncEvents = ofType(readEvents(runPaths(orchestrator.runDir).events), "handoff_sync_result");
      expect(syncEvents.some((event) => event.outcome === "merged")).toBe(true);
      const integration = outcome.integrationBranch;
      expect(git(repo, "show", `${integration}:shared.txt`)).toContain("integration advance");
      expect(git(repo, "show", `${integration}:one.txt`)).toContain("worker one");
    },
    SLOW,
  );

  it(
    "resumes the same session to resolve a sync conflict, then gates and merges combined content",
    async () => {
      const repo = makeRepo({ "shared.txt": "line: base\n" });
      let pass = 0;
      const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
      const work: WorkScript = async (taskId, request, onEvent) => {
        pass++;
        if (pass === 1) {
          await workerCommit(request.cwd, "shared.txt", "line: worker\n");
          commitOnBranch(integrationBeside(request.cwd), { "shared.txt": "line: integration\n" }, "conflict on integration");
          writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
          return "handoff";
        }
        expect(request.prompt).toContain("conflicts in");
        expect(request.prompt).toContain("shared.txt");
        writeFileSync(join(request.cwd, "shared.txt"), "line: worker + integration\n");
        gitWorker(request.cwd, "add", "shared.txt");
        gitWorker(request.cwd, "commit", "-q", "--no-edit");
        return finishHandoff(taskId, request, onEvent);
      };
      const fake = new FakeAdapter(plan, work);
      const registry = new AdapterRegistry();
      registry.register(new SessionFakeAdapter(fake));
      const orchestrator = await Orchestrator.create("Handoff conflict", {
        repo,
        config: testConfig(),
        env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] },
        registry,
      });
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);

      expect(outcome.status).toBe("completed");
      expect(pass).toBe(2);
      expect(ofType(events, "continuation_requested")).toEqual([
        expect.objectContaining({ agentId: "one-a1", reason: "handoff_sync", sessionId: SESSION, continuation: 1 }),
      ]);
      expect(ofType(events, "agent_session").filter((event) => event.agentId === "one-a1").map((event) => event.resumedFrom)).toEqual([
        undefined,
        SESSION,
      ]);
      const syncOutcomes = ofType(events, "handoff_sync_result").map((event) => event.outcome);
      expect(syncOutcomes).toContain("conflict");
      expect(syncOutcomes.some((outcome) => outcome === "merged" || outcome === "up_to_date")).toBe(true);
      expect(git(repo, "show", `${outcome.integrationBranch}:shared.txt`)).toContain("worker + integration");
    },
    SLOW,
  );

  it(
    "resumes the same session when a handoff check fails, then passes and completes",
    async () => {
      let pass = 0;
      const plan: PlanScript = (revision) =>
        revision === 1 ? { summary: "one", tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] };
      const work: WorkScript = async (taskId, request, onEvent) => {
        pass++;
        if (pass === 1) {
          await workerCommit(request.cwd, "one.txt", "content\n");
          writeHandoff(request.cwd, taskId);
          return "handoff";
        }
        expect(request.prompt).toContain("check");
        expect(request.prompt).toContain("fixed.txt");
        await workerCommit(request.cwd, "fixed.txt", "ok\n");
        return finishHandoff(taskId, request, onEvent);
      };
      const { fake, options } = setup(plan, work, {
        handoff: { sync: "off", checks: [{ type: "command", run: "test -f fixed.txt" }], maxSyncResumes: 2, maxCheckResumes: 2 },
      });
      const orchestrator = await Orchestrator.create("Handoff check", options);
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);

      expect(outcome.status).toBe("completed");
      expect(outcome.state.tasks.one?.status).toBe("done");
      expect(ofType(events, "continuation_requested")).toEqual([
        expect.objectContaining({ reason: "handoff_check", sessionId: SESSION }),
      ]);
      const checks = ofType(events, "handoff_check_result");
      expect(checks.some((event) => !event.passed)).toBe(true);
      expect(checks.some((event) => event.passed)).toBe(true);
    },
    SLOW,
  );

  it(
    "fails the attempt when handoff checks never pass within maxCheckResumes",
    async () => {
      const plan: PlanScript = (revision) =>
        revision === 1 ? { summary: "one", tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] };
      let pass = 0;
      const work: WorkScript = async (taskId, request) => {
        pass++;
        if (pass === 1) await workerCommit(request.cwd, "one.txt", "x\n");
        writeHandoff(request.cwd, taskId);
        return "handoff";
      };
      const { options } = setup(plan, work, {
        handoff: { sync: "off", checks: [{ type: "command", run: "test -f fixed.txt" }], maxSyncResumes: 2, maxCheckResumes: 1 },
        maxAttempts: 1,
      });
      const orchestrator = await Orchestrator.create("Handoff check cap", options);
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);

      expect(ofType(events, "continuation_requested").filter((event) => event.reason === "handoff_check")).toHaveLength(1);
      expect(ofType(events, "handoff_check_result").some((event) => !event.passed)).toBe(true);
      expect(outcome.state.tasks.one?.status).toBe("failed");
      const failed = ofType(events, "task_status").find((event) => event.status === "failed" && event.taskId === "one");
      expect(failed?.reason).toContain('handoff check "command: test -f fixed.txt" failed');
      expect(pass).toBeGreaterThanOrEqual(2);
    },
    SLOW,
  );

  it(
    "gives up on unresolved sync conflicts and fails at merge time",
    async () => {
      const repo = makeRepo({ "shared.txt": "line: base\n" });
      let pass = 0;
      const plan: PlanScript = (revision) =>
        revision === 1 ? { summary: "one", tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] };
      const work: WorkScript = async (taskId, request) => {
        pass++;
        if (pass === 1) {
          await workerCommit(request.cwd, "shared.txt", "line: worker\n");
          commitOnBranch(integrationBeside(request.cwd), { "shared.txt": "line: integration\n" }, "conflict on integration");
          writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
          return "handoff";
        }
        writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nStill done.\n");
        return "handoff";
      };
      const fake = new FakeAdapter(plan, work);
      const registry = new AdapterRegistry();
      registry.register(new SessionFakeAdapter(fake));
      const orchestrator = await Orchestrator.create("Handoff sync cap", {
        repo,
        config: testConfig({ handoff: { sync: "merge", checks: [], maxSyncResumes: 1, maxCheckResumes: 2 }, maxAttempts: 1, merge: { ...DEFAULT_CONFIG.merge, conflictRetries: 0 } }),
        env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] },
        registry,
      });
      const runId = orchestrator.runId;
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);

      expect(outcome.state.tasks.one?.status).toBe("failed");
      expect(ofType(events, "handoff_sync_result").some((event) => event.outcome === "unresolved")).toBe(true);
      expect(ofType(events, "merge_conflict").some((event) => event.taskId === "one")).toBe(true);
      expect(mergeHeadPresent(join(repo, STATE_DIR, "worktrees", runId, "one"))).toBe(false);
      expect(pass).toBe(2);
    },
    SLOW,
  );

  it(
    "skips handoff when sync is off and there are no checks",
    async () => {
      const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
      const { fake, options } = setup(plan, defaultWork, { handoff: { sync: "off", checks: [], maxSyncResumes: 2, maxCheckResumes: 2 } });
      const orchestrator = await Orchestrator.create("No handoff", options);
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);

      expect(outcome.status).toBe("completed");
      expect(fake.calls.filter((call) => call.startsWith("work:one"))).toHaveLength(1);
      expect(events.some((event) => event.type === "handoff_sync_result")).toBe(false);
      expect(events.some((event) => event.type === "handoff_check_result")).toBe(false);
      expect(ofType(events, "continuation_requested").some((event) => event.reason === "handoff_sync" || event.reason === "handoff_check")).toBe(false);
    },
    SLOW,
  );

  it(
    "rebases onto the integration branch when handoff.sync is rebase",
    async () => {
      const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [task("one")] });
      const work: WorkScript = async (taskId, request, onEvent) => {
        await workerCommit(request.cwd, "one.txt", "worker\n");
        commitOnBranch(integrationBeside(request.cwd), { "upstream.txt": "rebase target\n" }, "move integration");
        return finishHandoff(taskId, request, onEvent);
      };
      const { options } = setup(plan, work, { handoff: { sync: "rebase", checks: [], maxSyncResumes: 2, maxCheckResumes: 2 } });
      const orchestrator = await Orchestrator.create("Handoff rebase", options);
      const outcome = await orchestrator.execute();
      const syncEvents = ofType(readEvents(runPaths(orchestrator.runDir).events), "handoff_sync_result");

      expect(outcome.status).toBe("completed");
      expect(syncEvents.some((event) => event.outcome === "rebased")).toBe(true);
      expect(syncEvents.every((event) => event.mode === "rebase")).toBe(true);
    },
    SLOW,
  );
});

describe("handoff config and replay", { concurrent: false }, () => {
  it("parses handoff settings and rejects invalid values", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { handoff: { sync: "rebase", maxSyncResumes: 0 } }).handoff).toMatchObject({ sync: "rebase", maxSyncResumes: 0 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { handoff: { sync: "pull" } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { handoff: { typo: true } })).toThrow(/not a setting/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { handoff: { checks: ["has-commits"] } })).toThrow(/only commands apply/);
  });

  it(
    "replays task.handoff and gatePasses from the event log",
    async () => {
      let pass = 0;
      const checkGate = "command: test -f fixed.txt";
      const plan: PlanScript = (revision) =>
        revision === 1 ? { summary: "one", tasks: [task("one")] } : { summary: "done", goalComplete: true, tasks: [] };
      const work: WorkScript = async (taskId, request, onEvent) => {
        pass++;
        if (pass === 1) {
          await workerCommit(request.cwd, "one.txt", "x\n");
          writeHandoff(request.cwd, taskId);
          return "handoff";
        }
        await workerCommit(request.cwd, "fixed.txt", "ok\n");
        return finishHandoff(taskId, request, onEvent);
      };
      const { options } = setup(plan, work, {
        handoff: { sync: "off", checks: [{ type: "command", run: "test -f fixed.txt", name: "precheck" }], maxSyncResumes: 2, maxCheckResumes: 2 },
      });
      const orchestrator = await Orchestrator.create("Handoff replay", options);
      const outcome = await orchestrator.execute();
      const events = readEvents(runPaths(orchestrator.runDir).events);
      const replayed = foldEvents(events);

      expect(outcome.state.tasks.one?.handoff?.check?.passed).toBe(true);
      expect(replayed.tasks.one?.handoff?.check).toMatchObject({ gate: checkGate, name: "precheck", passed: true });
      const passedCheck = ofType(events, "handoff_check_result").find((event) => event.passed && event.tree);
      expect(passedCheck?.tree).toBeDefined();
      expect(replayed.gatePasses[gatePassKey(checkGate, passedCheck!.tree!)]).toBe(passedCheck!.seq);
      expect(replayed.tasks.one?.handoff?.agentId).toBe("one-a1");
    },
    SLOW,
  );
});
