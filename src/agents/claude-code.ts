/**
 * Claude Code adapter: `claude -p --output-format stream-json --verbose --include-partial-messages`.
 *
 * Complete records (assistant, user, system, result) drive the transcript. A long response sends
 * nothing until it is complete, so the partial `stream_event` deltas (and the `thinking_tokens`
 * estimates Claude Code sends while thinking) only report progress, and stay out of the raw log.
 *
 * Nesting comes from two signals in the stream: every message produced inside a subagent
 * carries `parent_tool_use_id` (the Agent/Task tool_use that spawned it), and recent versions
 * also emit `system` records `task_started` / `task_progress` / `task_notification`. Nested
 * subagents (a subagent spawning its own) are linked by remembering which agent issued each
 * Agent tool_use.
 */
import type { AgentAdapter, AgentEventSink, AgentRunRequest, AgentStreamEvent, CommandSpec, StreamParser } from "./adapter.js";
import { clip, clipBlock, estimateTokens } from "./adapter.js";
import { commandVersion } from "./process.js";
import { runWithCoordination } from "./coordination-config.js";
import { resultText, summarizeToolInput, toolFiles } from "./tool-summary.js";
import type { BackendSettings } from "../config/config.js";
import type { AgentProgressPhase } from "../events/types.js";
import type { EnvMap } from "../config/env.js";

const SPAWN_TOOLS = new Set(["Agent", "Task"]);
const EDIT_TOOLS = ["Write", "Edit", "MultiEdit", "NotebookEdit"];
/** Claude Code has named its subagent tool both `Task` and `Agent`. */
const SUBAGENT_TOOLS = ["Agent", "Task"];
/** The same ratio as `estimateTokens`. */
const CHARS_PER_TOKEN = 4;
const AGENT_TASK_TYPE = "local_agent";
/** `task_notification` states for a subagent the harness stopped, e.g. when `-p` exits with it still running. */
const STOPPED_TASK_STATES = new Set(["stopped", "killed", "cancelled"]);
/** The spawn tool's result for a background subagent: it has started, not finished. */
const ASYNC_LAUNCH = /^\s*Async agent launched/;

interface ContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
}

interface MessageUsage {
  input_tokens?: number;
  output_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation?: { ephemeral_5m_input_tokens?: number; ephemeral_1h_input_tokens?: number };
}

interface ModelUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
}

interface ClaudeRecord {
  type?: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  claude_code_version?: string;
  parent_tool_use_id?: string | null;
  message?: { id?: string; content?: ContentBlock[] | string; usage?: MessageUsage; model?: string };
  tool_use_id?: string;
  description?: string;
  subagent_type?: string;
  prompt?: string;
  spawn_depth?: number;
  /** The subagent's agent id: hooks inside it report it as `agent_id`. */
  task_id?: string;
  /** "local_agent" for subagents; "local_bash" and others for background commands. */
  task_type?: string;
  last_tool_name?: string;
  status?: string;
  summary?: string;
  usage?: { total_tokens?: number } & MessageUsage;
  result?: string;
  is_error?: boolean;
  total_cost_usd?: number;
  modelUsage?: Record<string, ModelUsage>;
  errors?: string[];
  /** `background_tasks_changed`: every background command and subagent still running. */
  tasks?: { task_id?: string }[];
  /** `thinking_tokens`: the estimated size of the thinking block so far. */
  estimated_tokens?: number;
  /** `stream_event`: one Messages API streaming event of a response still being written. */
  event?: {
    type?: string;
    content_block?: { type?: string; name?: string };
    delta?: { type?: string; text?: string; partial_json?: string; thinking?: string };
  };
}

/** What a streaming response is writing now, per agent (root: ""). */
interface StreamedResponse {
  chars: number;
  phase: AgentProgressPhase;
  tool?: string;
}

export class ClaudeStreamParser implements StreamParser {
  private sessionId?: string;
  private finalText = "";
  /** Text of the latest top-level assistant message, the answer if the result record never arrives. */
  private lastText = "";
  private lastMessageId?: string;
  private ok = false;
  private error?: string;
  private sawResult = false;
  private readonly spawnedBy = new Map<string, string | undefined>();
  private readonly started = new Set<string>();
  private readonly finished = new Set<string>();
  private readonly depth = new Map<string, number>();
  private readonly countedMessages = new Set<string>();
  private readonly subagentTokens = new Map<string, number>();
  /** Set once the stream carries subagent task_* records; then spawn tool_results no longer mean "finished". */
  private hasTaskEvents = false;
  /** Background shell commands and other non-agent tasks share the task_* records; they are not subagents. */
  private readonly nonAgentTasks = new Set<string>();
  private reportedInput = 0;
  private reportedOutput = 0;
  private reportedCached = 0;
  private reportedCost = 0;
  /** Background commands and subagents running, by task id. */
  private readonly openTasks = new Set<string>();
  /** A result record arrived and no newer turn has started since. */
  private turnEnded = false;
  private readonly streaming = new Map<string, StreamedResponse>();
  /** Partial messages are on: the deltas count the tokens and the thinking estimates are redundant. */
  private sawStreamEvents = false;

