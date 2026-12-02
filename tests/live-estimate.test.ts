import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentAdapter, AgentEventSink, AgentRunRequest } from "../src/agents/adapter.js";
import { EventLog } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner } from "../src/orchestrator/agent-runner.js";
import { LiveUsageEstimate } from "../src/orchestrator/live-estimate.js";
import { createRunState, foldEvents } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const PRICE = { inputPerMTok: 1_000_000, outputPerMTok: 1_000_000, cachedInputPerMTok: 100_000 };

/** A backend that, like Codex, reports usage only when its turn ends. */
function turnEndAdapter(reportAtEnd: boolean): AgentAdapter {
  return {
    name: "late",
    async run(request: AgentRunRequest, onEvent: AgentEventSink) {
      onEvent({ kind: "tool_call", callId: "c1", name: "shell", input: "x".repeat(400), files: [] });
      onEvent({ kind: "tool_result", callId: "c1", ok: true, output: "y".repeat(4000) });
      await new Promise((resolve) => setTimeout(resolve, 5));
      if (request.signal.aborted) return { ok: false, finalText: "", exitCode: null, timedOut: false, aborted: true };
      if (reportAtEnd) onEvent({ kind: "usage", inputTokens: 10, outputTokens: 1, cachedInputTokens: 0 });
      return { ok: true, finalText: "done", exitCode: 0, timedOut: false, aborted: false };
    },
    async version() {
      return "1";
    },
  };
}

function launch(maxCostUsd?: number) {
  return {
    agentId: "w1",
    parentId: "orchestrator",
    role: "worker" as const,
    title: "work",
    profile: { backend: "late", model: "late-model" },
    prompt: "p".repeat(400),
    cwd: tmpdir(),
    readOnly: false,
    allowSubagents: false,
    writableDirs: [],
    timeoutMs: 10_000,
    maxCostUsd,
  };
}

function runner(dir: string) {
  const events: RunEvent[] = [];
  const log = new EventLog(join(dir, "events.jsonl"));
  log.subscribe((event) => events.push(event));
  return { events, runner: new AgentRunner(log, dir, {}, { "late-model": PRICE }) };
}

describe("live usage estimate", () => {
  it("counts each model call as reading the conversation so far, mostly from cache", () => {
    const estimate = new LiveUsageEstimate("a".repeat(400), { hiddenContextTokens: 0, reasoningTokensPerCall: 0 });
    estimate.modelOutput("b".repeat(40));
    estimate.toolOutput("c".repeat(400));
    estimate.modelOutput("d".repeat(40));
    expect(estimate.take()).toEqual({ inputTokens: 100 + 210, outputTokens: 20, cachedInputTokens: 110 });
    expect(estimate.take()).toBeUndefined();
  });

  it("adds the context and reasoning the stream does not show", () => {
    const estimate = new LiveUsageEstimate("a".repeat(400), { hiddenContextTokens: 1000, reasoningTokensPerCall: 50 });
    estimate.modelOutput("b".repeat(40));
    expect(estimate.take()).toEqual({ inputTokens: 1100, outputTokens: 60, cachedInputTokens: 0 });
  });

  it("is replaced by the real usage report, and kept when no report comes", async () => {
    const reported = runner(tempDir("octo-est-"));
    await reported.runner.run(turnEndAdapter(true), launch(), new AbortController().signal);
    expect(reported.events.some((event) => event.type === "usage_estimate")).toBe(true);
    const spawned = { type: "run_started", runId: "r", goal: "g", repo: "/", baseSha: "x", seq: 0, ts: new Date().toISOString() } as RunEvent;
    const state = foldEvents([spawned, ...reported.events], createRunState());
    expect(state.agents.w1?.costUsd).toBeCloseTo(11);
    expect(state.totals.costUsd).toBeCloseTo(11);

    const silent = runner(tempDir("octo-est-"));
    await silent.runner.run(turnEndAdapter(false), launch(), new AbortController().signal);
    expect(foldEvents([spawned, ...silent.events], createRunState()).totals.costUsd).toBeGreaterThan(100);
  });

  it("stops an agent whose estimate passes its budget before the backend reports", async () => {
    const { runner: agentRunner } = runner(tempDir("octo-est-"));
    const outcome = await agentRunner.run(turnEndAdapter(true), launch(50), new AbortController().signal);
    expect(outcome.overBudget).toBe(true);
    expect(outcome.result.ok).toBe(false);
  });
});
