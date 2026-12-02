import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentRunRequest } from "../src/agents/adapter.js";
import { ClaudeCodeAdapter, ClaudeStreamParser, claudeCommand } from "../src/agents/claude-code.js";
import { CodexAdapter, codexCommand } from "../src/agents/codex.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { AgentRunner, type AgentLaunch } from "../src/orchestrator/agent-runner.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { foldEvents } from "../src/state/run-state.js";
import { ofKind, tempDir } from "./helpers.js";

const request: AgentRunRequest = {
  agentId: "w", prompt: "p", cwd: "/tmp", model: "m", extraArgs: [], readOnly: false, allowSubagents: true,
  writableDirs: [], env: {}, rawLogPath: "/tmp/r.jsonl", signal: new AbortController().signal,
};

describe("context config", () => {
  it("is off by default and parses compactAtTokens and strategy", () => {
    const rest = { maxToolOutputTokens: 4000, pollSeconds: 240 };
    expect(DEFAULT_CONFIG.context).toEqual({ strategy: "native", ...rest });
    expect(mergeConfig(DEFAULT_CONFIG, { context: { compactAtTokens: 150_000 } }).context).toEqual({ compactAtTokens: 150_000, strategy: "native", ...rest });
    expect(mergeConfig(DEFAULT_CONFIG, { context: { compactAtTokens: 200_000, strategy: "fresh" } }).context).toEqual({ compactAtTokens: 200_000, strategy: "fresh", ...rest });
  });

  it("rejects bad values and unknown keys", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { compactAtTokens: 500 } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { compactAtTokens: 150_000.5 } })).toThrow(/whole number/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { strategy: "summarize" } })).toThrow(/native.*fresh/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { context: { maxTokens: 1 } })).toThrow(/context.maxTokens is not a setting/);
  });
});

