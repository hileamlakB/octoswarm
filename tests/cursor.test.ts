import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { CursorAdapter, CursorStreamParser, cursorCommand, describeCursorAuth, parseCursorModels, parseCursorStatus } from "../src/agents/cursor.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { classifyBackendFailure, describeBackendFailure } from "../src/agents/failure.js";
import { SANDBOX_MARKER } from "../src/agents/probe.js";
import { transcriptLines } from "../src/projects/log-lines.js";
import { ofKind, parseFixture } from "./helpers.js";

const dir = mkdtempSync(join(tmpdir(), "octo-cursor-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const request = (overrides: Partial<AgentRunRequest> = {}): AgentRunRequest => ({
  agentId: "a", prompt: "--a literal\nmultiline prompt", model: "model", cwd: "/tmp", env: {},
  readOnly: false, allowSubagents: true, writableDirs: [], extraArgs: [], timeoutMs: 1000,
  rawLogPath: "/tmp/raw", signal: new AbortController().signal, ...overrides,
});

describe("Cursor captured stream-json (CLI 2026.10.16)", () => {
  it("parses a worker run: session, thinking, read/shell/edit tools with files, final result and usage", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-worker.jsonl");
    expect(ofKind(events, "session")).toEqual([{ kind: "session", sessionId: "6d3477ac-07d0-485c-97f6-2948d08aebf5", model: "Composer 2.5 Fast" }]);
    expect(ofKind(events, "activity").map((event) => event.text)).toContain("thinking");
    expect(ofKind(events, "tool_call").map((event) => [event.name, event.files])).toEqual([
      ["read", ["/repo/a.txt"]],
      ["shell", []],
      ["edit", ["/repo/b.txt"]],
    ]);
    expect(ofKind(events, "tool_call")[1]?.input).toBe(`echo ${SANDBOX_MARKER}`);
    const results = ofKind(events, "tool_result");
    expect(results.every((event) => event.ok)).toBe(true);
    expect(results.find((event) => event.output.includes(SANDBOX_MARKER))?.output.trim()).toBe(SANDBOX_MARKER);
    expect(results.map((event) => event.output)).toContain("hello");
    // inputTokens excludes cache reads; Octoswarm's input count includes them.
    expect(ofKind(events, "usage")).toEqual([{ kind: "usage", inputTokens: 22689 + 7680, outputTokens: 167, cachedInputTokens: 7680 }]);
    expect(parser.finish()).toEqual({ ok: true, finalText: "DONE", error: undefined, sessionId: "6d3477ac-07d0-485c-97f6-2948d08aebf5" });
  });

  it("keeps the session id and cached usage of a resumed session", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-resume.jsonl");
    expect(ofKind(events, "session")[0]?.sessionId).toBe("6d3477ac-07d0-485c-97f6-2948d08aebf5");
    expect(ofKind(events, "usage")).toEqual([{ kind: "usage", inputTokens: 160 + 15200, outputTokens: 45, cachedInputTokens: 15200 }]);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "I created `b.txt` with the contents `world`." });
  });

  it("names MCP tools server.tool, extracts their text, and keeps messages sent before a tool call", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-mcp.jsonl");
    // Without partial output, the segment before a tool call carries model_call_id; it is a real message.
    expect(ofKind(events, "message").filter((event) => event.role === "assistant").map((event) => event.text)).toEqual([
      "Checking the `whoami` tool schema, then calling it.\n",
      "octotest-marker-42",
    ]);
    const calls = ofKind(events, "tool_call");
    expect(calls.map((event) => event.name)).toEqual(["getMcpTools", "octotest.whoami"]);
    expect(calls[1]?.input).toBe("{}");
    expect(ofKind(events, "tool_result").at(-1)).toMatchObject({ ok: true, output: "octotest-marker-42" });
    expect(parser.finish().ok).toBe(true);
  });

  it("turns Task tool calls into subagents with their conversation", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-subagent.jsonl");
    const started = ofKind(events, "subagent_started");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ title: "List workspace directory files", agentType: "cursor-explore" });
    expect(started[0]?.prompt).toContain("List all files in the workspace directory");
    const ref = started[0]!.ref;
    expect(ofKind(events, "tool_call").find((event) => event.callId === ref)?.name).toBe("task");
    const child = ofKind(events, "message").filter((event) => event.agentRef === ref);
    expect(child).toHaveLength(1);
    expect(child[0]?.text).toContain("Root-level entries");
    const finished = ofKind(events, "subagent_finished");
    expect(finished).toEqual([expect.objectContaining({ ref, ok: true })]);
    expect(finished[0]?.summary).toContain("Root-level entries");
    // Subagent events precede the parent's tool result, so the child is closed before the call.
    expect(events.findIndex((event) => event.kind === "subagent_finished")).toBeLessThan(events.findIndex((event) => event.kind === "tool_result" && event.callId === ref));
    expect(parser.finish().ok).toBe(true);
  });

  it("parses a real Octoswarm worker: glob patterns and files, commits, and the closing answer as final text", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-octoswarm-worker.jsonl");
    const calls = ofKind(events, "tool_call");
    expect(calls.map((event) => event.name)).toEqual(["read", "glob", "edit", "edit", "shell", "shell", "edit"]);
    const glob = calls.find((event) => event.name === "glob")!;
    expect(glob.input).toBe("**/*");
    const globResult = ofKind(events, "tool_result").find((event) => event.callId === glob.callId);
    expect(globResult?.output).toBe(".cursor/mcp.json\npackage.json\nREADME.md");
    expect(ofKind(events, "tool_result").some((event) => event.output.includes("Add slugify utility with node:test coverage."))).toBe(true);
    expect(ofKind(events, "usage")).toEqual([{ kind: "usage", inputTokens: 88748, outputTokens: 1687, cachedInputTokens: 73795 }]);
    const { finalText, ok } = parser.finish();
    expect(ok).toBe(true);
    expect(finalText.startsWith("**add-slugify** is done.")).toBe(true);
    expect(finalText).not.toContain("Exploring the repo");
  });

  it("reports failed and rejected sandboxed shell commands as failures with their output", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/captured-sandbox.jsonl");
    const results = ofKind(events, "tool_result");
    const denied = results.find((event) => event.output.includes("Operation not permitted"));
    expect(denied).toMatchObject({ ok: false });
    expect(denied?.output).toMatch(/^exit 1\n/);
    const rejected = results.filter((event) => event.output.startsWith("rejected by Cursor's permissions"));
    expect(rejected.map((event) => event.ok)).toEqual([false, false]);
    expect(rejected[1]?.output).toContain("curl -sI https://example.com");
    expect(results.filter((event) => event.ok).length).toBeGreaterThan(0);
    expect(parser.finish().ok).toBe(true);
  });
});

