import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentAdapter, AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { SANDBOX_MARKER, SANDBOX_PROMPT } from "../src/agents/probe.js";

export type PlanScript = (revision: number, prompt: string) => object | Promise<object>;
export type WorkOutcome = "handoff" | "blocked" | "fail" | "abort" | "oom" | { error: string };
export type WorkScript = (taskId: string, request: AgentRunRequest, onEvent: AgentEventSink) => Promise<WorkOutcome>;

export interface FakeOptions {
  /** Error the preflight probe returns; the probe succeeds when unset. */
  probeError?: string;
  /** Error every planner call returns. */
  plannerError?: string;
  /** Output of the sandbox check's shell command when the sandbox cannot start; the check passes when unset. */
  sandboxError?: string;
}

/** Scripted in-process backend for orchestrator tests. Workers really edit and commit in their worktree. */
export class FakeAdapter implements AgentAdapter {
  readonly name = "fake";
  readonly calls: string[] = [];
  /** Every planner (read-only) request, in order. */
  readonly plannerRequests: AgentRunRequest[] = [];
  readonly shellProbe = { readOnly: true, label: "fake sandbox" };

  constructor(
    private readonly plan: PlanScript,
    private readonly work: WorkScript = defaultWork,
    private readonly options: FakeOptions = {},
  ) {}

  async version(): Promise<string> {
    return "fake 1.0";
  }

  async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    const base: AgentResult = { ok: true, finalText: "", exitCode: 0, timedOut: false, aborted: false };
    const failed = (error: string): AgentResult => ({ ...base, ok: false, exitCode: 1, error });
    if (request.prompt.startsWith("Reply with the single word OK")) {
      this.calls.push("probe");
      onEvent({ kind: "usage", inputTokens: 100, outputTokens: 1, cachedInputTokens: 0, costUsd: 0.001 });
      return this.options.probeError ? failed(this.options.probeError) : { ...base, finalText: "OK" };
    }
    if (request.prompt === SANDBOX_PROMPT) {
      this.calls.push("sandbox");
      onEvent({ kind: "tool_call", callId: "sandbox-1", name: "shell", input: `echo ${SANDBOX_MARKER}`, files: [] });
      onEvent({ kind: "usage", inputTokens: 200, outputTokens: 10, cachedInputTokens: 0, costUsd: 0.002 });
      if (this.options.sandboxError) {
        onEvent({ kind: "tool_result", callId: "sandbox-1", ok: false, output: this.options.sandboxError });
        return failed(this.options.sandboxError);
      }
      onEvent({ kind: "tool_result", callId: "sandbox-1", ok: true, output: `${SANDBOX_MARKER}\n` });
      return { ...base, finalText: SANDBOX_MARKER };
    }
    if (request.readOnly) {
      const revision = Number(/# Planning \(revision (\d+)\)/.exec(request.prompt)?.[1] ?? 0);
      this.calls.push(`plan:${revision}`);
      this.plannerRequests.push(request);
      if (this.options.plannerError) return failed(this.options.plannerError);
      onEvent({ kind: "usage", inputTokens: 1000, outputTokens: 200, cachedInputTokens: 0, costUsd: 0.01 });
      return { ...base, finalText: `Plan.\n\`\`\`json\n${JSON.stringify(await this.plan(revision, request.prompt))}\n\`\`\`` };
    }
    const taskId = /# Task ([a-z0-9-]+):/.exec(request.prompt)?.[1] ?? "unknown";
    this.calls.push(`work:${taskId}`);
    const outcome = await this.work(taskId, request, onEvent);
    if (outcome === "abort") return { ...base, ok: false, aborted: true, exitCode: null, error: "Stopped by orchestrator" };
    if (outcome === "fail") return failed("fake failure");
    if (outcome === "oom") return { ...base, ok: false, exitCode: null, signal: "SIGKILL", error: "Exited with code null: ", sessionId: `fake-session-${taskId}` };
    if (typeof outcome === "object") return failed(outcome.error);
    return { ...base, finalText: `${taskId} finished` };
  }
}

const execFileAsync = promisify(execFile);

export async function commitFile(cwd: string, file: string, content: string): Promise<void> {
  writeFileSync(join(cwd, file), content);
  await execFileAsync("git", ["add", file], { cwd });
  await execFileAsync("git", ["-c", "user.name=fake", "-c", "user.email=fake@test", "commit", "-q", "-m", `add ${file}`], { cwd });
}

export async function defaultWork(taskId: string, request: AgentRunRequest, onEvent: AgentEventSink): Promise<"handoff" | "blocked"> {
  onEvent({ kind: "tool_call", callId: `${taskId}-c1`, name: "Agent", input: "write tests", files: [] });
  onEvent({ kind: "subagent_started", ref: `${taskId}-sub1`, title: `tests for ${taskId}`, agentType: "general-purpose" });
  onEvent({ kind: "tool_call", callId: `${taskId}-c2`, name: "Write", input: `${taskId}.test.txt`, files: [`${taskId}.test.txt`], agentRef: `${taskId}-sub1` });
  onEvent({ kind: "subagent_finished", ref: `${taskId}-sub1`, ok: true, summary: "tests written", totalTokens: 500 });
  await commitFile(request.cwd, `${taskId}.txt`, `${taskId} ${Date.now()}\n`);
  onEvent({ kind: "usage", inputTokens: 5000, outputTokens: 800, cachedInputTokens: 1000, costUsd: 0.05 });
  writeFileSync(
    join(request.cwd, "HANDOFF.md"),
    `## Summary\nImplemented ${taskId}.\n\n## Decisions\n- ${taskId} uses plain text files\n\n## Facts\n- ${taskId}.txt holds the output\n\n## Open questions\n- none\n`,
  );
  return "handoff";
}
