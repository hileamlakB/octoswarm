/**
 * Cursor CLI: `agent -p --output-format stream-json` (JSONL on stdout, prompt on stdin).
 *
 * Records: system/init, user, assistant (one per message segment between tool calls; segments
 * before a tool call carry `model_call_id`), thinking, tool_call started|completed and a terminal
 * result with token usage (`inputTokens` excludes `cacheReadTokens`/`cacheWriteTokens`) but no
 * cost, so the orchestrator prices tokens from config. Native subagents surface as a
 * `taskToolCall`: the start carries the prompt, the completion the subagent's conversation, and
 * neither carries usage; the parent's usage leaves the subagent's model calls out.
 * Runs with `--stream-partial-output`: text then streams as deltas (`timestamp_ms`, no
 * `model_call_id`) and a flush repeats it, so deltas only report progress and stay out of the raw
 * log, and the flush becomes the message. Field shapes come from captured runs of
 * CLI 2026.10.16 (tests/fixtures/cursor); https://cursor.com/docs/cli/reference/output-format
 * documents a subset.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { AgentAdapter, AgentEventSink, AgentRunRequest, AgentStreamEvent, CommandSpec, ShellProbe, StreamParser } from "./adapter.js";
import { clip, clipBlock, estimateTokens } from "./adapter.js";
import { commandVersion } from "./process.js";
import { runWithCoordination } from "./coordination-config.js";
import { resultText, summarizeToolInput, toolFiles } from "./tool-summary.js";
import type { BackendSettings } from "../config/config.js";
import type { EnvMap } from "../config/env.js";
import { cursorPricing, type Pricing } from "../config/pricing.js";

const execFileAsync = promisify(execFile);

type ObjectRecord = Record<string, unknown>;
function object(value: unknown): ObjectRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as ObjectRecord : undefined;
}
function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function toolArgs(payload: ObjectRecord): ObjectRecord {
  const args = object(payload.args);
  if (args) return args;
  if (typeof payload.arguments === "string") {
    try {
      return object(JSON.parse(payload.arguments)) ?? { arguments: payload.arguments };
    } catch {
      return { arguments: payload.arguments };
    }
  }
  return {};
}

/** The `<kind>ToolCall` (or `function`) entry of a tool_call record. */
function toolEntry(record: ObjectRecord): [string, ObjectRecord] | undefined {
  const entries = Object.entries(object(record.tool_call) ?? {});
  const entry = entries.find(([key, value]) => (key === "function" || key.endsWith("ToolCall")) && object(value))
    ?? entries.find(([, value]) => object(value));
  return entry ? [entry[0], object(entry[1])!] : undefined;
}

function toolName(key: string, payload: ObjectRecord, args: ObjectRecord): string {
  if (key === "function") return string(payload.name) ?? "function";
  if (key === "mcpToolCall") {
    const server = string(args.serverIdentifier) ?? string(args.providerIdentifier) ?? "mcp";
    return `${server}.${string(args.toolName) ?? string(args.name) ?? "tool"}`;
  }
  return key.replace(/ToolCall$/, "");
}

/** Text of MCP content parts, which nest text as `{ text: { text } }`. */
function contentText(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  return content.map((part) => {
    const record = object(part);
    return string(record?.text) ?? string(object(record?.text)?.text) ?? "";
  }).join("\n");
}

/** What a completed tool reported: shell output, MCP text, a message, or the raw detail. */
function detailText(detail: unknown): string {
  const record = object(detail);
  if (!record) return resultText(detail);
  if ("exitCode" in record || "stdout" in record) {
    const output = string(record.interleavedOutput) ?? [string(record.stdout), string(record.stderr)].filter(Boolean).join("\n");
    return number(record.exitCode) !== 0 ? `exit ${number(record.exitCode)}\n${output}` : output;
  }
  if (Array.isArray(record.files)) return record.files.filter((file) => typeof file === "string").join("\n");
  return contentText(record.content) ?? string(record.content) ?? string(record.message) ?? string(record.reason) ?? string(record.error) ?? resultText(detail);
}