describe("Cursor transcripts in the projects log view", () => {
  it("shows tool calls, shell output and failures from a captured stream", () => {
    const raw = readFileSync(join(import.meta.dirname, "fixtures/cursor/captured-sandbox.jsonl"), "utf8").split("\n").filter(Boolean);
    const lines = raw.flatMap((line, index) => transcriptLines(line, `l${index}`));
    expect(lines.some((line) => line.level === "tool" && line.text.startsWith("shell touch inside.txt"))).toBe(true);
    expect(lines.some((line) => line.level === "tool" && line.text === "edit /repo/edited.txt")).toBe(true);
    expect(lines.some((line) => line.level === "error" && line.text.includes("Operation not permitted") && line.text.endsWith("(exit 1)"))).toBe(true);
    expect(lines.filter((line) => line.level === "error" && line.text.startsWith("rejected "))).toHaveLength(2);
    expect(lines[0]).toMatchObject({ level: "status", text: expect.stringContaining("Composer 2.5 Fast") });
  });
});

describe("Cursor documented and edge-case JSONL", () => {
  it("normalizes the documented example without inventing usage or subagents", () => {
    const parser = new CursorStreamParser();
    const events = parseFixture(parser, "cursor/documented.jsonl");
    expect(ofKind(events, "session")).toEqual([{ kind: "session", sessionId: "cursor-doc-session", model: "Claude 4 Sonnet" }]);
    expect(ofKind(events, "message").map(e => e.role)).toEqual(["user", "assistant", "assistant"]);
    expect(ofKind(events, "tool_call")[0]).toMatchObject({ callId: "read-1", name: "read", files: ["README.md"] });
    expect(ofKind(events, "tool_result")[0]).toMatchObject({ callId: "read-1", ok: true });
    expect(ofKind(events, "usage")).toEqual([]);
    expect(ofKind(events, "subagent_started")).toEqual([]);
    expect(parser.finish()).toMatchObject({ ok: true, sessionId: "cursor-doc-session", finalText: "Done!" });
  });

  it("keeps complete final text separate from clipped display messages", () => {
    const parser = new CursorStreamParser();
    const text = "a\n".repeat(5000);
    const events = parser.feed({ type: "assistant", message: { content: [{ type: "text", text }] } });
    expect(ofKind(events, "message")[0]?.text.length).toBeLessThan(text.length);
    expect(parser.finish()).toMatchObject({ ok: false, finalText: text });
    parser.feed({ type: "result", subtype: "success", result: text, session_id: "late-session" });
    expect(parser.finish()).toMatchObject({ ok: true, finalText: text, sessionId: "late-session" });
  });

  it("does not count partial-output flushes twice on incomplete streams", () => {
    const parser = new CursorStreamParser();
    const message = { content: [{ type: "text", text: "Hello" }] };
    expect(parser.feed({ type: "assistant", timestamp_ms: 1, message })).toEqual([{ kind: "progress", phase: "writing", outputTokens: 1 }]);
    expect(parser.feed({ type: "assistant", timestamp_ms: 2, model_call_id: "m", message })).toEqual([{ kind: "message", role: "assistant", text: "Hello" }]);
    expect(parser.feed({ type: "assistant", message })).toEqual([]);
    expect(parser.finish()).toMatchObject({ ok: false, finalText: "Hello" });
  });

  it("turns streamed deltas into progress and the flush into one message (captured --stream-partial-output)", () => {
    const parser = new CursorStreamParser();
    const lines = readFileSync(join(import.meta.dirname, "fixtures/cursor/captured-partial.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown);
    const events = lines.flatMap((record) => parser.feed(record));
    const messages = ofKind(events, "message").filter((event) => event.role === "assistant");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.text).toMatch(/^1\. Apple\n2\. Banana[\s\S]*60\. Ugli fruit$/);
    const progress = ofKind(events, "progress");
    expect(progress.filter((event) => event.phase === "thinking").length).toBeGreaterThan(0);
    const writing = progress.filter((event) => event.phase === "writing");
    expect(writing).toHaveLength(297);
    expect(writing.at(-1)!.outputTokens).toBeGreaterThan(150);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: messages[0]?.text });
    // The deltas stay out of the raw log; the flush and everything else stay in.
    expect(lines.filter((record) => parser.transient(record))).toHaveLength(297);
  });

  it("preserves tool failures without turning a recovered run into a fatal error", () => {
    const parser = new CursorStreamParser();
    const events = [
      { type: "tool_call", subtype: "started", call_id: "f", tool_call: { function: { name: "custom", arguments: '{"path":"file"}' } } },
      { type: "tool_call", subtype: "completed", call_id: "f", tool_call: { function: { result: { error: "missing" } } } },
      { type: "tool_call", subtype: "completed", call_id: "r", tool_call: { writeToolCall: { result: { rejected: { reason: "denied", path: "x" } } } } },
    ].flatMap(r => parser.feed(r));
    expect(ofKind(events, "tool_call")[0]).toMatchObject({ name: "custom", callId: "f", files: ["file"] });
    expect(ofKind(events, "tool_result").map(e => [e.callId, e.ok, e.output])).toEqual([["f", false, "missing"], ["r", false, "rejected by Cursor's permissions: denied (x)"]]);
    parser.feed({ type: "result", subtype: "success", result: "Recovered" });
    expect(parser.finish().ok).toBe(true);
  });

  it("marks a failed Task subagent as failed", () => {
    const parser = new CursorStreamParser();
    parser.feed({ type: "tool_call", subtype: "started", call_id: "t", tool_call: { taskToolCall: { args: { description: "d", prompt: "p" } } } });
    const events = parser.feed({ type: "tool_call", subtype: "completed", call_id: "t", tool_call: { taskToolCall: { args: {}, result: { error: "subagent crashed" } } } });
    expect(ofKind(events, "subagent_finished")).toEqual([{ kind: "subagent_finished", ref: "t", ok: false, summary: "subagent crashed" }]);
  });

  it("handles malformed/unknown records and missing or failed terminal results", () => {
    const parser = new CursorStreamParser();
    for (const value of [null, 1, [], "x", {}, { type: "new-event" }, { type: "assistant", message: { content: "bad" } },
      { type: "tool_call", call_id: "t", tool_call: { readToolCall: null } }, { type: "result", usage: "bad" }]) expect(() => parser.feed(value)).not.toThrow();
    const failed = new CursorStreamParser();
    expect(failed.finish().ok).toBe(false);
    failed.feed({ type: "result", subtype: "error", is_error: true, result: "authentication failed" });
    expect(failed.finish()).toMatchObject({ ok: false, error: "authentication failed" });
  });

  it("does not hide a fatal error behind a later success", () => {
    const parser = new CursorStreamParser();
    parser.feed({ type: "error", error: { message: "fatal" } });
    parser.feed({ type: "result", subtype: "success", result: "partial" });
    expect(parser.finish()).toMatchObject({ ok: false, error: "fatal" });
  });
});

