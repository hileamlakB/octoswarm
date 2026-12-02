/**
 * Codex adapter: `codex exec --json` (JSONL on stdout, prompt on stdin).
 *
 * Event types: thread.started, turn.started, item.started|updated|completed, turn.completed
 * (usage), turn.failed, error. Codex multi-agent calls surface as `collab_tool_call` items with
 * `sender_thread_id`, `receiver_thread_ids` and `agents_states`; sub-agent threads are created
 * from those. Codex does not report cost, so the orchestrator prices tokens from config.
 */
import type { AgentAdapter, AgentEventSink, AgentRunRequest, AgentStreamEvent, CommandSpec, ShellProbe, StreamParser } from "./adapter.js";
import { clip, clipBlock } from "./adapter.js";

const GENERATING: AgentStreamEvent = { kind: "progress", phase: "thinking" };
import { commandVersion } from "./process.js";
import { runWithCoordination } from "./coordination-config.js";
import type { BackendSettings } from "../config/config.js";
import type { EnvMap } from "../config/env.js";

interface CodexItem {
  id?: string;
  type?: string;
  text?: string;
  command?: string;
  aggregated_output?: string;
  exit_code?: number | null;
  status?: string;
  changes?: { path?: string; kind?: string }[];
  server?: string;
  tool?: string;
  arguments?: unknown;
  error?: { message?: string };
  query?: string;
  items?: { text?: string; completed?: boolean }[];
  sender_thread_id?: string;
  receiver_thread_ids?: string[];
  prompt?: string | null;
  agents_states?: Record<string, { status?: string; message?: string | null }>;
  message?: string;
}

interface CodexRecord {
  type?: string;
  thread_id?: string;
  item?: CodexItem;
  usage?: { input_tokens?: number; cached_input_tokens?: number; cache_write_input_tokens?: number; output_tokens?: number; reasoning_output_tokens?: number };
  error?: { message?: string };
  message?: string;
}

const FINISHED_STATES = new Set(["completed", "errored", "error", "failed", "shutdown", "closed", "not_found"]);
/** Closed by the harness or the parent rather than failing on its own. */
const STOPPED_STATES = new Set(["shutdown", "closed"]);

export class CodexStreamParser implements StreamParser {
  private sessionId?: string;
  private finalText = "";
  private error?: string;
  private turnCompleted = false;
  /** `codex exec` runs one turn; after turn.completed or turn.failed nothing else follows. */
  private turnEnded = false;
  private readonly subagents = new Set<string>();
  private readonly finishedSubagents = new Set<string>();

  feed(value: unknown): AgentStreamEvent[] {
    const record = value as CodexRecord;
    switch (record.type) {
      case "thread.started":
        if (!record.thread_id) return [];
        this.sessionId = record.thread_id;
        return [{ kind: "session", sessionId: record.thread_id }];
      // No deltas in `--json`: between items the model is generating, which is all progress can say.
      case "turn.started":
        return [GENERATING];
      case "item.started":
      case "item.updated":
        return record.item ? this.onItem(record.type, record.item) : [];
      case "item.completed":
        return record.item ? [...this.onItem(record.type, record.item), GENERATING] : [];
      case "turn.completed": {
        this.turnCompleted = true;
        this.turnEnded = true;
        // `input_tokens` includes cache reads and writes; `output_tokens` includes reasoning.
        const usage = {
          inputTokens: record.usage?.input_tokens ?? 0,
          outputTokens: record.usage?.output_tokens ?? 0,
          cachedInputTokens: record.usage?.cached_input_tokens ?? 0,
          cacheWriteInputTokens: record.usage?.cache_write_input_tokens ?? 0,
        };
        // Totals for the whole thread: `exec resume` reports earlier turns again.
        return [{ kind: "usage", ...usage, sessionTotal: usage }];
      }
      case "turn.failed":
        this.error = record.error?.message ?? "Codex turn failed";
        this.turnEnded = true;
        return [];
      case "error":
        this.error = record.message ?? record.error?.message ?? "Codex error";
        return [];
      default:
        return [];
    }
  }