function toolOutcome(result: ObjectRecord | undefined): { ok: boolean; output: string } {
  if (!result) return { ok: false, output: "" };
  if (result.success !== undefined) {
    const success = object(result.success);
    const failed = (success && "exitCode" in success && number(success.exitCode) !== 0) || success?.isError === true;
    return { ok: !failed, output: detailText(result.success) };
  }
  if (result.rejected !== undefined) {
    const rejected = object(result.rejected);
    const what = string(rejected?.command) ?? string(rejected?.path) ?? "";
    return { ok: false, output: `rejected by Cursor's permissions${string(rejected?.reason) ? `: ${string(rejected?.reason)}` : ""}${what ? ` (${what})` : ""}` };
  }
  return { ok: false, output: detailText(result.failure ?? result.error ?? result) };
}

/** A `--stream-partial-output` text delta, as opposed to a segment (`model_call_id`) or a flush (no `timestamp_ms`). */
function isDelta(record: ObjectRecord): boolean {
  return typeof record.timestamp_ms === "number" && record.model_call_id === undefined;
}

export class CursorStreamParser implements StreamParser {
  private sessionId?: string;
  private finalText = "";
  /** Assistant text since the last tool call: the agent's closing answer. */
  private segment = "";
  private ok = false;
  private sawResult = false;
  private error?: string;
  /** `--stream-partial-output` mode: deltas carry text, model_call_id and final flushes repeat it. */
  private partial = false;
  /** Text streamed as deltas since the last flush. */
  private streamed = "";
  private thinkingChars = 0;

  transient(value: unknown): boolean {
    const record = object(value);
    return record?.type === "assistant" && isDelta(record);
  }

  feed(value: unknown): AgentStreamEvent[] {
    const record = object(value);
    if (!record) return [];
    const events: AgentStreamEvent[] = [];
    const sessionId = string(record.session_id);
    if (sessionId && this.sessionId !== sessionId) {
      this.sessionId = sessionId;
      events.push({ kind: "session", sessionId, model: string(record.model) });
    }
    switch (record.type) {
      case "assistant":
      case "user":
        events.push(...this.onMessage(record));
        break;
      case "thinking":
        if (record.subtype === "completed") {
          this.thinkingChars = 0;
          events.push({ kind: "activity", text: "thinking" });
        } else {
          this.thinkingChars += string(record.text)?.length ?? 0;
          events.push({ kind: "progress", phase: "thinking", outputTokens: estimateTokens(this.thinkingChars) });
        }
        break;
      case "tool_call":
        events.push(...this.onTool(record));
        break;
      case "error":
        // Cursor reports fatal errors on stderr; tolerate structured errors too.
        this.error = string(record.message) ?? string(object(record.error)?.message) ?? "Cursor agent failed";
        break;
      case "result": {
        this.sawResult = true;
        this.ok = record.subtype === "success" && record.is_error !== true;
        // `result` joins every assistant segment of the turn; the closing one is the answer.
        if (this.segment.trim()) this.finalText = this.segment;
        else if (typeof record.result === "string") this.finalText = record.result;
        if (!this.ok) this.error = string(object(record.error)?.message) ?? string(record.error) ?? string(record.result) ?? "Cursor agent did not report success";
        // Usage covers this process's own model calls: not earlier processes of a resumed
        // session, and not its Task subagents, which Cursor reports no usage for.
        const usage = object(record.usage);
        if (usage) {
          const cached = number(usage.cacheReadTokens);
          const written = number(usage.cacheWriteTokens);
          events.push({
            kind: "usage",
            inputTokens: number(usage.inputTokens) + cached + written,
            outputTokens: number(usage.outputTokens),
            cachedInputTokens: cached,
            ...(written > 0 ? { cacheWriteInputTokens: written } : {}),
          });
        }
        break;
      }
    }
    return events;
  }

  finish(): { finalText: string; ok: boolean; error?: string; sessionId?: string } {
    const ok = this.sawResult && this.ok && this.error === undefined;
    return { finalText: this.finalText, ok, error: ok ? undefined : this.error ?? "Cursor agent did not report success", sessionId: this.sessionId };
  }

  /** `cursor-agent -p` ends with one result record. */
  settled(): boolean {
    return this.sawResult;
  }

  private onMessage(record: ObjectRecord): AgentStreamEvent[] {
    const content = object(record.message)?.content;
    const text = Array.isArray(content) ? content.map((part) => string(object(part)?.text) ?? "").join("") : "";
    if (record.type === "assistant") {
      if (isDelta(record)) {
        this.partial = true;
        if (!this.sawResult) {
          this.finalText += text;
          this.segment += text;
        }
        this.streamed += text;
        return [{ kind: "progress", phase: "writing", outputTokens: estimateTokens(this.streamed.length) }];
      }
      // A flush repeats the streamed text: one message for it, and none for a repeated flush.
      if (this.partial) return this.flush(text);
    }
    // The terminal result is authoritative; this keeps the text of a stream that ends early.
    if (record.type === "assistant" && !this.sawResult) {
      this.finalText += text;
      this.segment += text;
    }
    return text.trim() ? [{ kind: "message", role: record.type as "assistant" | "user", text: clipBlock(text) }] : [];
  }