describe("cursorCommand", () => {
  it("delivers the brief on stdin and runs workers with --force in a trusted workspace", () => {
    const req = request({ extraArgs: ["--profile-extra"], writableDirs: ["/repo/.git"] });
    expect(cursorCommand(req, { command: "/tools/cursor", extraArgs: ["--backend-extra"] })).toEqual({
      command: "/tools/cursor",
      args: ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", "--model", "model", "--force", "--backend-extra", "--profile-extra"],
      stdin: req.prompt,
    });
  });

  it("resumes a session with --resume", () => {
    const spec = cursorCommand(request({ resumeSessionId: "6d3477ac-07d0-485c-97f6-2948d08aebf5" }));
    expect(spec.args.slice(0, 9)).toEqual(["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", "--model", "model", "--resume", "6d3477ac-07d0-485c-97f6-2948d08aebf5"]);
    expect(spec.args).toContain("--force");
    expect(spec.stdin).toBe(request().prompt);
  });

  it("runs sandboxed workers without --force, with the git dir as an extra root", () => {
    const spec = cursorCommand(request({ writableDirs: ["/repo/.git", "/tmp/shared"] }), { sandbox: "enabled" });
    expect(spec.args).not.toContain("--force");
    expect(spec.args.join(" ")).toContain("--sandbox enabled --add-dir /repo/.git --add-dir /tmp/shared");
  });

  it("turns the sandbox off explicitly with bypass", () => {
    const spec = cursorCommand(request({ writableDirs: ["/repo/.git"] }), { sandbox: "bypass" });
    expect(spec.args.join(" ")).toContain("--force --sandbox disabled");
    expect(spec.args).not.toContain("--add-dir");
  });

  it.each([true, false])("uses read-only Ask mode for planners/probes (allowSubagents=%s), trusted, never forced", allowSubagents => {
    const spec = cursorCommand(request({ readOnly: true, allowSubagents }), { sandbox: "bypass" });
    expect(spec.command).toBe("agent");
    expect(spec.args.join(" ")).toContain("--mode ask");
    expect(spec.args).toContain("--trust");
    expect(spec.args).not.toContain("--force");
    expect(spec.args).not.toContain("--disable-subagents");
  });

  it("leaves Ask mode off for coordinated planners, whose permissions come from the project overlay", () => {
    const coordination = { configDir: "/private" } as AgentRunRequest["coordination"];
    const spec = cursorCommand(request({ readOnly: true, coordination }));
    expect(spec.args).not.toContain("--mode");
    expect(spec.args).not.toContain("--force");
  });
});

