import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { OpenCodeStreamParser, opencodeCommand, opencodeEnvironment } from "../src/agents/opencode.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { fixturePath, ofKind, parseFixture } from "./helpers.js";

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { agentId: "t1-a1", prompt: "--a prompt\nwith literal $() and quotes", cwd: "/tmp/wt", model: "provider/model:name", extraArgs: [], readOnly: false, allowSubagents: true, writableDirs: ["/repo/.git"], env: {}, timeoutMs: 1000, rawLogPath: "/tmp/raw.jsonl", signal: new AbortController().signal, ...overrides };
}
function record(type: string, part: Record<string, unknown>) {
  return { type, sessionID: "ses_root", part: { id: "part", messageID: "message", ...part } };
}

describe("OpenCodeStreamParser", () => {
  it("normalizes the upstream CLI ordering example and counts each step only once", () => {
    const parser = new OpenCodeStreamParser();
    const events = parseFixture(parser, "opencode/upstream-ordering.jsonl");
    const duplicate = parseFixture(parser, "opencode/upstream-ordering.jsonl");
    expect(ofKind(events, "session")).toEqual([{ kind: "session", sessionId: "ses_root" }]);
    expect(ofKind(events, "message").map((e) => e.text)).toEqual(["before", "after"]);
    expect(ofKind(events, "tool_call")).toEqual([{ kind: "tool_call", callId: "call_bash", name: "bash", input: "printf tool", files: [] }]);
    expect(ofKind(events, "tool_result")).toEqual([{ kind: "tool_result", callId: "call_bash", ok: true, output: "tool" }]);
    expect(ofKind(events, "usage")).toEqual([
      { kind: "usage", inputTokens: 21, outputTokens: 5, cachedInputTokens: 7, costUsd: .01 },
      { kind: "usage", inputTokens: 28, outputTokens: 6, cachedInputTokens: 8, costUsd: .02 },
    ]);
    expect(ofKind(duplicate, "usage")).toEqual([]);
    expect(ofKind(duplicate, "tool_result")).toEqual([]);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "after" });
  });

  it("requires terminal stop and retains only final assistant text", () => {
    const parser = new OpenCodeStreamParser();
    const records = readFileSync(fixturePath("opencode/upstream-ordering.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    records.slice(0, 5).forEach((item) => parser.feed(item));
    expect(parser.finish()).toMatchObject({ ok: false, finalText: "before" });
    records.slice(5).forEach((item) => parser.feed(item));
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "after", sessionId: "ses_root" });
    parser.feed(record("step_start", { id: "next" }));
    expect(parser.finish().ok).toBe(false);
  });

  it("reports exposed task relationships without inventing background completion", () => {
    const parser = new OpenCodeStreamParser();
    const events = parseFixture(parser, "opencode/synthetic-subagents.jsonl");
    expect(ofKind(events, "subagent_started").map((e) => [e.ref, e.parentRef, e.agentType])).toEqual([["ses_child1", undefined, "explore"], ["ses_child2", undefined, "explore"]]);
    expect(ofKind(events, "subagent_finished")).toEqual([{ kind: "subagent_finished", ref: "ses_child1", ok: true, summary: "Inspected" }]);
    expect(ofKind(events, "subagent_progress")).toEqual([{ kind: "subagent_progress", ref: "ses_child2", activity: "Running in background" }]);
    expect(ofKind(events, "tool_result").find((e) => e.callId === "call_bad")).toMatchObject({ ok: false, output: "File not found" });
    expect(ofKind(events, "tool_call").find((e) => e.callId === "call_bad")?.files).toEqual(["absent.ts"]);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "Recovered from missing file." });
  });

  it("keeps final text untruncated and deduplicates updated text parts", () => {
    const parser = new OpenCodeStreamParser();
    const long = "full response\n".repeat(1000);
    const events = parser.feed(record("text", { text: long }));
    expect(ofKind(events, "message")[0]?.text.length).toBeLessThan(long.length);
    expect(parser.feed(record("text", { text: long }))).toEqual([]);
    parser.feed(record("text", { id: "second", text: "End." }));
    parser.feed(record("step_finish", { id: "finish", reason: "stop" }));
    expect(parser.finish()).toMatchObject({ ok: true, finalText: long + "End." });
  });

  it("handles fatal errors, malformed records and incomplete streams", () => {
    const parser = new OpenCodeStreamParser();
    for (const value of [null, [], true, "bad", {}, { type: "future" }, { type: "text", part: null }, { type: "tool_use", part: { state: { input: [] } } }]) expect(() => parser.feed(value)).not.toThrow();
    expect(parser.finish().ok).toBe(false);
    parseFixture(parser, "opencode/synthetic-fatal.jsonl");
    expect(parser.finish()).toMatchObject({ ok: false, error: "Provider unavailable" });
    parser.feed({ type: "step_finish", sessionID: "ses_error", part: { id: "end", reason: "stop" } });
    expect(parser.finish().ok).toBe(false);
  });

  it.each(["length", "content-filter", "unknown", "tool-calls", "error"])("does not accept %s as overall success", (reason) => {
    const parser = new OpenCodeStreamParser();
    parser.feed(record("step_finish", { reason }));
    expect(parser.finish().ok).toBe(false);
  });

  it("supports current upstream tool IDs, nested metadata, and error messages", () => {
    const parser = new OpenCodeStreamParser();
    const events = parser.feed(record("tool_use", { id: "tool-id", partID: "part-id", tool: "task", state: { status: "error", input: { subagent_type: "explore" }, error: "Task failed", metadata: { metadata: { sessionId: "child", parentSessionId: "ses_root" } } } }));
    expect(ofKind(events, "tool_result")).toEqual([{ kind: "tool_result", callId: "tool-id", ok: false, output: "Task failed" }]);
    expect(ofKind(events, "subagent_finished")[0]).toMatchObject({ ref: "child", ok: false });
    parser.feed({ type: "error", error: { type: "aborted", message: "Interrupted" } });
    expect(parser.finish().error).toBe("Interrupted");
  });

  it("does not fabricate cost when the record has only tokens", () => {
    const parser = new OpenCodeStreamParser();
    const events = parser.feed(record("step_finish", { reason: "stop", tokens: { input: 3, output: 4 } }));
    expect(ofKind(events, "usage")[0]).toEqual({ kind: "usage", inputTokens: 3, outputTokens: 4, cachedInputTokens: 0 });
  });

  it("assembles final text even if text arrives after the terminal step", () => {
    const parser = new OpenCodeStreamParser();
    parser.feed(record("text", { id: "early", messageID: "earlier", text: "Working..." }));
    parser.feed(record("step_finish", { reason: "stop" }));
    parser.feed(record("text", { id: "late", text: "Final answer" }));
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "Final answer" });
  });
});

