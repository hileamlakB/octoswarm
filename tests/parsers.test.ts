import { describe, expect, it } from "vitest";
import { ClaudeStreamParser, claudeCommand } from "../src/agents/claude-code.js";
import { CodexStreamParser, codexCommand } from "../src/agents/codex.js";
import { CursorStreamParser } from "../src/agents/cursor.js";
import type { AgentRunRequest, AgentStreamEvent } from "../src/agents/adapter.js";
import { ofKind, parseFixture } from "./helpers.js";

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    agentId: "t1-a1",
    prompt: "brief",
    cwd: "/tmp/wt",
    model: "model-x",
    extraArgs: [],
    readOnly: false,
    allowSubagents: true,
    writableDirs: ["/repo/.git"],
    env: {},
    timeoutMs: 1000,
    rawLogPath: "/tmp/raw.jsonl",
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("ClaudeStreamParser", () => {
  it("captures a subagent spawned through the Agent tool (recorded stream)", () => {
    const parser = new ClaudeStreamParser();
    const events = parseFixture(parser, "claude-subagent.jsonl");
    const started = ofKind(events, "subagent_started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ title: "Count files via ls", agentType: "general-purpose", parentRef: undefined });
    const ref = started[0]?.ref;
    const nestedCalls = ofKind(events, "tool_call").filter((call) => call.agentRef === ref);
    expect(nestedCalls.map((call) => call.name)).toEqual(["Bash"]);
    const finished = ofKind(events, "subagent_finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ ref, ok: true, totalTokens: 16950 });
    const rootWrites = ofKind(events, "tool_call").filter((call) => call.agentRef === undefined && call.name === "Write");
    expect(rootWrites[0]?.files[0]).toMatch(/hello\.txt$/);
    expect(parser.finish()).toMatchObject({ ok: true });
  });

  it("treats only local_agent tasks as subagents, not background shell commands", () => {
    const parser = new ClaudeStreamParser();
    const records = [
      { type: "system", subtype: "task_started", tool_use_id: "toolu_agent", task_type: "local_agent", description: "Write store unit tests", subagent_type: "general-purpose", spawn_depth: 1 },
      { type: "system", subtype: "task_started", tool_use_id: "toolu_bash", task_type: "local_bash", description: "npm test" },
      { type: "system", subtype: "task_progress", tool_use_id: "toolu_bash", usage: { total_tokens: 10 } },
      { type: "system", subtype: "task_notification", tool_use_id: "toolu_bash", status: "completed" },
      { type: "system", subtype: "task_notification", tool_use_id: "toolu_agent", status: "completed", summary: "done" },
    ];
    const events = records.flatMap((record) => parser.feed(record));
    expect(ofKind(events, "subagent_started").map((event) => event.ref)).toEqual(["toolu_agent"]);
    expect(ofKind(events, "subagent_progress")).toHaveLength(0);
    expect(ofKind(events, "subagent_finished").map((event) => event.ref)).toEqual(["toolu_agent"]);
  });

  it("reports total cost once and never double counts tokens", () => {
    const events = parseFixture(new ClaudeStreamParser(), "claude-subagent.jsonl");
    const usage = ofKind(events, "usage");
    const cost = usage.reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(cost).toBeCloseTo(0.4015555, 6);
    const output = usage.reduce((sum, item) => sum + item.outputTokens, 0);
    expect(output).toBe(1159);
  });

  it("links a depth-2 subagent to its spawner even when task_started arrives first", () => {
    const parser = new ClaudeStreamParser();
    const events = parseFixture(parser, "claude-nested-depth2.jsonl");
    const started = ofKind(events, "subagent_started");
    expect(started).toHaveLength(2);
    const [outer, inner] = started;
    expect(outer?.parentRef).toBeUndefined();
    expect(inner?.parentRef).toBe(outer?.ref);
    const finished = ofKind(events, "subagent_finished").map((event) => event.ref);
    expect(new Set(finished)).toEqual(new Set([outer?.ref, inner?.ref]));
    const innerCalls = ofKind(events, "tool_call").filter((call) => call.agentRef === inner?.ref);
    expect(innerCalls.map((call) => call.name)).toContain("Bash");
  });

  it("treats cumulative result records as deltas", () => {
    const events = parseFixture(new ClaudeStreamParser(), "claude-nested-depth2.jsonl");
    const cost = ofKind(events, "usage").reduce((sum, item) => sum + (item.costUsd ?? 0), 0);
    expect(cost).toBeCloseTo(0.4847, 4);
  });

  it("fails when the stream ends without a result", () => {
    const parser = new ClaudeStreamParser();
    parser.feed({ type: "system", subtype: "init", session_id: "s1", model: "m" });
    expect(parser.finish()).toMatchObject({ ok: false, error: "No result record", sessionId: "s1" });
  });

  it("builds a headless command with read-only restrictions for planners", () => {
    const spec = claudeCommand(request({ readOnly: true }), { settingSources: "project,local" });
    expect(spec.args).toEqual(expect.arrayContaining(["-p", "--output-format", "stream-json", "--verbose", "--model", "model-x"]));
    expect(spec.args).toEqual(expect.arrayContaining(["--setting-sources", "project,local", "--disallowedTools"]));
    expect(spec.stdin).toBe("brief");
    expect(spec.args).not.toContain("--effort");
  });

  it("reports a long response as progress while it streams, and keeps the deltas out of the raw log", () => {
    const parser = new ClaudeStreamParser();
    expect(claudeCommand(request(), {}).args).toContain("--include-partial-messages");
    expect(parser.feed({ type: "system", subtype: "thinking_tokens", estimated_tokens: 1200, estimated_tokens_delta: 150 })).toEqual([
      { kind: "progress", phase: "thinking", outputTokens: 1200, agentRef: undefined },
    ]);
    const stream = (event: object, parent: string | null = null) => ({ type: "stream_event", event, parent_tool_use_id: parent, session_id: "s" });
    expect(parser.feed(stream({ type: "message_start", message: { id: "m1" } }))).toEqual([]);
    expect(parser.feed(stream({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }))).toEqual([{ kind: "progress", phase: "writing", outputTokens: 0, agentRef: undefined }]);
    const deltas = Array.from({ length: 10 }, () => parser.feed(stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "x".repeat(400) } }))).flat();
    expect(deltas.at(-1)).toEqual({ kind: "progress", phase: "writing", outputTokens: 1000, agentRef: undefined });
    expect(parser.feed(stream({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t", name: "Write", input: {} } }))[0]).toMatchObject({ phase: "tool", tool: "Write" });
    expect(parser.feed(stream({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"a\":1}" } }, "toolu_parent"))).toEqual([]);
    // With deltas arriving, the thinking estimates would count twice.
    expect(parser.feed({ type: "system", subtype: "thinking_tokens", estimated_tokens: 50 })).toEqual([]);
    expect(parser.transient(stream({ type: "message_stop" }))).toBe(true);
    expect(parser.transient({ type: "assistant", message: { content: [] } })).toBe(false);
    // The complete record still makes the transcript.
    const complete = parser.feed({ type: "assistant", message: { id: "m1", content: [{ type: "text", text: "the plan" }] } });
    expect(ofKind(complete, "message")).toEqual([{ kind: "message", role: "assistant", text: "the plan", agentRef: undefined }]);
  });

  it("passes a profile's effort to Claude Code", () => {
    const args = claudeCommand(request({ effort: "low" }), {}).args;
    expect(args[args.indexOf("--effort") + 1]).toBe("low");
  });
});

describe("CodexStreamParser", () => {
  it("parses a recorded codex exec --json stream", () => {
    const parser = new CodexStreamParser();
    const events = parseFixture(parser, "codex-collab.jsonl");
    expect(ofKind(events, "session")[0]?.sessionId).toBe("01a14d15-b773-7981-9528-c9f8db32abb1");
    expect(ofKind(events, "tool_call").map((call) => call.name)).toEqual(["wait", "shell"]);
    expect(ofKind(events, "usage")[0]).toMatchObject({ inputTokens: 51321, cachedInputTokens: 38266, cacheWriteInputTokens: 12985, outputTokens: 195 });
    expect(parser.finish()).toMatchObject({ ok: true });
    expect(parser.finish().finalText).toMatch(/codex\.txt/);
  });

  it("creates and finishes sub-agents from collab_tool_call items", () => {
    const events = parseFixture(new CodexStreamParser(), "codex-spawn-synthetic.jsonl");
    const started = ofKind(events, "subagent_started");
    expect(started).toEqual([
      expect.objectContaining({ ref: "thread-child-aaaa", parentRef: undefined, title: "Write unit tests for src/parse.ts" }),
    ]);
    expect(ofKind(events, "subagent_finished")).toEqual([
      expect.objectContaining({ ref: "thread-child-aaaa", ok: true, summary: "Added 6 tests in tests/parse.test.ts" }),
    ]);
    const patch = ofKind(events, "tool_call").find((call) => call.name === "apply_patch");
    expect(patch?.files).toEqual(["src/parse.ts", "src/index.ts"]);
    // output_tokens already includes the 200 reasoning tokens.
    expect(ofKind(events, "usage")[0]?.outputTokens).toBe(800);
  });

  it("reports turn failures", () => {
    const parser = new CodexStreamParser();
    parser.feed({ type: "thread.started", thread_id: "t" });
    parser.feed({ type: "turn.failed", error: { message: "model not found" } });
    expect(parser.finish()).toMatchObject({ ok: false, error: "model not found" });
  });

  it("keeps real error items as activity but not the notice for the steering hook's trust flag", () => {
    const parser = new CodexStreamParser();
    const notice = parser.feed({ type: "item.completed", item: { id: "item_0", type: "error", message: "`--dangerously-bypass-hook-trust` is enabled. Enabled hooks may run without review for this invocation." } });
    const real = parser.feed({ type: "item.completed", item: { id: "item_1", type: "error", message: "stream disconnected" } });
    const content = (events: AgentStreamEvent[]) => events.filter((event) => event.kind !== "progress");
    expect(content(notice)).toEqual([]);
    expect(content(real)).toEqual([{ kind: "activity", text: "error: stream disconnected" }]);
  });

  it("reports the model as generating from the turn's start and after each item", () => {
    const parser = new CodexStreamParser();
    expect(parser.feed({ type: "turn.started" })).toEqual([{ kind: "progress", phase: "thinking" }]);
    const started = parser.feed({ type: "item.started", item: { id: "c", type: "command_execution", command: "ls" } });
    expect(started.map((event) => event.kind)).toEqual(["tool_call"]);
    const done = parser.feed({ type: "item.completed", item: { id: "c", type: "command_execution", command: "ls", exit_code: 0, aggregated_output: "a" } });
    expect(done.map((event) => event.kind)).toEqual(["tool_result", "progress"]);
  });

  it("builds sandboxed commands and passes the git dir as writable", () => {
    const work = codexCommand(request({ effort: "high" }), {});
    expect(work.args).toEqual(expect.arrayContaining(["exec", "--json", "-s", "workspace-write", "--add-dir", "/repo/.git", "-"]));
    expect(work.args).toContain('model_reasoning_effort="high"');
    expect(codexCommand(request({ readOnly: true }), {}).args).toEqual(expect.arrayContaining(["-s", "read-only"]));
  });

  it("drops the sandbox flags when the backend is configured to bypass the sandbox", () => {
    const settings = { sandbox: "bypass" as const };
    for (const args of [
      codexCommand(request({ readOnly: true }), settings).args,
      codexCommand(request({}), settings).args,
      codexCommand(request({ resumeSessionId: "s1" }), settings).args,
    ]) {
      expect(args).toContain("--dangerously-bypass-approvals-and-sandbox");
      expect(args).not.toContain("-s");
      expect(args.some((arg) => arg.startsWith("sandbox_"))).toBe(false);
    }
  });
});

describe("CursorStreamParser", () => {
  it("parses tool calls and the final result", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor-synthetic.jsonl");
    expect(ofKind(events, "tool_call").map((call) => [call.name, call.input])).toEqual([
      ["shell", "ls"],
      ["write", "cursor.txt"],
    ]);
    expect(ofKind(events, "tool_result").every((result) => result.ok)).toBe(true);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "Wrote cursor.txt.", sessionId: "cursor-session-1" });
  });
});