  private flush(text = ""): AgentStreamEvent[] {
    const streamed = this.streamed;
    this.streamed = "";
    if (!streamed.trim()) return [];
    return [{ kind: "message", role: "assistant", text: clipBlock(text.trim() ? text : streamed) }];
  }

  private onTool(record: ObjectRecord): AgentStreamEvent[] {
    const callId = string(record.call_id);
    const entry = toolEntry(record);
    if (!callId || !entry) return [];
    const [key, payload] = entry;
    const args = toolArgs(payload);
    const name = toolName(key, payload, args);
    const events: AgentStreamEvent[] = [];
    if (record.subtype === "started") {
      events.push(...this.flush());
      this.segment = "";
      const input = key === "mcpToolCall" ? clip(JSON.stringify(object(args.args) ?? {})) : summarizeToolInput(name, args);
      events.push({ kind: "tool_call", callId, name, input, files: toolFiles(args) });
      if (key === "taskToolCall") {
        const agentType = Object.keys(object(args.subagentType) ?? {})[0];
        const prompt = string(args.prompt);
        const title = string(args.description) ?? (prompt ? clip(prompt, 80) : `subagent ${callId.slice(-6)}`);
        events.push({ kind: "subagent_started", ref: callId, title, agentType: agentType ? `cursor-${agentType}` : "cursor-subagent", prompt });
      }
    }
    if (record.subtype === "completed") {
      const result = object(payload.result);
      if (key === "taskToolCall") events.push(...this.onSubagentDone(callId, result));
      const { ok, output } = toolOutcome(result);
      const block = key === "shellToolCall" || key === "globToolCall";
      events.push({ kind: "tool_result", callId, ok, output: block ? clipBlock(output, 2000) : clip(output, 400) });
    }
    return events;
  }

  /** The subagent's conversation arrives in one piece when it finishes. */
  private onSubagentDone(ref: string, result: ObjectRecord | undefined): AgentStreamEvent[] {
    const events: AgentStreamEvent[] = [];
    const success = object(result?.success);
    let summary: string | undefined;
    const steps = Array.isArray(success?.conversationSteps) ? success.conversationSteps : [];
    steps.forEach((step, index) => {
      const record = object(step);
      const text = string(object(record?.assistantMessage)?.text);
      if (text?.trim()) {
        summary = text;
        events.push({ kind: "message", role: "assistant", text: clipBlock(text), agentRef: ref });
        return;
      }
      const tool = Object.entries(record ?? {}).find(([stepKey, value]) => stepKey.endsWith("ToolCall") && object(value))
        ?? Object.entries(object(record?.toolCall) ?? {}).find(([stepKey, value]) => stepKey.endsWith("ToolCall") && object(value));
      if (!tool) return;
      const payload = object(tool[1])!;
      const args = toolArgs(payload);
      const name = toolName(tool[0], payload, args);
      const callId = `${ref}:${index}`;
      const outcome = toolOutcome(object(payload.result));
      events.push(
        { kind: "tool_call", callId, name, input: summarizeToolInput(name, args), files: toolFiles(args), agentRef: ref },
        { kind: "tool_result", callId, ok: outcome.ok, output: clip(outcome.output, 400), agentRef: ref },
      );
    });
    const ok = success !== undefined;
    events.push({ kind: "subagent_finished", ref, ok, summary: summary ? clip(summary, 2000) : ok ? undefined : clip(toolOutcome(result).output, 400) });
    return events;
  }
}

/**
 * Workers run with `--force` (Cursor's "Run Everything": no sandbox, no prompts) unless
 * `backends.cursor.sandbox` is "enabled": then shell commands run in Cursor's sandbox (writes
 * limited to the worktree and the `--add-dir` roots) and anything outside it is rejected, since
 * print mode cannot ask. "bypass" also turns the sandbox off explicitly, overriding Cursor's own
 * config. Read-only roles use Ask mode, or private permissions when coordinating (see
 * coordination-config). `--trust` because each worktree is a new, untrusted workspace.
 */