describe("native compaction", () => {
  it("sets Claude Code's auto-compact window, unless the environment already does", () => {
    expect(claudeCommand({ ...request, compactAtTokens: 150_000 }, {}).env).toMatchObject({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "150000" });
    expect(claudeCommand({ ...request, compactAtTokens: 150_000, env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "90000" } }, {}).env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
    expect(claudeCommand(request, {}).env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBeUndefined();
  });

  it("sets Codex's auto-compact token limit", () => {
    expect(codexCommand({ ...request, compactAtTokens: 150_000 }, {}).args).toEqual(expect.arrayContaining(["-c", "model_auto_compact_token_limit=150000"]));
    expect(codexCommand(request, {}).args.join(" ")).not.toContain("auto_compact");
  });

  it("is declared by the adapters that support it", () => {
    expect(new ClaudeCodeAdapter().compactsNatively).toBe(true);
    expect(new CodexAdapter().compactsNatively).toBe(true);
  });
});

describe("context size tracking", () => {
  it("reports each root turn's context from the Claude stream", () => {
    const parser = new ClaudeStreamParser();
    const usage = (id: string, input: number, written: number, read: number) => ({
      type: "assistant",
      parent_tool_use_id: null,
      message: { id, usage: { input_tokens: input, cache_creation_input_tokens: written, cache_read_input_tokens: read, output_tokens: 50 }, content: [] },
    });
    const events = [usage("m1", 10, 20_000, 0), usage("m2", 5, 1_000, 20_000)].flatMap((record) => parser.feed(record));
    expect(ofKind(events, "usage").map((event) => event.contextTokens)).toEqual([20_010, 21_005]);
  });

  it("keeps the latest and the largest context on the agent, and counts resets", () => {
    const base = { seq: 0, ts: "2026-10-18T00:00:00.000Z" };
    const usage = { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 };
    const events = [
      { ...base, type: "agent_spawned", agentId: "w1", parentId: "orchestrator", role: "worker", title: "W", backend: "claude-code" },
      { ...base, type: "usage", agentId: "w1", usage, contextTokens: 180_000 },
      { ...base, type: "usage", agentId: "w1", usage },
      { ...base, type: "context_reset", agentId: "w1", contextTokens: 180_000, compactAtTokens: 150_000 },
      { ...base, type: "usage", agentId: "w1", usage, contextTokens: 30_000 },
    ] as RunEvent[];
    expect(foldEvents(events).agents.w1).toMatchObject({ contextTokens: 30_000, maxContextTokens: 180_000, contextResets: 1 });
    expect(runEventLines(events[3]!).map((line) => line.text).join("\n")).toContain("next pass starts a fresh session");
  });
});

const FAKE_CLI = `#!${process.execPath}
const fs = require("fs");
const turns = JSON.parse(fs.readFileSync(process.env.FAKE_TURNS, "utf8"));
if (process.argv.slice(2).includes("mcp")) { process.stdout.write("[]\\n"); process.exit(0); }
let stdin = "";
process.stdin.on("data", (chunk) => { stdin += chunk; });
process.stdin.on("end", () => {
  const log = process.env.FAKE_CALLS;
  const index = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\\n").filter(Boolean).length : 0;
  fs.appendFileSync(log, JSON.stringify({ args: process.argv.slice(2), stdin }) + "\\n");
  for (const record of turns[Math.min(index, turns.length - 1)]) process.stdout.write(JSON.stringify(record) + "\\n");
});
`;

function turn(session: string, contextTokens: number, finalText: string): object[] {
  return [
    { type: "system", subtype: "init", session_id: session, model: "m" },
    { type: "assistant", parent_tool_use_id: null, message: { id: `${session}-${contextTokens}`, usage: { input_tokens: contextTokens, output_tokens: 10 }, content: [{ type: "text", text: finalText }] } },
    { type: "result", subtype: "success", session_id: session, result: finalText, total_cost_usd: 0.1 },
  ];
}

function fakeRun(turns: object[][]) {
  const dir = tempDir("octo-context-");
  const cli = join(dir, "fake-cli.cjs");
  writeFileSync(cli, FAKE_CLI);
  chmodSync(cli, 0o755);
  writeFileSync(join(dir, "turns.json"), JSON.stringify(turns));
  const callsPath = join(dir, "calls.jsonl");
  const runner = new AgentRunner(new EventLog(join(dir, "events.jsonl")), dir, { PATH: process.env.PATH ?? "", FAKE_TURNS: join(dir, "turns.json"), FAKE_CALLS: callsPath }, {});
  const calls = (): { args: string[]; stdin: string }[] => (existsSync(callsPath) ? readFileSync(callsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { dir, cli, runner, calls, events: () => readEvents(join(dir, "events.jsonl")) };
}

function launch(cwd: string, overrides: Partial<AgentLaunch>): AgentLaunch {
  return {
    agentId: "big-a1", parentId: "orchestrator", role: "worker", title: "Big task", profile: { backend: "claude-code", model: "m" },
    prompt: "# Task big: the brief", cwd, readOnly: false, allowSubagents: true, writableDirs: [], taskId: "big",
    continuation: { max: 2, handoffPath: join(cwd, "HANDOFF.md") }, ...overrides,
  };
}

describe("fresh sessions at a boundary", () => {
  const unfinished = "Wrote half of it. I still need to finish the parser.";

  it("starts the continuation as a fresh session with the brief and a handoff once the context passes the threshold", async () => {
    const fake = fakeRun([turn("s1", 200_000, unfinished), turn("s2", 20_000, "Done.")]);
    writeFileSync(join(fake.dir, "HANDOFF.md"), "## Summary\nParser half done.\n");
    await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir, { context: { compactAtTokens: 150_000, fresh: true } }), new AbortController().signal);
    const [first, second] = fake.calls();
    expect(first?.args).not.toContain("--resume");
    expect(second?.args).not.toContain("--resume");
    expect(second?.stdin).toMatch(/^# Task big: the brief\n\n## Context reset\n/);
    expect(second?.stdin).toContain("200,000 tokens of context");
    expect(second?.stdin).toContain("Parser half done.");
    expect(second?.stdin).toContain("your summary says the work is not finished");
    const events = fake.events();
    expect(events.filter((event) => event.type === "context_reset")).toEqual([expect.objectContaining({ agentId: "big-a1", contextTokens: 200_000, compactAtTokens: 150_000, sessionId: "s1" })]);
    expect(events.filter((event) => event.type === "usage").map((event) => (event.type === "usage" ? event.contextTokens : undefined))).toContain(200_000);
  });

  it("resumes as before below the threshold, or with the native strategy", async () => {
    for (const context of [{ compactAtTokens: 300_000, fresh: true }, { compactAtTokens: 150_000, fresh: false }]) {
      const fake = fakeRun([turn("s1", 200_000, unfinished), turn("s1", 210_000, "Done.")]);
      await fake.runner.run(new ClaudeCodeAdapter({ command: fake.cli }), launch(fake.dir, { context }), new AbortController().signal);
      expect(fake.calls()[1]?.args).toEqual(expect.arrayContaining(["--resume", "s1"]));
      expect(fake.events().some((event) => event.type === "context_reset")).toBe(false);
    }
  });
});