  feed(value: unknown): AgentStreamEvent[] {
    const record = value as ClaudeRecord;
    if (record.type === "assistant" || record.type === "user" || (record.type === "system" && record.subtype === "init")) this.turnEnded = false;
    switch (record.type) {
      case "system":
        return this.onSystem(record);
      case "assistant":
        return this.onAssistant(record);
      case "user":
        return this.onUser(record);
      case "result":
        return this.onResult(record);
      case "stream_event":
        return this.onStreamEvent(record);
      default:
        return [];
    }
  }

  transient(value: unknown): boolean {
    return (value as ClaudeRecord | null)?.type === "stream_event";
  }

  finish(): { finalText: string; ok: boolean; error?: string; sessionId?: string; resultMissing?: boolean } {
    if (!this.sawResult) return { finalText: this.lastText, ok: false, error: this.error ?? "No result record", sessionId: this.sessionId, resultMissing: true };
    return { finalText: this.finalText, ok: this.ok, error: this.error, sessionId: this.sessionId };
  }

  /**
   * `-p` stops background work when its turn ends and should then exit. It sometimes stays alive
   * instead; it may also start one more turn when a stopped task reports in, which unsettles it.
   */
  settled(): boolean {
    return this.turnEnded && this.openTasks.size === 0 && [...this.started].every((ref) => this.finished.has(ref));
  }

  private trackTasks(record: ClaudeRecord): void {
    if (record.subtype === "background_tasks_changed" && Array.isArray(record.tasks)) {
      this.openTasks.clear();
      for (const task of record.tasks) if (task.task_id) this.openTasks.add(task.task_id);
    } else if (record.subtype === "task_started" && record.task_id) {
      this.openTasks.add(record.task_id);
    } else if (record.subtype === "task_notification" && record.task_id) {
      // Can follow the last background_tasks_changed that still lists the task.
      this.openTasks.delete(record.task_id);
    }
  }

  private ref(record: ClaudeRecord): string | undefined {
    return record.parent_tool_use_id ?? undefined;
  }

  private startSubagent(ref: string, title: string, agentType?: string, prompt?: string, spawnDepth?: number): AgentStreamEvent[] {
    if (this.started.has(ref)) return [];
    const parentRef = this.spawnedBy.has(ref) ? this.spawnedBy.get(ref) : this.guessParent(spawnDepth);
    this.started.add(ref);
    this.depth.set(ref, spawnDepth ?? (parentRef ? (this.depth.get(parentRef) ?? 1) + 1 : 1));
    return [{ kind: "subagent_started", ref, parentRef, title: clip(title, 80), agentType, prompt }];
  }

  /**
   * `task_started` for a nested subagent can arrive before the Agent tool_use that spawned it.
   * The spawner is then the most recently started, still-running subagent one level up.
   */
  private guessParent(spawnDepth: number | undefined): string | undefined {
    if (!spawnDepth || spawnDepth <= 1) return undefined;
    const candidates = [...this.started].filter((ref) => !this.finished.has(ref) && this.depth.get(ref) === spawnDepth - 1);
    return candidates.at(-1);
  }

  private finishSubagent(ref: string, ok: boolean, summary?: string, totalTokens?: number, stopped?: boolean): AgentStreamEvent[] {
    if (!this.started.has(ref) || this.finished.has(ref)) return [];
    this.finished.add(ref);
    return [{ kind: "subagent_finished", ref, ok, stopped: stopped || undefined, summary: summary ? clipBlock(summary, 2000) : undefined, totalTokens }];
  }

