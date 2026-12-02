/** OpenCode `run --format json`; schema/provenance: tests/fixtures/opencode/README.md. */
import type { AgentAdapter, AgentEventSink, AgentRunRequest, AgentStreamEvent, CommandSpec, StreamParser } from "./adapter.js";
import { clip, clipBlock } from "./adapter.js";
import { commandVersion } from "./process.js";
import { runWithCoordination } from "./coordination-config.js";
import { COORDINATION_TOOLS } from "../coordination/index.js";
import { summarizeToolInput, toolFiles } from "./tool-summary.js";
import type { BackendSettings } from "../config/config.js";
import type { EnvMap } from "../config/env.js";

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}
function string(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}
function errorText(value: unknown): string {
  const error = object(value);
  return string(value) ?? string(error?.message) ?? string(object(error?.data)?.message) ?? string(error?.name) ?? "OpenCode reported an error";
}

export class OpenCodeStreamParser implements StreamParser {
  private sessionId?: string;
  private error?: string;
  private terminal = false;
  private finishReason?: string;
  private latestMessage?: string;
  private terminalMessage?: string;
  private readonly text = new Map<string, { message: string; text: string }>();
  private readonly calls = new Set<string>();
  private readonly results = new Set<string>();
  private readonly startedSteps = new Set<string>();
  private readonly steps = new Set<string>();
  private readonly subagents = new Set<string>();
  private readonly finishedSubagents = new Set<string>();

  feed(value: unknown): AgentStreamEvent[] {
    const record = object(value);
    if (!record || typeof record.type !== "string") return [];
    if (!["step_start", "step_finish", "text", "reasoning", "tool_use", "error"].includes(record.type)) return [];
    const part = object(record.part);
    const sessionId = string(record.sessionID) || string(part?.sessionID);
    const events: AgentStreamEvent[] = [];
    if (sessionId && !this.sessionId) {
      this.sessionId = sessionId;
      events.push({ kind: "session", sessionId });
    }
    // The CLI filters out child session records. Do not attribute an unrelated record to root.
    if (sessionId && this.sessionId && sessionId !== this.sessionId) return [];
    if (record.type === "error") {
      this.error = errorText(record.error);
      this.terminal = false;
      return events;
    }
    if (!part) return events;
    const id = string(part.id);
    const message = string(part.messageID);
    if (record.type === "step_start" && id) {
      if (this.startedSteps.has(id)) return events;
      this.startedSteps.add(id);
      this.terminal = false;
      this.finishReason = undefined;
      this.terminalMessage = undefined;
      return events;
    }
    if ((record.type === "text" || record.type === "reasoning") && id && message && typeof part.text === "string") {
      if (record.type === "reasoning") {
        if (part.text.trim()) events.push({ kind: "activity", text: clipBlock(part.text) });
        return events;
      }
      const previous = this.text.get(id);
      if (previous?.text === part.text) return events;
      this.text.set(id, { message, text: part.text });
      this.latestMessage = message;
      if (part.text.trim()) events.push({ kind: "message", role: "assistant", text: clipBlock(part.text) });
      return events;
    }
    if (record.type === "tool_use") {
      const state = object(part.state);
      // v1 uses callID; the current upstream renderer uses id for the call and partID for the part.
      const callId = string(part.callID) ?? (string(part.partID) ? id : undefined);
      const name = string(part.tool);
      if (!callId || !name || !state || !["pending", "running", "completed", "error"].includes(String(state.status))) return events;
      const input = object(state.input) ?? {};
      if (!this.calls.has(callId)) {
        this.terminal = false;
        this.calls.add(callId);
        events.push({ kind: "tool_call", callId, name, input: summarizeToolInput(name, input), files: toolFiles(input) });
      }
      const metadata = object(state.metadata);
      const task = object(metadata?.metadata) ?? metadata;
      const childId = name === "task" ? string(task?.sessionId) : undefined;
      if (childId && !this.subagents.has(childId)) {
        this.subagents.add(childId);
        const parent = string(task?.parentSessionId);
        events.push({
          kind: "subagent_started", ref: childId,
          parentRef: parent && parent !== this.sessionId ? parent : undefined,
          title: clip(string(input.description) ?? string(state.title) ?? "OpenCode task"),
          agentType: string(input.subagent_type), prompt: string(input.prompt),
        });
      }
      const done = state.status === "completed" || state.status === "error";
      if (done && !this.results.has(callId)) {
        this.results.add(callId);
        const ok = state.status === "completed";
        const output = ok ? string(state.output) ?? "" : errorText(state.error);
        events.push({ kind: "tool_result", callId, ok, output: clipBlock(output, 2000) });
        if (childId && !this.finishedSubagents.has(childId)) {
          if (task?.background === true && ok) {
            events.push({ kind: "subagent_progress", ref: childId, activity: "Running in background" });
          } else {
            this.finishedSubagents.add(childId);
            events.push({ kind: "subagent_finished", ref: childId, ok, summary: clipBlock(output, 2000) });
          }
        }
      }
      return events;
    }
    if (record.type === "step_finish" && id && typeof part.reason === "string" && !this.steps.has(id)) {
      this.steps.add(id);
      this.finishReason = part.reason;
      // A tool-calls finish is only an intermediate model step. The CLI emits no overall
      // success record: require a normal terminal stop here AND exit 0 in runCliAgent.
      this.terminal = part.reason === "stop";
      this.terminalMessage = this.terminal ? message : undefined;
      const tokens = object(part.tokens);
      const cache = object(tokens?.cache);
      const cost = typeof part.cost === "number" && Number.isFinite(part.cost) && part.cost >= 0 ? part.cost : undefined;
      if (tokens || cost !== undefined) {
        events.push({
          kind: "usage",
          // OpenCode separates cache reads/writes from input and reasoning from output.
          inputTokens: count(tokens?.input) + count(cache?.read) + count(cache?.write),
          outputTokens: count(tokens?.output) + count(tokens?.reasoning),
          cachedInputTokens: count(cache?.read),
          ...(cost === undefined ? {} : { costUsd: cost }),
        });
      }
    }
    return events;
  }