  finish(): { finalText: string; ok: boolean; error?: string; sessionId?: string } {
    const ok = this.turnCompleted && !this.error;
    return { finalText: this.finalText, ok, error: ok ? undefined : (this.error ?? "Codex ended without turn.completed"), sessionId: this.sessionId };
  }

  settled(): boolean {
    return this.turnEnded;
  }

  private subagentRef(threadId: string | undefined): string | undefined {
    return threadId && threadId !== this.sessionId ? threadId : undefined;
  }

  private onItem(phase: string, item: CodexItem): AgentStreamEvent[] {
    const callId = item.id ?? "item";
    const completed = phase === "item.completed";
    switch (item.type) {
      case "agent_message":
        if (!completed || !item.text) return [];
        this.finalText = item.text;
        return [{ kind: "message", role: "assistant", text: clipBlock(item.text) }];
      case "reasoning":
        return [{ kind: "activity", text: item.text ? `reasoning: ${clip(item.text, 100)}` : "reasoning" }];
      case "command_execution":
        if (phase === "item.started") return [{ kind: "tool_call", callId, name: "shell", input: clip(item.command ?? ""), files: [] }];
        if (!completed) return [];
        return [{ kind: "tool_result", callId, ok: item.exit_code === 0, output: clipBlock(item.aggregated_output ?? "", 2000) }];
      case "file_change": {
        if (!completed) return [];
        const files = (item.changes ?? []).map((change) => change.path).filter((path): path is string => Boolean(path));
        const input = (item.changes ?? []).map((change) => `${change.kind ?? "update"} ${change.path ?? ""}`).join(", ");
        return [
          { kind: "tool_call", callId, name: "apply_patch", input: clip(input), files },
          { kind: "tool_result", callId, ok: item.status !== "failed", output: item.status ?? "" },
        ];
      }
      case "mcp_tool_call":
        if (phase === "item.started") {
          return [{ kind: "tool_call", callId, name: `${item.server ?? "mcp"}.${item.tool ?? "tool"}`, input: clip(JSON.stringify(item.arguments ?? {})), files: [] }];
        }
        if (!completed) return [];
        return [{ kind: "tool_result", callId, ok: item.status !== "failed", output: clip(item.error?.message ?? item.status ?? "") }];
      case "web_search":
        if (phase !== "item.started" && !completed) return [];
        return phase === "item.started"
          ? [{ kind: "tool_call", callId, name: "web_search", input: clip(item.query ?? ""), files: [] }]
          : [{ kind: "tool_result", callId, ok: true, output: "" }];
      case "todo_list": {
        const items = item.items ?? [];
        const done = items.filter((todo) => todo.completed).length;
        return [{ kind: "activity", text: `todo ${done}/${items.length}` }];
      }
      case "collab_tool_call":
        return this.onCollab(phase, callId, item);
      case "error":
        // Codex reports the flag Octoswarm passes to run its steering hook as an error item.
        if (item.message?.startsWith("`--dangerously-bypass-hook-trust` is enabled")) return [];
        return [{ kind: "activity", text: `error: ${clip(item.message ?? "", 100)}` }];
      default:
        return [];
    }
  }

  private onCollab(phase: string, callId: string, item: CodexItem): AgentStreamEvent[] {
    const events: AgentStreamEvent[] = [];
    const parentRef = this.subagentRef(item.sender_thread_id);
    const tool = item.tool ?? "collab";
    if (phase === "item.started") {
      events.push({ kind: "tool_call", callId, name: tool, input: clip(item.prompt ?? (item.receiver_thread_ids ?? []).join(", ")), files: [], agentRef: parentRef });
    }
    const threads = new Set([...(item.receiver_thread_ids ?? []), ...Object.keys(item.agents_states ?? {})]);
    for (const thread of threads) {
      if (thread === this.sessionId) continue;
      if (!this.subagents.has(thread)) {
        this.subagents.add(thread);
        const title = item.prompt ? clip(item.prompt, 80) : `sub-agent ${thread.slice(-6)}`;
        events.push({ kind: "subagent_started", ref: thread, parentRef, title, agentType: "codex-subagent", prompt: item.prompt ?? undefined });
      }
      const state = item.agents_states?.[thread];
      if (state?.status && FINISHED_STATES.has(state.status) && !this.finishedSubagents.has(thread)) {
        this.finishedSubagents.add(thread);
        const stopped = STOPPED_STATES.has(state.status) || undefined;
        events.push({ kind: "subagent_finished", ref: thread, ok: state.status === "completed", stopped, summary: state.message ?? undefined });
      } else if (state?.status) {
        events.push({ kind: "subagent_progress", ref: thread, activity: state.status });
      }
    }
    if (phase === "item.completed") {
      events.push({ kind: "tool_result", callId, ok: item.status !== "failed", output: item.status ?? "", agentRef: parentRef });
    }
    return events;
  }
}