  private onSystem(record: ClaudeRecord): AgentStreamEvent[] {
    if (record.subtype === "thinking_tokens") {
      if (this.sawStreamEvents) return [];
      return [{ kind: "progress", phase: "thinking", outputTokens: record.estimated_tokens, agentRef: this.ref(record) }];
    }
    if (record.subtype === "init" && record.session_id) {
      this.sessionId = record.session_id;
      return [{ kind: "session", sessionId: record.session_id, model: record.model, version: record.claude_code_version }];
    }
    this.trackTasks(record);
    const ref = record.tool_use_id;
    if (!ref) return [];
    if (!record.subtype?.startsWith("task_")) return [];
    if (record.task_type !== undefined && record.task_type !== AGENT_TASK_TYPE) this.nonAgentTasks.add(ref);
    if (this.nonAgentTasks.has(ref)) return [];
    this.hasTaskEvents = true;
    if (record.subtype === "task_started") {
      const events = this.startSubagent(ref, record.description ?? "subagent", record.subagent_type, record.prompt, record.spawn_depth);
      if (record.task_id) events.push({ kind: "subagent_identified", ref, nativeId: record.task_id });
      return events;
    }
    if (record.subtype === "task_progress") {
      const totalTokens = record.usage?.total_tokens;
      if (totalTokens !== undefined) this.subagentTokens.set(ref, totalTokens);
      return [{ kind: "subagent_progress", ref, activity: record.last_tool_name ?? record.description, totalTokens }];
    }
    if (record.subtype === "task_notification") {
      const stopped = record.status !== undefined && STOPPED_TASK_STATES.has(record.status);
      return this.finishSubagent(ref, record.status === "completed", record.summary, record.usage?.total_tokens, stopped);
    }
    return [];
  }

  private onStreamEvent(record: ClaudeRecord): AgentStreamEvent[] {
    this.sawStreamEvents = true;
    const agentRef = this.ref(record);
    const key = agentRef ?? "";
    const event = record.event;
    let response = this.streaming.get(key);
    switch (event?.type) {
      case "message_start":
        this.streaming.set(key, { chars: 0, phase: "thinking" });
        return [];
      case "content_block_start": {
        const block = event.content_block;
        response ??= { chars: 0, phase: "thinking" };
        response.phase = block?.type === "tool_use" ? "tool" : block?.type === "text" ? "writing" : "thinking";
        response.tool = block?.type === "tool_use" ? block.name : undefined;
        this.streaming.set(key, response);
        return [this.progress(response, agentRef)];
      }
      case "content_block_delta": {
        if (!response) return [];
        const delta = event.delta;
        response.chars += (delta?.text ?? delta?.partial_json ?? delta?.thinking ?? "").length;
        return [this.progress(response, agentRef)];
      }
      case "message_stop":
        this.streaming.delete(key);
        return [];
      default:
        return [];
    }
  }

  private progress(response: StreamedResponse, agentRef: string | undefined): AgentStreamEvent {
    return { kind: "progress", phase: response.phase, ...(response.tool ? { tool: response.tool } : {}), outputTokens: estimateTokens(response.chars), agentRef };
  }

  private onAssistant(record: ClaudeRecord): AgentStreamEvent[] {
    const agentRef = this.ref(record);
    const content = record.message?.content;
    const events: AgentStreamEvent[] = [];
    if (!agentRef) events.push(...this.liveUsage(record));
    if (!Array.isArray(content)) return events;
    if (!agentRef) {
      // Claude Code splits one message into a record per content block; they share the message id.
      const id = record.message?.id;
      if (id === undefined || id !== this.lastMessageId) this.lastText = "";
      this.lastMessageId = id;
    }
    for (const block of content) {
      if (!agentRef && block.type === "tool_use") this.lastText = "";
      if (!agentRef && block.type === "text" && block.text) this.lastText += this.lastText ? `\n\n${block.text}` : block.text;
      if (block.type === "text" && block.text?.trim()) {
        events.push({ kind: "message", role: "assistant", text: clipBlock(block.text), agentRef });
      } else if (block.type === "thinking") {
        events.push({ kind: "activity", text: "thinking", agentRef });
      } else if (block.type === "tool_use" && block.id && block.name) {
        const input = block.input ?? {};
        events.push({
          kind: "tool_call",
          callId: block.id,
          name: block.name,
          input: summarizeToolInput(block.name, input),
          files: toolFiles(input),
          agentRef,
        });
        if (SPAWN_TOOLS.has(block.name)) {
          this.spawnedBy.set(block.id, agentRef);
          const description = typeof input.description === "string" ? input.description : block.name;
          const agentType = typeof input.subagent_type === "string" ? input.subagent_type : undefined;
          const prompt = typeof input.prompt === "string" ? input.prompt : undefined;
          events.push(...this.startSubagent(block.id, description, agentType, prompt));
        }
      }
    }
    return events;
  }

