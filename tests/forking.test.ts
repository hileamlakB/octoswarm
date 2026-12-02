import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { cacheTitle, runCacheTitle } from "../ui/src/lib/format.js";
import { describe, expect, it } from "vitest";
import type { AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { claudeCommand } from "../src/agents/claude-code.js";
import { codexCommand } from "../src/agents/codex.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { TASK_MARKER, joinBrief, workerBrief, workerBriefParts, type WorkerBriefInput } from "../src/orchestrator/briefs.js";
import { baseAgentBackend, baseKey } from "../src/orchestrator/fork-base.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { resumableSession, retrySession } from "../src/orchestrator/recovery.js";
import { SessionUsageLedger, emptyTotals } from "../src/orchestrator/session-usage.js";
import { shippedTemplatePath } from "../src/prompts/templates.js";
import { foldEvents } from "../src/state/run-state.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const request = { agentId: "a", prompt: "p", cwd: "/w", model: "m", extraArgs: [], readOnly: false, allowSubagents: true, writableDirs: ["/repo/.git"], env: {}, rawLogPath: "/r", signal: new AbortController().signal } as AgentRunRequest;

describe("adapter command lines", () => {
  it("forks a Claude Code session with --resume and --fork-session", () => {
    const args = claudeCommand({ ...request, forkSessionId: "base-1", resumeSessionId: "ignored" }, {}).args;
    const at = args.indexOf("--resume");
    expect(args.slice(at, at + 3)).toEqual(["--resume", "base-1", "--fork-session"]);
    expect(args.filter((arg) => arg === "--resume")).toHaveLength(1);
    expect(claudeCommand({ ...request, resumeSessionId: "s1" }, {}).args).not.toContain("--fork-session");
  });

  it("forks a Codex thread with exec fork and the resume options", () => {
    const args = codexCommand({ ...request, forkSessionId: "th-1" }, {}).args;
    expect(args.slice(0, 3)).toEqual(["exec", "fork", "th-1"]);
    expect(args).not.toContain("-C");
    expect(args.join(" ")).toContain('sandbox_mode="workspace-write"');
    expect(args.join(" ")).toContain("sandbox_workspace_write.writable_roots=");
    expect(codexCommand({ ...request, resumeSessionId: "th-1" }, {}).args.slice(0, 3)).toEqual(["exec", "resume", "th-1"]);
  });
});

const spec = (id: string, extra: Partial<TaskSpec> = {}): TaskSpec => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`], budget: { maxCostUsd: 2 }, profile: "worker", revision: 1, ...extra });

function briefInput(id: string, extra: Partial<WorkerBriefInput> = {}): WorkerBriefInput {
  return {
    template: readFileSync(shippedTemplatePath("worker"), "utf8"),
    task: spec(id),
    branch: `octoswarm/r/${id}`,
    integrationBranch: "octoswarm/r/integration",
    memory: { text: `memory for ${id}`, slices: [] },
    attempt: 1,
    subagents: id === "alpha" ? "encouraged" : "off",
    steerToken: `osw-${id}`,
    tests: { merge: "`pnpm test`" },
    ...extra,
  };
}

describe("worker brief parts", () => {
  it("puts a part every worker shares word for word first and the task's own part last", () => {
    const alpha = workerBriefParts(briefInput("alpha"));
    const beta = workerBriefParts(briefInput("beta", { managedBy: { agentId: "lead-a1", branch: "octoswarm/r/lead" }, integrationBranch: "octoswarm/r/lead", runBranch: "octoswarm/r/integration" }));
    expect(alpha.shared).toBe(beta.shared);
    expect(alpha.shared).toContain("## Coordination tools");
    expect(alpha.shared).toContain("## When you finish");
    expect(alpha.shared).not.toContain("alpha");
    expect(alpha.shared).not.toContain("osw-");
    expect(alpha.task.startsWith("# Task alpha: Build alpha")).toBe(true);
    for (const own of ["memory for alpha", "osw-alpha", "Planned spend: about $2.", "Fan out."]) expect(alpha.task).toContain(own);
    expect(beta.task).toContain("created from `octoswarm/r/lead`");
    expect(workerBrief(briefInput("alpha"))).toBe(joinBrief(alpha));
    expect(alpha.task).not.toContain(TASK_MARKER);
  });

  it("has no shared part with a repository template that lacks the marker", () => {
    const parts = workerBriefParts(briefInput("alpha", { template: "# {{taskId}}\nHouse rules.\n" }));
    expect(parts.shared).toBe("");
    expect(parts.task).toContain("House rules.");
    expect(parts.task).toContain("## When you finish");
  });
});

describe("fork config", () => {
  it("defaults to bases on Claude Code, retries on, and spawn forks off", () => {
    expect(DEFAULT_CONFIG.fork).toEqual({ enabled: true, base: { "claude-code": true }, retries: true, baseMaxAgeMinutes: 60 });
    expect(DEFAULT_CONFIG.spawn.forkDefault).toBe(false);
  });

  it("parses per-backend bases, a switch for all, and rejects bad values", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { fork: { base: { codex: true } } }).fork.base).toEqual({ "claude-code": true, codex: true });
    expect(mergeConfig(DEFAULT_CONFIG, { fork: { base: false } }).fork.base).toEqual({ "claude-code": false });
    expect(mergeConfig(DEFAULT_CONFIG, { fork: { enabled: false, retries: false, baseMaxAgeMinutes: 20 }, spawn: { forkDefault: true } })).toMatchObject({ fork: { enabled: false, retries: false, baseMaxAgeMinutes: 20 }, spawn: { forkDefault: true } });
    expect(() => mergeConfig(DEFAULT_CONFIG, { fork: { base: { codex: "yes" } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { spawn: { forkDefault: 1 } })).toThrow(ConfigError);
  });

  it("keys bases by what changes the CLI's tools and prompt", () => {
    const profile = { backend: "claude-code", model: "claude-sonnet-5-5", effort: "low" };
    expect(baseKey(profile, true)).toBe(baseKey({ ...profile }, true));
    expect(baseKey(profile, true)).not.toBe(baseKey(profile, false));
    expect(baseKey(profile, true)).not.toBe(baseKey({ ...profile, effort: "high" }, true));
    expect(baseAgentBackend("fork-base:claude-code:abcd1234-1")).toBe("claude-code");
    expect(baseAgentBackend("alpha-a1")).toBeUndefined();
  });
});

describe("counting a forked session's usage", () => {
  it("counts only what the fork added to the totals it reports", () => {
    // Measured with Claude Code 2.1.302: the base, then a fork whose result includes the base's totals.
    const reported = { inputTokens: 92_473, outputTokens: 119, cachedInputTokens: 27_926, cacheWriteInputTokens: 64_541, costUsd: 0.1653 };
    const base = { ...reported, estimatedUsd: 0, settled: reported };
    const ledger = new SessionUsageLedger();
    ledger.seed("fork-1", base);
    const settled = ledger.settle("fork-1", { inputTokens: 168_731, outputTokens: 142, cachedInputTokens: 103_865, cacheWriteInputTokens: 64_860, costUsd: 0.174 });
    expect(settled.usage).toEqual({ inputTokens: 76_258, outputTokens: 23, cachedInputTokens: 75_939, cacheWriteInputTokens: 319 });
    expect(settled.costUsd).toBeCloseTo(0.0087, 6);
  });

  it("seeds a fork of a parent still mid-turn with what the parent last reported", () => {
    // Measured: a child forked while its parent ran reported only its own two requests ($0.0259).
    const ledger = new SessionUsageLedger();
    const parent = new SessionUsageLedger();
    parent.add("parent", { inputTokens: 40_000, outputTokens: 300, cachedInputTokens: 35_000, cacheWriteInputTokens: 5_000 }, 0.03, true);
    ledger.seed("child", { ...emptyTotals(), costUsd: 0.05, estimatedUsd: 0, settled: { ...emptyTotals(), costUsd: 0.05 } }, "parent");
    ledger.add("child", { inputTokens: 24_637, outputTokens: 20, cachedInputTokens: 21_312, cacheWriteInputTokens: 3_323 }, 0.0106, true);
    ledger.add("child", { inputTokens: 25_479, outputTokens: 281, cachedInputTokens: 24_635, cacheWriteInputTokens: 842 }, 0.0074, true);
    const settled = ledger.settle("child", { inputTokens: 50_116, outputTokens: 1_089, cachedInputTokens: 45_947, cacheWriteInputTokens: 4_165, costUsd: 0.0259 });
    expect(settled.costUsd).toBeCloseTo(0.0259 - 0.018, 6);

    const after = parent.settle("parent", { inputTokens: 40_000, outputTokens: 300, cachedInputTokens: 35_000, cacheWriteInputTokens: 5_000, costUsd: 0.031 });
    expect(after.costUsd).toBeCloseTo(0.001, 6);
    const later = new SessionUsageLedger();
    later.seed("child-2", { ...emptyTotals(), costUsd: 0.031, estimatedUsd: 0, settled: { inputTokens: 40_000, outputTokens: 300, cachedInputTokens: 35_000, cacheWriteInputTokens: 5_000, costUsd: 0.031 } });
    expect(later.settle("child-2", { inputTokens: 60_000, outputTokens: 400, cachedInputTokens: 54_000, cacheWriteInputTokens: 6_000, costUsd: 0.04 }).costUsd).toBeCloseTo(0.009, 6);
  });

  it("seeds the fork's session from its source when the log is replayed, so a later resume is not billed twice", () => {
    let seq = 0;
    const at = () => ({ seq: ++seq, ts: `2026-10-18T00:00:${String(seq).padStart(2, "0")}.000Z` });
    const usage = { inputTokens: 30_000, outputTokens: 5, cachedInputTokens: 0, cacheWriteInputTokens: 30_000 };
    const events = [
      { type: "fork_base_ready", ...at(), key: "k", backend: "claude-code", model: "m", sessionId: "base-1", sharedHash: "h", usage, costUsd: 0.12, durationMs: 4000 },
      { type: "agent_spawned", ...at(), agentId: "w-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "w", taskId: "w" },
      { type: "agent_session", ...at(), agentId: "w-a1", sessionId: "fork-1", forkedFrom: "base-1", fork: "base" },
      { type: "usage", ...at(), agentId: "w-a1", model: "m", usage: { inputTokens: 32_000, outputTokens: 10, cachedInputTokens: 30_000, cacheWriteInputTokens: 2_000 }, costUsd: 0.01, estimated: true, sessionId: "fork-1", contextTokens: 32_000 },
      { type: "agent_spawned", ...at(), agentId: "c-a1", parentId: "w-a1", role: "worker", backend: "claude-code", model: "m", title: "c", taskId: "c" },
      { type: "agent_session", ...at(), agentId: "c-a1", sessionId: "child-1", forkedFrom: "fork-1", fork: "parent", forkedFromAgent: "w-a1" },
    ] as RunEvent[];
    const state = foldEvents(events);
    // Forked mid-turn, the child reports only its own usage (measured: $0.0242, its own requests).
    expect(state.sessionUsage["child-1"]).toEqual(emptyTotals());
    expect(state.sessionUsage["fork-1"]).toMatchObject({ inputTokens: 62_000, cachedInputTokens: 30_000, cacheWriteInputTokens: 32_000 });
    expect(state.agents["w-a1"]).toMatchObject({ fork: { kind: "base", from: "base-1" }, firstRequest: { inputTokens: 32_000, cachedInputTokens: 30_000, cacheWriteInputTokens: 2_000, costUsd: 0.01 } });
    expect(state.forkBases.k).toMatchObject({ sessionId: "base-1", sharedHash: "h" });
    expect(state.totals).toMatchObject({ forkBases: 1, forked: 2, coldStarts: 1 });
    expect(state.totals.costUsd).toBeCloseTo(0.13, 9);
    expect(state.totals.forkBaseUsd).toBeCloseTo(0.12, 9);
    expect(state.totals.usage.cacheWriteInputTokens).toBe(32_000);
  });
});

describe("which retries continue the failed attempt", () => {
  const profile = { backend: "claude-code", model: "m" };
  function stateWith(agent: Record<string, unknown>, extra: RunEvent[] = []) {
    let seq = 0;
    const at = () => ({ seq: ++seq, ts: `2026-10-18T00:00:${String(seq).padStart(2, "0")}.000Z` });
    return foldEvents([
      { type: "task_created", ...at(), task: spec("t") },
      { type: "agent_spawned", ...at(), agentId: "t-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "t", taskId: "t" },
      { type: "agent_session", ...at(), agentId: "t-a1", sessionId: "s1" },
      ...(agent.contextTokens ? [{ type: "usage", ...at(), agentId: "t-a1", model: "m", usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 }, sessionId: "s1", contextTokens: agent.contextTokens }] : []),
      ...(agent.hung ? [{ type: "agent_hung", ...at(), agentId: "t-a1", idleSeconds: 1300 }] : []),
      { type: "agent_finished", ...at(), agentId: "t-a1", status: agent.status, summary: agent.summary },
      ...extra.map((event) => ({ ...event, ...at() })),
    ] as RunEvent[]);
  }

  it("continues a failed or sent-back attempt on the same model", () => {
    expect(retrySession(stateWith({ status: "failed", summary: "tests failed" }), "t", profile, 100_000)?.id).toBe("t-a1");
    expect(retrySession(stateWith({ status: "done" }), "t", profile, 100_000)?.id).toBe("t-a1");
  });

  it("starts fresh after a hang, a broken session, a large context, another model or an earlier continuation", () => {
    expect(retrySession(stateWith({ status: "failed", hung: true }), "t", profile, 100_000)).toBeUndefined();
    expect(retrySession(stateWith({ status: "failed", summary: "API Error: prompt is too long" }), "t", profile, 100_000)).toBeUndefined();
    expect(retrySession(stateWith({ status: "failed", contextTokens: 150_000 }), "t", profile, 100_000)).toBeUndefined();
    expect(retrySession(stateWith({ status: "failed" }), "t", { ...profile, model: "other" }, 100_000)).toBeUndefined();
    const continued = stateWith({ status: "failed" }, [
      { type: "agent_spawned", agentId: "t-a2", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "t", taskId: "x" } as RunEvent,
      { type: "agent_session", agentId: "t-a2", sessionId: "s2", forkedFrom: "s1", fork: "retry" } as RunEvent,
    ]);
    expect(retrySession(continued, "t", profile, 100_000)).toBeUndefined();
  });

  it("continues a session that a crash-safe resume already continued in place", () => {
    const resumed = stateWith({ status: "interrupted" }, [
      { type: "agent_spawned", agentId: "t-a2", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "t", taskId: "t" } as RunEvent,
      { type: "agent_session", agentId: "t-a2", sessionId: "s1", resumedFrom: "s1" } as RunEvent,
      { type: "agent_finished", agentId: "t-a2", status: "failed", summary: "tests failed" } as RunEvent,
    ]);
    expect(retrySession(resumed, "t", profile, 100_000)?.id).toBe("t-a2");
  });
});

describe("which crash-safe resumes continue the interrupted session", () => {
  const profile = { backend: "claude-code", model: "m" };
  function resumes(attempts: { sessionId?: string; resumedFrom?: string; status: string; summary?: string }[]) {
    let seq = 0;
    const at = () => ({ seq: ++seq, ts: `2026-10-18T00:00:${String(seq).padStart(2, "0")}.000Z` });
    return foldEvents([
      { type: "task_created", ...at(), task: spec("t") },
      ...attempts.flatMap((attempt, index) => [
        { type: "agent_spawned", ...at(), agentId: `t-a${index + 1}`, parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "t", taskId: "t" },
        ...(attempt.sessionId ? [{ type: "agent_session", ...at(), agentId: `t-a${index + 1}`, sessionId: attempt.sessionId, resumedFrom: attempt.resumedFrom }] : []),
        { type: "agent_finished", ...at(), agentId: `t-a${index + 1}`, status: attempt.status, summary: attempt.summary },
      ]),
    ] as RunEvent[]);
  }

  it("continues the same session across consecutive resumes", () => {
    expect(resumableSession(resumes([{ sessionId: "s1", status: "interrupted" }]), "t", profile)).toBe("s1");
    const twice = resumes([
      { sessionId: "s1", status: "interrupted" },
      { sessionId: "s1", resumedFrom: "s1", status: "interrupted" },
    ]);
    expect(resumableSession(twice, "t", profile)).toBe("s1");
    const thrice = resumes([
      { sessionId: "s1", status: "interrupted" },
      { sessionId: "s1", resumedFrom: "s1", status: "interrupted" },
      { sessionId: "s1", resumedFrom: "s1", status: "interrupted" },
    ]);
    expect(resumableSession(thrice, "t", profile)).toBe("s1");
  });

  it("continues the session a resume landed in, and starts fresh when the CLI rejected the session", () => {
    const moved = resumes([
      { sessionId: "s1", status: "interrupted" },
      { sessionId: "s2", resumedFrom: "s1", status: "interrupted" },
    ]);
    expect(resumableSession(moved, "t", profile)).toBe("s2");
    const rejected = resumes([
      { sessionId: "s1", status: "interrupted" },
      { status: "failed", summary: "No conversation found with session ID: s1" },
    ]);
    expect(resumableSession(rejected, "t", profile)).toBeUndefined();
  });
});

/** A fake backend that forks: bases answer READY, workers report a session and per-request usage. */
class ForkingAdapter extends FakeAdapter {
  readonly forksSessions = true;
  readonly forkCacheHits = true;
  readonly resumesSessions = true;
  readonly requests: AgentRunRequest[] = [];
  /** Files in a base's directory while it was primed. */
  readonly baseFiles: string[] = [];
  private sessions = 0;

  constructor(
    plan: PlanScript,
    private readonly outcome: (taskId: string, request: AgentRunRequest) => "handoff" | "fail" = () => "handoff",
  ) {
    super(plan);
  }

  override async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    const base: AgentResult = { ok: true, finalText: "", exitCode: 0, timedOut: false, aborted: false };
    if (request.readOnly || request.prompt.startsWith("Reply with the single word OK")) return super.run(request, onEvent);
    this.requests.push(request);
    const sessionId = request.resumeSessionId ?? (request.forkSessionId ? `fork-${++this.sessions}` : request.prompt.includes("reply with exactly: READY") ? `base-${++this.sessions}` : `fresh-${++this.sessions}`);
    onEvent({ kind: "session", sessionId });
    const inherited = request.forkSessionId || request.resumeSessionId ? 20_000 : 0;
    onEvent({ kind: "usage", inputTokens: 22_000, outputTokens: 10, cachedInputTokens: inherited, cacheWriteInputTokens: 22_000 - inherited, contextTokens: 22_000, model: "fake-worker" });
    if (request.prompt.includes("reply with exactly: READY")) {
      for (const file of ["CLAUDE.md", "README.md"]) if (existsSync(join(request.cwd, file))) this.baseFiles.push(file);
      return { ...base, finalText: "READY", sessionId };
    }
    const taskId = basename(request.cwd);
    if (this.outcome(taskId, request) === "fail") return { ...base, ok: false, exitCode: 1, error: "fake failure", sessionId };
    await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
    writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
    return { ...base, finalText: `${taskId} finished`, sessionId };
  }
}

function makeRepo(): string {
  const repo = tempDir("octo-fork-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  writeFileSync(join(repo, "CLAUDE.md"), "House rules.\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(adapter: ForkingAdapter) {
  const repo = makeRepo();
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const config: Config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.concurrency = 1;
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker", "concurrency"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  config.fork = { ...config.fork, base: { fake: true } };
  config.pricing = { ...config.pricing, "fake-worker": { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.3, cacheWritePerMTok: 3.75 } };
  return { repo, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const planTask = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });

describe("forked starts in a run", () => {
  it("forks fresh workers from one warm base session that holds the shared brief", async () => {
    const adapter = new ForkingAdapter((revision) => (revision === 1 ? { summary: "two", finishWhenDone: true, tasks: [planTask("alpha"), planTask("beta")] } : { summary: "done", goalComplete: true, tasks: [] }));
    const { options } = setup(adapter);
    const outcome = await (await Orchestrator.create("Build two", options)).execute();
    expect(outcome.status).toBe("completed");

    const [prime, ...workers] = adapter.requests;
    expect(prime?.prompt).toContain("## Coordination tools");
    expect(prime?.prompt).not.toContain("# Task ");
    expect(prime?.cwd).toContain("_fork-base-");
    expect(adapter.baseFiles).toEqual(["CLAUDE.md"]);
    expect(existsSync(prime!.cwd)).toBe(false);
    expect(workers.map((item) => item.forkSessionId)).toEqual(["base-1", "base-1"]);
    for (const worker of workers) {
      expect(worker.prompt.startsWith("# New task")).toBe(true);
      expect(worker.prompt).toContain(`Your working directory is now \`${worker.cwd}\``);
      expect(worker.prompt).not.toContain("## Coordination tools");
    }
    const { state } = outcome;
    expect(state.totals).toMatchObject({ forkBases: 1, forked: 2 });
    expect(state.agents["alpha-a1"]).toMatchObject({ fork: { kind: "base", from: "base-1" }, firstRequest: { cachedInputTokens: 20_000, cacheWriteInputTokens: 2_000 } });
    // The base's own cost counts once, in the base event; the forks add only their own usage.
    expect(state.totals.forkBaseUsd).toBeGreaterThan(0);
    expect(state.agents["alpha-a1"]?.usage.inputTokens).toBe(22_000);
  }, 60_000);

  it("continues a failed attempt's session on retry with a short brief", async () => {
    let attempts = 0;
    const adapter = new ForkingAdapter(
      (revision) => (revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [planTask("alpha")] } : { summary: "done", goalComplete: true, tasks: [] }),
      () => (++attempts === 1 ? "fail" : "handoff"),
    );
    const { options } = setup(adapter);
    options.config.fork.base = {};
    const outcome = await (await Orchestrator.create("Build one", options)).execute();
    expect(outcome.status).toBe("completed");
    const [first, retry] = adapter.requests;
    expect(first?.forkSessionId).toBeUndefined();
    expect(first?.prompt).toContain("## Coordination tools");
    expect(retry?.forkSessionId).toBe("fresh-1");
    expect(retry?.prompt.startsWith("# Retry")).toBe(true);
    expect(retry?.prompt).toContain("## Why it is retried");
    expect(retry?.prompt).toContain("osw-");
    expect(retry?.prompt).not.toContain("## Coordination tools");
    expect(outcome.state.agents["alpha-a2"]).toMatchObject({ fork: { kind: "retry", from: "fresh-1", fromAgent: "alpha-a1" } });
  }, 60_000);

  it("continues the interrupted session on every crash-safe resume, not just the first", async () => {
    const adapter = new ForkingAdapter(
      (revision) => (revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [planTask("alpha")] } : { summary: "done", goalComplete: true, tasks: [] }),
      (_taskId, request) => {
        // The crash keeps the earlier attempt's commit; stage something new so this attempt's commit is not empty.
        writeFileSync(join(request.cwd, `${request.agentId}.txt`), "\n");
        execFileSync("git", ["add", `${request.agentId}.txt`], { cwd: request.cwd });
        return "handoff";
      },
    );
    const { options } = setup(adapter);
    options.config.fork.base = {};
    const original = await Orchestrator.create("Build one", options);
    await original.execute();
    const { events: eventsPath, lock } = runPaths(original.runDir);
    const crashAfterSession = (agentId: string) => {
      const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
      const at = lines.findIndex((line) => line.includes('"type":"agent_session"') && line.includes(`"agentId":"${agentId}"`));
      expect(at).toBeGreaterThan(0);
      writeFileSync(eventsPath, `${lines.slice(0, at + 1).join("\n")}\n`);
      writeFileSync(lock, "999999");
    };

    crashAfterSession("alpha-a1");
    await (await Orchestrator.open(original.runId, options)).execute();
    crashAfterSession("alpha-a2");
    const outcome = await (await Orchestrator.open(original.runId, options)).execute();

    expect(outcome.status).toBe("completed");
    const alpha = adapter.requests.filter((item) => item.agentId.startsWith("alpha-a"));
    expect(alpha.map((item) => [item.agentId, item.resumeSessionId])).toEqual([["alpha-a1", undefined], ["alpha-a2", "fresh-1"], ["alpha-a3", "fresh-1"]]);
    expect(outcome.state.agents["alpha-a2"]).toMatchObject({ status: "interrupted", sessionId: "fresh-1", resumedFrom: "fresh-1" });
    expect(outcome.state.agents["alpha-a3"]).toMatchObject({ status: "done", sessionId: "fresh-1", resumedFrom: "fresh-1" });
  }, 120_000);
});

describe("cache hover text", () => {
  const usage = { inputTokens: 100_000, outputTokens: 500, cachedInputTokens: 90_000, cacheWriteInputTokens: 5_000 };

  it("describes an agent's cache hits, first request and fork", () => {
    const text = cacheTitle({ usage, fork: { kind: "base" }, firstRequest: { inputTokens: 40_000, cachedInputTokens: 36_000, costUsd: 0.03 } });
    expect(text).toBe(
      "Prompt cache: 90% of 100k input tokens read from cache.\nFirst request: $0.03, 90% of 40k from cache.\nStarted forked from the run's warm base session.",
    );
    expect(cacheTitle({ usage: { ...usage, inputTokens: 0, cachedInputTokens: 0 } })).toBeUndefined();
  });

  it("describes the run's cold starts and forks", () => {
    const text = runCacheTitle({ usage, costUsd: 10, coldStartUsd: 2.5, coldStarts: 4, forked: 3, forkBases: 1, forkBaseUsd: 0.08 });
    expect(text).toContain("First requests of 4 agents with per-request usage: $2.50 (25% of the cost).");
    expect(text).toContain("3 agents started from a forked session");
    expect(text).toContain("1 warm base session primed for $0.08.");
  });
});