describe("OpenCode commands and permissions", () => {
  it("passes worker model, effort, executable and extra arguments; sends prompt unchanged through stdin", () => {
    const req = request({ effort: "high", extraArgs: ["--thinking"] });
    expect(opencodeCommand(req, { command: "/custom/opencode", extraArgs: ["--title", "work"] })).toEqual({ command: "/custom/opencode", args: ["run", "--format", "json", "--model", "provider/model:name", "--auto", "--variant", "high", "--title", "work", "--thinking", "--agent", "octoswarm-worker"], stdin: req.prompt });
  });

  it("restricts planner/probe calls to read tools and forbids delegation even when requested", () => {
    const req = request({ readOnly: true });
    expect(opencodeCommand(req).args).toContain("octoswarm-planner");
    expect(opencodeCommand(req).args).not.toContain("--auto");
    const config = JSON.parse(opencodeEnvironment(req).OPENCODE_CONFIG_CONTENT!);
    expect(config.agent["octoswarm-planner"].permission).toMatchObject({ "*": "deny", read: "allow", glob: "allow", grep: "allow", edit: "deny", bash: "deny", task: "deny" });
  });

  it("preserves environment/config and can disable worker subagents", () => {
    const req = request({ allowSubagents: false, env: { KEY: "keep", OPENCODE_CONFIG_CONTENT: JSON.stringify({ provider: { local: {} }, agent: { other: { description: "keep" } } }) } });
    const env = opencodeEnvironment(req);
    expect(env.KEY).toBe("keep");
    const config = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    expect(config).toMatchObject({ provider: { local: {} }, agent: { other: { description: "keep" }, "octoswarm-worker": { mode: "primary", permission: { task: "deny" } } } });
    expect(JSON.parse(req.env.OPENCODE_CONFIG_CONTENT!).agent["octoswarm-worker"]).toBeUndefined();
  });

  it("rejects invalid inline config instead of silently discarding it", () => {
    expect(() => opencodeEnvironment(request({ env: { OPENCODE_CONFIG_CONTENT: "[]" } }))).toThrow("OPENCODE_CONFIG_CONTENT");
    expect(() => opencodeEnvironment(request({ env: { OPENCODE_CONFIG_CONTENT: "not JSON" } }))).toThrow("OPENCODE_CONFIG_CONTENT must contain valid JSON");
  });
});
