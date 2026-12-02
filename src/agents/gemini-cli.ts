/** Gemini CLI headless JSONL adapter. See tests/fixtures/gemini-cli/README.md for wire provenance. */
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentEventSink, AgentRunRequest, AgentStreamEvent, CommandSpec, StreamParser } from "./adapter.js";
import { clip, clipBlock } from "./adapter.js";
import { commandVersion } from "./process.js";
import { runWithCoordination } from "./coordination-config.js";
import { COORDINATION_TOOLS } from "../coordination/index.js";
import { summarizeToolInput, toolFiles } from "./tool-summary.js";
import type { BackendSettings } from "../config/config.js";
import type { EnvMap } from "../config/env.js";

type ObjectRecord = Record<string, unknown>;
function object(value: unknown): ObjectRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectRecord : undefined;
}
function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
function errorText(value: unknown): string | undefined {
  return text(value) ?? text(object(value)?.message);
}

export class GeminiCliStreamParser implements StreamParser {
  private sessionId?: string;
  private model?: string;
  private answer = "";
  private preToolAnswer = "";
  private sawResult = false;
  private success = false;
  private error?: string;
  private usageMode?: "models" | "aggregate";
  private readonly usage = new Map<string, [number, number, number]>();
  private readonly subagents = new Set<string>();

  feed(value: unknown): AgentStreamEvent[] {
    const record = object(value);
    if (!record) return [];
    const events: AgentStreamEvent[] = [];
    if (record.type === "init" && text(record.session_id)) {
      this.sessionId = text(record.session_id);
      this.model = text(record.model);
      events.push({ kind: "session", sessionId: this.sessionId!, model: this.model });
    } else if (record.type === "message" && typeof record.content === "string" && (record.role === "assistant" || record.role === "user")) {
      if (record.role === "assistant") {
        this.answer = record.delta === true ? this.answer + record.content : record.content;
      }
      if (record.content.trim()) events.push({ kind: "message", role: record.role, text: clipBlock(record.content) });
    } else if (record.type === "tool_use" && text(record.tool_id) && text(record.tool_name)) {
      const callId = record.tool_id as string;
      const name = record.tool_name as string;
      const args = object(record.parameters) ?? {};
      // The final answer is the assistant turn after tools, not intermediate commentary.
      if (this.answer) this.preToolAnswer = this.answer;
      this.answer = "";
      events.push({ kind: "tool_call", callId, name, input: summarizeToolInput(name, args), files: toolFiles(args) });
      // This is an explicit native delegation tool, not a guess from arbitrary tool names.
      if (name === "invoke_agent" && text(args.agent_name) && !this.subagents.has(callId)) {
        this.subagents.add(callId);
        events.push({ kind: "subagent_started", ref: callId, title: clip(text(args.prompt) ?? args.agent_name as string), agentType: args.agent_name as string, prompt: text(args.prompt) });
      }
    } else if (record.type === "tool_result" && text(record.tool_id) && (record.status === "success" || record.status === "error")) {
      const callId = record.tool_id as string;
      const ok = record.status === "success" && !object(record.error);
      const output = errorText(record.error) ?? text(record.output) ?? "";
      events.push({ kind: "tool_result", callId, ok, output: clipBlock(output) });
      if (this.subagents.delete(callId)) events.push({ kind: "subagent_finished", ref: callId, ok, summary: clipBlock(output) });
    } else if (record.type === "error" && typeof record.message === "string") {
      if (record.severity === "error") this.error = record.message;
      events.push({ kind: "activity", text: clip(record.message) });
    } else if (record.type === "result" && (record.status === "success" || record.status === "error")) {
      this.sawResult = true;
      this.success = record.status === "success";
      if (!this.success) this.error = errorText(record.error) ?? this.error ?? "Gemini CLI reported an error";
      const stats = object(record.stats);
      if (stats) events.push(...this.parseUsage(stats));
    }
    return events;
  }