  finish() {
    const message = this.terminalMessage ?? this.latestMessage;
    const finalText = [...this.text.values()].filter((part) => part.message === message).map((part) => part.text).join("");
    const ok = this.terminal && !this.error;
    return {
      finalText, ok, sessionId: this.sessionId,
      error: ok ? undefined : this.error ?? (this.finishReason && this.finishReason !== "tool-calls"
        ? `OpenCode stopped with finish reason: ${this.finishReason}` : "OpenCode stream ended without a terminal stop"),
    };
  }
}

function agentName(request: AgentRunRequest): string { return request.readOnly ? "octoswarm-planner" : "octoswarm-worker"; }

/** Per-run tool policy. These are harness permissions, not an OS filesystem sandbox. */
export function opencodeEnvironment(request: AgentRunRequest): EnvMap {
  const raw = request.env.OPENCODE_CONFIG_CONTENT;
  let parsed: unknown = {};
  try {
    if (raw) parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error("OPENCODE_CONFIG_CONTENT must contain valid JSON", { cause: error });
  }
  const config = object(parsed);
  if (!config) throw new Error("OPENCODE_CONFIG_CONTENT must be a JSON object");
  const agents = object(config.agent) ?? {};
  const name = agentName(request);
  const existing = object(agents[name]) ?? {};
  const permission = request.readOnly
    ? { "*": "deny", read: "allow", glob: "allow", grep: "allow", webfetch: "allow", websearch: "allow", lsp: "allow", task: "deny", bash: "deny", edit: "deny" }
    : { ...(object(existing.permission) ?? (typeof existing.permission === "string" ? { "*": existing.permission } : {})), ...(request.allowSubagents ? {} : { task: "deny" }) };
  // v1.19.3 mcp/catalog.ts preserves hyphens in sanitize() and joins server + "_" + tool.
  // https://github.com/anomalyco/opencode/blob/e3c4eb242585dcd77be1a867391b7c25fd47ce52/packages/opencode/src/mcp/catalog.ts
  if (request.coordination) Object.assign(permission, Object.fromEntries(COORDINATION_TOOLS.map((tool) => [`${request.coordination!.serverName}_${tool}`, "allow"])));
  return {
    ...request.env,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      agent: { ...agents, [name]: { ...existing, mode: "primary", permission } },
    }),
  };
}

export function opencodeCommand(request: AgentRunRequest, settings: BackendSettings = {}): CommandSpec {
  const args = ["run", "--format", "json", "--model", request.model];
  if (!request.readOnly) args.push("--auto");
  if (request.effort) args.push("--variant", request.effort);
  args.push(...(settings.extraArgs ?? []), ...request.extraArgs, "--agent", agentName(request));
  return { command: settings.command ?? "opencode", args, stdin: request.prompt };
}

export class OpenCodeAdapter implements AgentAdapter {
  readonly name = "opencode";
  /** The planner agent denies bash, so the check runs with worker permissions. */
  readonly shellProbe = { readOnly: false, label: "worker permissions" };
  constructor(private readonly settings: BackendSettings = {}) {}
  get command(): string { return this.settings.command ?? "opencode"; }
  run(request: AgentRunRequest, onEvent: AgentEventSink) {
    return runWithCoordination("opencode", opencodeCommand(request, this.settings), new OpenCodeStreamParser(), {
      ...request, env: opencodeEnvironment(request),
    }, onEvent, this.settings);
  }
  version(env: EnvMap) { return commandVersion(this.command, env); }
}
