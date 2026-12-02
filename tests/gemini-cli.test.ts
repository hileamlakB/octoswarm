import { access, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GeminiCliAdapter, GeminiCliStreamParser, geminiCliCommand, geminiCliPolicy } from "../src/agents/gemini-cli.js";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { ofKind, parseFixture } from "./helpers.js";

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { agentId: "test", prompt: "brief", cwd: "/tmp", model: "gemini-model", extraArgs: [], readOnly: false, allowSubagents: true, writableDirs: ["/repo/.git"], env: {}, timeoutMs: 1000, rawLogPath: "/tmp/gemini-test.jsonl", signal: new AbortController().signal, ...overrides };
}

describe("GeminiCliStreamParser", () => {
  it("parses upstream formatter examples with correlated tools, metadata, user and assistant messages", () => {
    const parser = new GeminiCliStreamParser();
    const events = parseFixture(parser, "gemini-cli/upstream-format-examples.jsonl");
    expect(ofKind(events, "session")).toEqual([{ kind: "session", sessionId: "test-session-123", model: "gemini-2.0-flash-exp" }]);
    expect(ofKind(events, "message").map((event) => event.role)).toEqual(["user", "assistant"]);
    expect(ofKind(events, "tool_call")[0]).toMatchObject({ callId: "read-123", files: ["/path/to/file.txt"] });
    expect(ofKind(events, "tool_result")[0]).toMatchObject({ callId: "read-123", ok: true, output: "File contents here" });
    expect(ofKind(events, "usage")[0]).toMatchObject({ inputTokens: 50, outputTokens: 50, cachedInputTokens: 0 });
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "4", sessionId: "test-session-123" });
  });

  it("reports explicit native delegations without inventing child sessions, progress, costs or nested parents", () => {
    const parser = new GeminiCliStreamParser();
    const events = parseFixture(parser, "gemini-cli/delegation-and-models-synthetic.jsonl");
    expect(ofKind(events, "subagent_started")).toEqual([{ kind: "subagent_started", ref: "native-delegation-1", title: "Find the parser entry point", agentType: "codebase_investigator", prompt: "Find the parser entry point" }]);
    expect(ofKind(events, "subagent_finished")).toEqual([{ kind: "subagent_finished", ref: "native-delegation-1", ok: true, summary: "Parser is in src/parse.ts" }]);
    expect(ofKind(events, "subagent_progress")).toEqual([]);
    expect(ofKind(events, "tool_result").map((event) => event.ok)).toEqual([true, false]);
    const usage = ofKind(events, "usage");
    expect(usage.map((event) => event.model)).toEqual(["gemini-pro", "gemini-flash"]);
    expect(usage.reduce((total, event) => total + event.inputTokens, 0)).toBe(150);
    expect(usage.reduce((total, event) => total + event.cachedInputTokens, 0)).toBe(60);
    expect(usage.reduce((total, event) => total + event.outputTokens, 0)).toBe(30);
    expect(usage.every((event) => event.costUsd === undefined)).toBe(true);
    expect(parser.finish()).toMatchObject({ ok: true, finalText: "The parser is in src/parse.ts." });
  });

  it("keeps the complete final assistant turn while clipping display events", () => {
    const parser = new GeminiCliStreamParser();
    parser.feed({ type: "message", role: "assistant", content: "Planning...", delta: true });
    parser.feed({ type: "tool_use", tool_name: "read_file", tool_id: "t", parameters: {} });
    const long = "answer ".repeat(1000);
    const events = parser.feed({ type: "message", role: "assistant", content: long, delta: true });
    parser.feed({ type: "message", role: "assistant", content: "END", delta: true });
    parser.feed({ type: "result", status: "success" });
    expect(ofKind(events, "message")[0]?.text).toContain("more chars]");
    expect(parser.finish().finalText).toBe(long + "END");
  });

  it("deduplicates repeated cumulative usage and counts only positive increases", () => {
    const parser = new GeminiCliStreamParser();
    const result = { type: "result", status: "success", stats: { input_tokens: 100, output_tokens: 20, cached: 40 } };
    expect(ofKind(parser.feed(result), "usage")).toHaveLength(1);
    expect(parser.feed(result)).toEqual([]);
    expect(parser.feed({ ...result, stats: { input_tokens: 120, output_tokens: 25, cached: 50 } })).toEqual([{ kind: "usage", inputTokens: 20, outputTokens: 5, cachedInputTokens: 10, model: undefined }]);
    expect(parser.feed(result)).toEqual([]);
  });

  it("reports fatal errors even if a later success record is emitted, while warnings are nonfatal", () => {
    const parser = new GeminiCliStreamParser();
    parser.feed({ type: "error", severity: "error", message: "Maximum session turns exceeded" });
    parser.feed({ type: "result", status: "success" });
    expect(parser.finish()).toMatchObject({ ok: false, error: "Maximum session turns exceeded" });
    const resultError = new GeminiCliStreamParser();
    resultError.feed({ type: "result", status: "error", error: { type: "AuthError", message: "Missing credentials" } });
    expect(resultError.finish()).toMatchObject({ ok: false, error: "Missing credentials" });
  });

  it("preserves failed tool and subagent outcomes without making a recovered run fail", () => {
    const parser = new GeminiCliStreamParser();
    parser.feed({ type: "tool_use", tool_name: "invoke_agent", tool_id: "a", parameters: { agent_name: "research", prompt: "find" } });
    const events = parser.feed({ type: "tool_result", tool_id: "a", status: "success", error: { message: "Cancelled" } });
    expect(ofKind(events, "tool_result")[0]?.ok).toBe(false);
    expect(ofKind(events, "subagent_finished")[0]).toMatchObject({ ref: "a", ok: false, summary: "Cancelled" });
    parser.feed({ type: "result", status: "success" });
    expect(parser.finish().ok).toBe(true);
  });

  it("ignores unknown and malformed records and does not succeed on incomplete streams", () => {
    const parser = new GeminiCliStreamParser();
    for (const value of [null, 0, [], "junk", { type: "unknown" }, { type: "message", role: "assistant", content: [] }, { type: "tool_use", tool_id: 7 }, { type: "tool_result", tool_id: "x" }, { type: "result", status: {} }]) {
      expect(parser.feed(value)).toEqual([]);
    }
    parser.feed({ type: "message", role: "assistant", content: "partial", delta: true });
    expect(parser.finish()).toMatchObject({ ok: false, finalText: "partial", error: expect.stringContaining("without a successful result") });
    const events = parser.feed({ type: "result", status: "success", stats: { input_tokens: "invalid", output_tokens: -4, cached: null, models: { broken: null } } });
    expect(events).toEqual([]);
  });
});