  private parseUsage(stats: ObjectRecord): AgentStreamEvent[] {
    const models = Object.entries(object(stats.models) ?? {}).filter((entry): entry is [string, ObjectRecord] => object(entry[1]) !== undefined);
    this.usageMode ??= models.length ? "models" : "aggregate";
    // Per-model totals and aggregate totals describe the same tokens: never add both.
    const rows: [string, ObjectRecord][] = this.usageMode === "models" ? models : [["", stats]];
    const events: AgentStreamEvent[] = [];
    for (const [model, row] of rows) {
      const previous = this.usage.get(model) ?? [0, 0, 0];
      const current: [number, number, number] = [count(row.input_tokens), count(row.output_tokens), count(row.cached)];
      const delta = current.map((value, i) => Math.max(0, value - previous[i]!));
      this.usage.set(model, current.map((value, i) => Math.max(value, previous[i]!)) as [number, number, number]);
      if (delta.some((value) => value > 0)) events.push({ kind: "usage", inputTokens: delta[0]!, outputTokens: delta[1]!, cachedInputTokens: delta[2]!, model: model || this.model });
    }
    return events;
  }

  finish(): { finalText: string; ok: boolean; error?: string; sessionId?: string } {
    const ok = this.sawResult && this.success && !this.error;
    return { finalText: this.answer || this.preToolAnswer, ok, error: ok ? undefined : this.error ?? "Gemini CLI ended without a successful result", sessionId: this.sessionId };
  }

  /** `gemini -o stream-json` ends with one result record. */
  settled(): boolean {
    return this.sawResult;
  }
}

/** A per-run policy avoids changing the user's Gemini settings. Plan mode alone can exit to YOLO. */
export function geminiCliPolicy(request: Pick<AgentRunRequest, "readOnly" | "allowSubagents" | "coordination">): string | undefined {
  if (request.readOnly) {
    // A positive allowlist blocks other MCP tools, shell, plan writes and delegated writes.
    // Official policy schema: mcpName + each toolName expands into its qualified MCP name.
    // https://geminicli.com/docs/reference/policy-engine/#special-syntax-for-mcp-tools
    const coordination = request.coordination ? `\n[[rule]]\nmcpName = ${JSON.stringify(request.coordination.serverName)}\ntoolName = ${JSON.stringify(COORDINATION_TOOLS)}\ndecision = "allow"\npriority = 999\n` : "";
    return '[[rule]]\ntoolName = "*"\ndecision = "deny"\npriority = 998\n\n[[rule]]\ntoolName = ["read_file", "list_directory", "glob", "grep_search", "search_file_content", "google_web_search", "web_fetch"]\ndecision = "allow"\npriority = 999\n' + coordination;
  }
  if (!request.allowSubagents) return '[[rule]]\ntoolName = "invoke_agent"\ndecision = "deny"\npriority = 999\n';
  return undefined;
}

export function geminiCliCommand(request: AgentRunRequest, settings: BackendSettings, policyPath = `${request.rawLogPath}.gemini-policy.toml`): CommandSpec {
  const args = ["--output-format", "stream-json", "--model", request.model, "--approval-mode", request.readOnly ? "plan" : "yolo"];
  for (const directory of request.writableDirs) args.push("--include-directories", directory);
  args.push(...(settings.extraArgs ?? []), ...request.extraArgs);
  if (geminiCliPolicy(request)) args.push("--policy", policyPath);
  args.push("--prompt", request.prompt);
  return { command: settings.command ?? "gemini", args };
}

export class GeminiCliAdapter implements AgentAdapter {
  readonly name = "gemini-cli";
  /** Plan mode (planners) has no shell, so the check runs with worker permissions. */
  readonly shellProbe = { readOnly: false, label: "worker permissions" };
  constructor(private readonly settings: BackendSettings = {}) {}
  get command(): string { return this.settings.command ?? "gemini"; }
  async run(request: AgentRunRequest, onEvent: AgentEventSink) {
    const policy = geminiCliPolicy(request);
    if (!policy) return runWithCoordination("gemini-cli", geminiCliCommand(request, this.settings), new GeminiCliStreamParser(), request, onEvent, this.settings);
    const directory = await mkdtemp(join(tmpdir(), "octoswarm-gemini-"));
    try {
      const policyPath = join(directory, "policy.toml");
      await writeFile(policyPath, policy, { mode: 0o600 });
      return await runWithCoordination("gemini-cli", geminiCliCommand(request, this.settings, policyPath), new GeminiCliStreamParser(), request, onEvent, this.settings);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
  version(env: EnvMap) { return commandVersion(this.command, env); }
}