export function cursorCommand(request: AgentRunRequest, settings: BackendSettings = {}): CommandSpec {
  const args = ["-p", "--output-format", "stream-json", "--stream-partial-output", "--trust", "--model", request.model];
  if (request.resumeSessionId) args.push("--resume", request.resumeSessionId);
  if (request.readOnly) {
    // Ask mode hides MCP tools, so coordinated planners get deny-write/shell permissions instead.
    if (!request.coordination) args.push("--mode", "ask");
  } else if (settings.sandbox === "enabled") {
    args.push("--sandbox", "enabled");
    for (const dir of request.writableDirs) args.push("--add-dir", dir);
  } else {
    args.push("--force");
    if (settings.sandbox === "bypass") args.push("--sandbox", "disabled");
  }
  // Cursor has no per-invocation switch to disable its Task subagents; the brief asks instead.
  args.push(...(settings.extraArgs ?? []), ...request.extraArgs);
  return { command: settings.command ?? "agent", args, stdin: request.prompt };
}

/** Model ids from `agent models` ("id - Display name" lines). */
export function parseCursorModels(output: string): string[] {
  const ids: string[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*([A-Za-z0-9][\w.\-]*(?:\[[^\]\s]*\])?)\s+-\s+\S/.exec(line);
    if (match && !ids.includes(match[1]!)) ids.push(match[1]!);
  }
  return ids;
}

export interface CursorAuthStatus {
  /** From `agent status`; undefined when the status command could not tell. */
  loggedIn?: boolean;
  apiKey: boolean;
}

/** Parses `agent status --format json`. Only the booleans are read, never the account details. */
export function parseCursorStatus(output: string): boolean | undefined {
  try {
    const status = object(JSON.parse(output));
    return typeof status?.isAuthenticated === "boolean" ? status.isAuthenticated : undefined;
  } catch {
    return undefined;
  }
}

export function describeCursorAuth(status: CursorAuthStatus): string {
  const login = status.loggedIn === undefined ? "login unknown" : status.loggedIn ? "logged in" : "not logged in";
  return `${login}; CURSOR_API_KEY ${status.apiKey ? "SET" : "UNSET"}`;
}

export class CursorAdapter implements AgentAdapter {
  readonly name = "cursor";
  readonly resumesSessions = true;
  readonly resumesInPlaceOnly = true;

  constructor(private readonly settings: BackendSettings = {}) {}

  get command(): string {
    return this.settings.command ?? "agent";
  }

  /** Ask mode (planners) has no shell, so the check runs with worker permissions. */
  get shellProbe(): ShellProbe {
    const label = this.settings.sandbox === "enabled" ? "Cursor sandbox, as workers run"
      : this.settings.sandbox === "bypass" ? "sandbox disabled (--force), as workers run"
      : "worker permissions (--force)";
    return { readOnly: false, label };
  }

  run(request: AgentRunRequest, onEvent: AgentEventSink) {
    return runWithCoordination("cursor", cursorCommand(request, this.settings), new CursorStreamParser(), request, onEvent, this.settings);
  }

  version(env: EnvMap) {
    return commandVersion(this.command, env);
  }

  pricing(table: Record<string, Pricing>, model: string | undefined): Pricing | undefined {
    return cursorPricing(table, model, this.settings.tokenRatePerMTok);
  }

  async listModels(env: EnvMap): Promise<string[] | undefined> {
    try {
      const { stdout } = await execFileAsync(this.command, ["models"], { env, timeout: 30_000, maxBuffer: 1024 * 1024 });
      const models = parseCursorModels(stdout);
      return models.length > 0 ? models : undefined;
    } catch {
      return undefined;
    }
  }

  async authStatus(env: EnvMap): Promise<string> {
    let loggedIn: boolean | undefined;
    try {
      const { stdout } = await execFileAsync(this.command, ["status", "--format", "json"], { env, timeout: 30_000, maxBuffer: 1024 * 1024 });
      loggedIn = parseCursorStatus(stdout);
    } catch (error) {
      // `status` exits non-zero when logged out but may still print the JSON.
      loggedIn = parseCursorStatus(String((error as { stdout?: unknown }).stdout ?? ""));
    }
    return describeCursorAuth({ loggedIn, apiKey: Boolean(env.CURSOR_API_KEY) });
  }
}