describe("Gemini CLI commands and permissions", () => {
  it("builds noninteractive worker commands with overrides, writable directories and extra arguments", () => {
    const spec = geminiCliCommand(request({ extraArgs: ["--debug"] }), { command: "/opt/gemini", extraArgs: ["--extensions", "none"] });
    expect(spec).toEqual({ command: "/opt/gemini", args: ["--output-format", "stream-json", "--model", "gemini-model", "--approval-mode", "yolo", "--include-directories", "/repo/.git", "--extensions", "none", "--debug", "--prompt", "brief"] });
  });

  it("uses plan mode plus a restrictive policy for planners/probes and denies native delegation when requested", () => {
    const planner = request({ readOnly: true, allowSubagents: false });
    expect(geminiCliCommand(planner, {}, "/tmp/policy.toml").args).toEqual(expect.arrayContaining(["--approval-mode", "plan", "--policy", "/tmp/policy.toml"]));
    const policy = geminiCliPolicy(planner)!;
    expect(policy).toContain('toolName = "*"\ndecision = "deny"');
    expect(policy).toContain('"read_file"');
    expect(policy).not.toContain('"exit_plan_mode"');
    expect(policy).not.toContain('"run_shell_command"');
    expect(policy).not.toContain('"invoke_agent"');
    expect(geminiCliPolicy(request({ allowSubagents: false }))).toContain('toolName = "invoke_agent"\ndecision = "deny"');
    expect(geminiCliPolicy(request())).toBeUndefined();
  });

  it("runs using the shared runner and removes temporary policy files after completion", async () => {
    const directory = await mkdtemp(join(tmpdir(), "octoswarm-gemini-test-"));
    try {
      const command = join(directory, "fake-gemini");
      await writeFile(command, `#!${process.execPath}\nconst fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst policyPath = args[args.indexOf('--policy') + 1];\nconsole.log(JSON.stringify({type:'message',role:'assistant',delta:true,content:JSON.stringify({policyPath,policy:fs.readFileSync(policyPath,'utf8'),cwd:process.cwd(),marker:process.env.TEST_MARKER})}));\nconsole.log(JSON.stringify({type:'result',status:'success'}));\n`, { mode: 0o755 });
      const adapter = new GeminiCliAdapter({ command });
      const result = await adapter.run(request({ cwd: directory, rawLogPath: join(directory, "raw.jsonl"), readOnly: true, env: { TEST_MARKER: "passed" } }), () => {});
      expect(result.ok).toBe(true);
      const output = JSON.parse(result.finalText) as { policyPath: string; policy: string; cwd: string; marker: string };
      expect(output.policy).toBe(geminiCliPolicy(request({ readOnly: true })));
      expect(output.cwd).toBe(await realpath(directory));
      expect(output.marker).toBe("passed");
      await expect(access(output.policyPath)).rejects.toThrow();
    } finally { await rm(directory, { recursive: true, force: true }); }
  });
});