export function codexCommand(request: AgentRunRequest, settings: BackendSettings): CommandSpec {
  const bypass = settings.sandbox === "bypass";
  const sandbox = request.readOnly ? "read-only" : "workspace-write";
  // `exec resume` and `exec fork` have no -C, -s or --add-dir: they run in the spawn cwd and take the sandbox as config.
  const source = request.forkSessionId ?? request.resumeSessionId;
  const args = source
    ? ["exec", request.forkSessionId ? "fork" : "resume", source, "--json", "--skip-git-repo-check", "-m", request.model, ...(bypass ? [] : ["-c", `sandbox_mode="${sandbox}"`])]
    : ["exec", "--json", "--skip-git-repo-check", "-C", request.cwd, "-m", request.model, ...(bypass ? [] : ["-s", sandbox])];
  if (bypass) args.push("--dangerously-bypass-approvals-and-sandbox");
  else if (!request.readOnly) args.push("-c", "sandbox_workspace_write.network_access=true");
  if (request.effort) args.push("-c", `model_reasoning_effort="${request.effort}"`);
  if (request.compactAtTokens !== undefined) args.push("-c", `model_auto_compact_token_limit=${request.compactAtTokens}`);
  if (request.maxToolOutputTokens) args.push("-c", `tool_output_token_limit=${request.maxToolOutputTokens}`);
  if (!request.allowSubagents) args.push("--disable", "multi_agent");
  const writable = request.readOnly ? request.writableDirs : [...new Set([...request.writableDirs, ...(request.cacheDirs ?? [])])];
  if (source) {
    if (writable.length > 0 && !bypass) args.push("-c", `sandbox_workspace_write.writable_roots=${JSON.stringify(writable)}`);
  } else {
    for (const dir of writable) args.push("--add-dir", dir);
  }
  if (request.steering) {
    // Hooks from config need a persisted trust decision; this one is Octoswarm's own script, for this run only.
    args.push("-c", `hooks.PostToolUse=[{matcher="*", hooks=[{type="command", command=${JSON.stringify(request.steering.hookCommand)}}]}]`, "--dangerously-bypass-hook-trust");
  }
  args.push(...(settings.extraArgs ?? []), ...request.extraArgs, "-");
  return { command: settings.command ?? "codex", args, stdin: request.prompt };
}

export class CodexAdapter implements AgentAdapter {
  readonly name = "codex";
  readonly resumesSessions = true;
  readonly capsToolOutput = true;
  readonly forksSessions = true;
  readonly forkCacheHits = false;
  readonly compactsNatively = true;
  readonly probeArgs = ["--ephemeral"];

  constructor(private readonly settings: BackendSettings = {}) {}

  get command(): string {
    return this.settings.command ?? "codex";
  }

  /** Read-only, as planners run: the sandbox a planner on a host without user namespaces cannot start. */
  get shellProbe(): ShellProbe {
    return { readOnly: true, args: ["--ephemeral"], label: this.settings.sandbox === "bypass" ? "sandbox bypassed" : "read-only sandbox, as planners run" };
  }

  run(request: AgentRunRequest, onEvent: AgentEventSink) {
    return runWithCoordination("codex", codexCommand(request, this.settings), new CodexStreamParser(), request, onEvent, this.settings);
  }

  version(env: EnvMap) {
    return commandVersion(this.command, env);
  }
}