  /**
   * Root-agent token usage as it streams, deduplicated per message id. The streamed records carry
   * the output count from the start of the message, so the output here is far below the real one
   * until the result record reports the session's totals and cost.
   */
  private liveUsage(record: ClaudeRecord): AgentStreamEvent[] {
    const id = record.message?.id;
    const usage = record.message?.usage;
    if (!id || !usage || this.countedMessages.has(id)) return [];
    this.countedMessages.add(id);
    const cached = usage.cache_read_input_tokens ?? 0;
    const written = usage.cache_creation_input_tokens ?? 0;
    const input = (usage.input_tokens ?? 0) + written + cached;
    const output = usage.output_tokens ?? 0;
    this.reportedInput += input;
    this.reportedOutput += output;
    this.reportedCached += cached;
    const written1h = usage.cache_creation?.ephemeral_1h_input_tokens ?? 0;
    return [
      {
        kind: "usage",
        inputTokens: input,
        outputTokens: output,
        cachedInputTokens: cached,
        cacheWriteInputTokens: written,
        ...(written1h > 0 ? { cacheWrite1hInputTokens: written1h } : {}),
        contextTokens: input,
        model: record.message?.model,
      },
    ];
  }

  private onUser(record: ClaudeRecord): AgentStreamEvent[] {
    const agentRef = this.ref(record);
    const content = record.message?.content;
    const events: AgentStreamEvent[] = [];
    if (typeof content === "string") {
      if (agentRef && content.trim()) events.push({ kind: "message", role: "user", text: clipBlock(content), agentRef });
      return events;
    }
    for (const block of content ?? []) {
      if (block.type === "tool_result" && block.tool_use_id) {
        const output = resultText(block.content);
        events.push({ kind: "tool_result", callId: block.tool_use_id, ok: !block.is_error, output: clipBlock(output, 2000), agentRef });
        if (this.started.has(block.tool_use_id) && !this.hasTaskEvents && !ASYNC_LAUNCH.test(output)) {
          events.push(...this.finishSubagent(block.tool_use_id, !block.is_error, output, this.subagentTokens.get(block.tool_use_id)));
        }
      } else if (block.type === "text" && agentRef && block.text?.trim()) {
        events.push({ kind: "message", role: "user", text: clipBlock(block.text), agentRef });
      }
    }
    return events;
  }

  private onResult(record: ClaudeRecord): AgentStreamEvent[] {
    this.sawResult = true;
    this.turnEnded = true;
    this.ok = record.subtype === "success" && !record.is_error;
    this.finalText = record.result ?? "";
    if (!this.ok) this.error = record.errors?.join("; ") || record.result || record.subtype || "Claude Code reported an error";
    if (record.session_id) this.sessionId = record.session_id;
    return [this.finalUsage(record)];
  }

  /**
   * Result records carry cumulative session totals (including subagents), and a session can
   * emit several (e.g. when a background subagent finishes after the main turn). Report only
   * the difference from what was already reported.
   */
  private finalUsage(record: ClaudeRecord): AgentStreamEvent {
    let input = 0;
    let output = 0;
    let cached = 0;
    let written = 0;
    const models = Object.entries(record.modelUsage ?? {});
    for (const [, usage] of models) {
      cached += usage.cacheReadInputTokens ?? 0;
      written += usage.cacheCreationInputTokens ?? 0;
      input += (usage.inputTokens ?? 0) + (usage.cacheCreationInputTokens ?? 0) + (usage.cacheReadInputTokens ?? 0);
      output += usage.outputTokens ?? 0;
    }
    if (models.length === 0 && record.usage) {
      cached = record.usage.cache_read_input_tokens ?? 0;
      written = record.usage.cache_creation_input_tokens ?? 0;
      input = (record.usage.input_tokens ?? 0) + written + cached;
      output = record.usage.output_tokens ?? 0;
    }
    const cost = record.total_cost_usd ?? this.reportedCost;
    // `modelUsage` and `total_cost_usd` cover the whole session, its subagents and the turns before a --resume.
    const sessionTotal = models.length > 0 ? { inputTokens: input, outputTokens: output, cachedInputTokens: cached, cacheWriteInputTokens: written, costUsd: record.total_cost_usd } : undefined;
    const event: AgentStreamEvent = {
      kind: "usage",
      inputTokens: Math.max(0, input - this.reportedInput),
      outputTokens: Math.max(0, output - this.reportedOutput),
      cachedInputTokens: Math.max(0, cached - this.reportedCached),
      costUsd: Math.max(0, cost - this.reportedCost),
      model: models[0]?.[0],
      ...(sessionTotal ? { sessionTotal } : {}),
    };
    this.reportedInput = Math.max(input, this.reportedInput);
    this.reportedOutput = Math.max(output, this.reportedOutput);
    this.reportedCached = Math.max(cached, this.reportedCached);
    this.reportedCost = Math.max(cost, this.reportedCost);
    return event;
  }
}