describe("Cursor catalog, auth and failures", () => {
  const modelsOutput = [
    "Available models",
    "",
    "auto - Auto (default)",
    "gpt-5.3-codex-low - Codex 5.3 Low",
    "composer-2.5 - Composer 2.5",
    "claude-opus-5-5-high - Claude Opus 5.5 1M High",
    "grok-4.7-low-fast - Grok 4.7  Low Fast\u200b\u200b",
    "Tip: use --model <id>",
    "",
  ].join("\n");

  it("parses model ids from `agent models`", () => {
    expect(parseCursorModels(modelsOutput)).toEqual(["auto", "gpt-5.3-codex-low", "composer-2.5", "claude-opus-5-5-high", "grok-4.7-low-fast"]);
    expect(parseCursorModels("not JSON\nnull\n")).toEqual([]);
  });

  it("reads only the authentication booleans from `agent status --format json`", () => {
    const status = JSON.stringify({ status: "authenticated", isAuthenticated: true, hasAccessToken: true, userInfo: { email: "person@example.test" } });
    expect(parseCursorStatus(status)).toBe(true);
    expect(parseCursorStatus(JSON.stringify({ isAuthenticated: false }))).toBe(false);
    expect(parseCursorStatus("Not logged in")).toBeUndefined();
    expect(describeCursorAuth({ loggedIn: true, apiKey: false })).toBe("logged in; CURSOR_API_KEY UNSET");
    expect(describeCursorAuth({ loggedIn: undefined, apiKey: true })).toBe("login unknown; CURSOR_API_KEY SET");
  });

  it("asks the CLI for status and models without printing account details or key values", async () => {
    const fake = join(dir, "fake-agent.cjs");
    writeFileSync(fake, `#!${process.execPath}
const args = process.argv.slice(2);
if (args[0] === "status") { console.log(JSON.stringify({ status: "unauthenticated", isAuthenticated: false, userInfo: { email: "person@example.test" } })); process.exit(1); }
if (args[0] === "models") console.log(${JSON.stringify(modelsOutput)});
`);
    chmodSync(fake, 0o755);
    const adapter = new CursorAdapter({ command: fake });
    const env = { PATH: process.env.PATH ?? "", CURSOR_API_KEY: "secret-value-123" };
    const line = await adapter.authStatus(env);
    expect(line).toBe("not logged in; CURSOR_API_KEY SET");
    expect(line).not.toContain("secret-value-123");
    expect(line).not.toContain("person@example.test");
    expect(await adapter.listModels(env)).toContain("composer-2.5");
    expect(await new CursorAdapter({ command: join(dir, "missing") }).authStatus({})).toBe("login unknown; CURSOR_API_KEY UNSET");
  });

  it("labels the sandbox check by the sandbox setting", () => {
    expect(new CursorAdapter().shellProbe).toEqual({ readOnly: false, label: "worker permissions (--force)" });
    expect(new CursorAdapter({ sandbox: "enabled" }).shellProbe.label).toBe("Cursor sandbox, as workers run");
  });

  it("classifies Cursor's unknown-model and login errors", () => {
    const unknown = classifyBackendFailure("Cannot use this model: nonexistent-xyz. Available models: auto, composer-2.5");
    expect(unknown?.kind).toBe("unsupported_model");
    const auth = classifyBackendFailure("Authentication required. Please run 'agent login' first, or set CURSOR_API_KEY.");
    expect(auth?.kind).toBe("auth");
    expect(describeBackendFailure(auth!, "cursor", "composer-2.5")).toContain("agent login");
  });
});