export function claudeCommand(request: AgentRunRequest, settings: BackendSettings): CommandSpec {
  const args = ["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--model", request.model, "--permission-mode", "bypassPermissions"];
  if (request.effort) args.push("--effort", request.effort);
  if (settings.settingSources) args.push("--setting-sources", settings.settingSources);
  const disallowed = [...(request.readOnly ? EDIT_TOOLS : []), ...(request.allowSubagents ? [] : SUBAGENT_TOOLS)];
  if (disallowed.length > 0) args.push("--disallowedTools", disallowed.join(","));
  for (const dir of request.writableDirs) args.push("--add-dir", dir);
  // `--resume <id>` finds the session from any working directory; `--fork-session` gives the copy a new id.
  if (request.forkSessionId) args.push("--resume", request.forkSessionId, "--fork-session");
  else if (request.resumeSessionId) args.push("--resume", request.resumeSessionId);
  if (request.steering) args.push("--settings", request.steering.claudeSettings);
  args.push(...(settings.extraArgs ?? []), ...request.extraArgs);
  const env: EnvMap = { ...backgroundTaskEnv(settings.backgroundTasks) };
  // Claude Code caps a foreground Bash call at 10 minutes, which pushes long test runs into the background and polling.
  if (request.toolTimeoutMs !== undefined && !request.env.BASH_MAX_TIMEOUT_MS) env.BASH_MAX_TIMEOUT_MS = String(request.toolTimeoutMs);
  if (settings.promptCacheTtl === "1h" && !request.env.ENABLE_PROMPT_CACHING_1H) env.ENABLE_PROMPT_CACHING_1H = "1";
  if (settings.promptCacheTtl === "5m" && !request.env.FORCE_PROMPT_CACHING_5M) env.FORCE_PROMPT_CACHING_5M = "1";
  if (request.compactAtTokens !== undefined && !request.env.CLAUDE_CODE_AUTO_COMPACT_WINDOW) env.CLAUDE_CODE_AUTO_COMPACT_WINDOW = String(request.compactAtTokens);
  // Characters, not tokens; Claude Code keeps the head and says how many lines it dropped.
  if (request.maxToolOutputTokens && !request.env.BASH_MAX_OUTPUT_LENGTH) env.BASH_MAX_OUTPUT_LENGTH = String(request.maxToolOutputTokens * CHARS_PER_TOKEN);
  return { command: settings.command ?? "claude", args, stdin: request.prompt, ...(Object.keys(env).length > 0 ? { env } : {}) };
}

/**
 * `claude -p` exits when its turn ends and an idle-wait ceiling (10 minutes by default) runs
 * out, stopping background subagents that are still running. "foreground" (the default) turns
 * off background tasks, so the Agent tool has no `run_in_background` and every subagent's result
 * arrives before the turn can end. "wait" keeps background tasks and lifts the ceiling, so `-p`
 * waits for them; a background shell left running then keeps the agent alive until the watchdog.
 */
export function backgroundTaskEnv(mode: BackendSettings["backgroundTasks"]): EnvMap | undefined {
  if (mode === "native") return undefined;
  if (mode === "wait") return { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" };
  return { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1" };
}

export class ClaudeCodeAdapter implements AgentAdapter {
  readonly name = "claude-code";
  readonly resumesSessions = true;
  readonly capsToolOutput = true;
  readonly forksSessions = true;
  readonly forkCacheHits = true;
  readonly compactsNatively = true;
  readonly probeArgs = ["--tools", ""];
  readonly shellProbe = { readOnly: true, label: "planner permissions" };

  constructor(private readonly settings: BackendSettings = {}) {}

  get command(): string {
    return this.settings.command ?? "claude";
  }

  run(request: AgentRunRequest, onEvent: AgentEventSink) {
    return runWithCoordination("claude-code", claudeCommand(request, this.settings), new ClaudeStreamParser(), request, onEvent, this.settings);
  }

  version(env: EnvMap) {
    return commandVersion(this.command, env);
  }
}
