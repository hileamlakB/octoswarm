/**
 * Agent backend interface.
 *
 * An adapter runs one agent in its native harness (Claude Code, Codex, Cursor CLI, ...) and
 * translates the harness's event stream into `AgentStreamEvent`s. Adapters do not decide how
 * the agent works; they pass a brief and report what happened, including nested subagents.
 */
import type { EnvMap } from "../config/env.js";
import { findPricing, type Pricing } from "../config/pricing.js";
import type { AgentMcpLaunch } from "../coordination/index.js";
import type { AgentProgressPhase } from "../events/types.js";

export interface AgentRunRequest {
  agentId: string;
  prompt: string;
  cwd: string;
  model: string;
  effort?: string;
  extraArgs: string[];
  /** Planner-style runs that must not modify the checkout. */
  readOnly: boolean;
  /** When false, the adapter disables the harness's native subagents if the backend supports it. */
  allowSubagents: boolean;
  /** Directories outside `cwd` the agent must be able to write (e.g. the git common dir). */
  writableDirs: string[];
  /** Shared package caches a sandboxing backend should let the agent write; others ignore it. */
  cacheDirs?: string[];
  env: EnvMap;
  /** Values (credentials in `env`) replaced with [REDACTED] wherever the CLI's output is kept. */
  secrets?: readonly string[];
  /** Unset: no time limit (hung agents are caught by the watchdog instead). */
  timeoutMs?: number;
  /** The longest one tool call may run in the foreground; backends with a lower built-in cap raise it to this. */
  toolTimeoutMs?: number;
  /** Ask the CLI to compact its context near this many tokens (`context.compactAtTokens`, native strategy). */
  compactAtTokens?: number;
  /** Cap on command output returned into the context (`context.maxToolOutputTokens`), where the CLI has a setting for it. */
  maxToolOutputTokens?: number;
  rawLogPath: string;
  signal: AbortSignal;
  /** One parent identity, inherited by every native subagent. Never put credentials in logs. */
  coordination?: AgentMcpLaunch & { configDir: string };
  /** Actual OS process lifetime, independent of activity and delayed stdio closure. */
  processLifecycle?: { onSpawn(pid: number): void; onExit(): void };
  /** Continue this backend session instead of starting a new one, if the adapter can. */
  resumeSessionId?: string;
  /**
   * Start a new session from a copy of this one's conversation (adapters with `forksSessions`).
   * The source session is left as it was. Takes precedence over `resumeSessionId`.
   */
  forkSessionId?: string;
  /** Called with the agent's process id once it starts, so a later session can find orphans. */
  onProcess?: (pid: number, command: string) => void;
  /**
   * The user's messages reach the running agent through its CLI's hooks (Claude Code, Codex):
   * the hook command, and a Claude Code settings file that registers it. See steering/mailbox.ts.
   */
  steering?: { hookCommand: string; claudeSettings: string };
  /**
   * How long the process may outlive its final result (no background work open) before it is
   * stopped and the result counts as the outcome. Unset: DEFAULT_RESULT_GRACE_MS; 0 never stops it.
   */
  resultGraceMs?: number;
}

/**
 * Normalized stream events. `ref` / `agentRef` are backend-native ids of nested subagents
 * (Claude `tool_use` id, Codex thread id, Cursor task call id). An absent `agentRef` means the root agent.
 */
export type AgentStreamEvent =
  | { kind: "session"; sessionId: string; model?: string; version?: string }
  | { kind: "message"; text: string; role: "assistant" | "user"; agentRef?: string }
  | { kind: "activity"; text: string; agentRef?: string }
  /**
   * Part of a response is streaming in: emitted as often as the stream allows (the runner throttles
   * it into `agent_progress`). `outputTokens`: the response's output so far, estimated if need be.
   */
  | { kind: "progress"; phase: AgentProgressPhase; tool?: string; outputTokens?: number; agentRef?: string }
  | { kind: "tool_call"; callId: string; name: string; input: string; files: string[]; agentRef?: string }
  | { kind: "tool_result"; callId: string; ok: boolean; output: string; agentRef?: string }
  | { kind: "subagent_started"; ref: string; parentRef?: string; title: string; agentType?: string; prompt?: string }
  /** The harness's own id for a subagent (Claude Code's agent id), which its hooks report. */
  | { kind: "subagent_identified"; ref: string; nativeId: string }
  | { kind: "subagent_progress"; ref: string; activity?: string; totalTokens?: number }
  /** `stopped`: the harness stopped the subagent (killed, shut down) rather than it failing on its own. */
  | { kind: "subagent_finished"; ref: string; ok: boolean; stopped?: boolean; summary?: string; totalTokens?: number }
  | {
      kind: "usage";
      inputTokens: number;
      outputTokens: number;
      cachedInputTokens: number;
      cacheWriteInputTokens?: number;
      cacheWrite1hInputTokens?: number;
      costUsd?: number;
      model?: string;
      /** Tokens in the context this turn read (input, cache writes and cache reads), where the backend reports it per turn. */
      contextTokens?: number;
      /**
       * The backend's running total for the whole session, earlier resumed processes included.
       * When set, the runner counts this total minus what it already counted for the session,
       * not the other fields; see orchestrator/session-usage.ts.
       */
      sessionTotal?: { inputTokens: number; outputTokens: number; cachedInputTokens: number; cacheWriteInputTokens?: number; costUsd?: number };
    };

export interface AgentResult {
  ok: boolean;
  finalText: string;
  error?: string;
  sessionId?: string;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  /** The process stayed alive after its final result and was stopped; the result stands. */
  lingered?: boolean;
  /** A signal from outside Octoswarm ended the process (e.g. SIGKILL from the kernel's OOM killer). */
  signal?: NodeJS.Signals;
  /** The stream ended without its result record; `finalText` is then the last assistant message. */
  resultMissing?: boolean;
}

export type AgentEventSink = (event: AgentStreamEvent) => void;

export interface ShellProbe {
  readOnly: boolean;
  /** Extra args that keep the check cheap without disabling tools (e.g. no saved session). */
  args?: string[];
  /** The sandbox the check exercises, shown by diagnostics; also part of the cache key. */
  label: string;
}

export interface AgentAdapter {
  /** The CLI compacts its own context at a threshold Octoswarm can set (`compactAtTokens`). */
  readonly compactsNatively?: boolean;
  readonly name: string;
  /** Executable the adapter runs, shown by diagnostics. */
  readonly command?: string;
  /** Extra args that keep a liveness probe cheap (e.g. no tools, no saved session). */
  readonly probeArgs?: string[];
  /**
   * How the sandbox check runs one shell command the way Octoswarm runs this backend's agents:
   * read-only (as planners) when planners can use a shell, otherwise with worker permissions.
   * Unset: the backend gets no sandbox check.
   */
  readonly shellProbe?: ShellProbe;
  /** Continues the session named by `resumeSessionId`; unset: every run starts a new session. */
  readonly resumesSessions?: boolean;
  /** Honours `maxToolOutputTokens` (truncates what a shell command returns to the model). */
  readonly capsToolOutput?: boolean;
  /** Starts a new session from a copy of another session's conversation (`forkSessionId`), from any working directory. */
  readonly forksSessions?: boolean;
  /**
   * A fork's first request reads the inherited conversation from the provider's prompt cache.
   * Claude Code: yes. Codex: no (each thread has its own cache key, so a fork rewrites the whole
   * inherited context; resuming the same thread does hit).
   */
  readonly forkCacheHits?: boolean;
  /** Resuming works only from the session's own working directory (Cursor keeps chats per workspace). */
  readonly resumesInPlaceOnly?: boolean;
  run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult>;
  version(env: EnvMap): Promise<string | undefined>;
  /** Model ids the account can use, when the CLI can list them. */
  listModels?(env: EnvMap): Promise<string[] | undefined>;
  /** One line on how the CLI is authenticated, for diagnostics. Never includes secrets or account details. */
  authStatus?(env: EnvMap): Promise<string>;
  /** What this backend bills per token for a model; unset: the `pricing` table's entry. */
  pricing?(table: Record<string, Pricing>, model: string | undefined): Pricing | undefined;
}

/** The per-token price `adapter` bills for `model`. */
export function adapterPricing(adapter: AgentAdapter | undefined, table: Record<string, Pricing>, model: string | undefined): Pricing | undefined {
  return adapter?.pricing ? adapter.pricing(table, model) : findPricing(table, model);
}

/** Incremental parser for a backend's JSONL stream. */
export interface StreamParser {
  feed(record: unknown): AgentStreamEvent[];
  finish(): { finalText: string; ok: boolean; error?: string; sessionId?: string; resultMissing?: boolean };
  /**
   * The stream has reported its final result, nothing it started (subagents, background
   * commands) is still open, and no newer turn has begun: the process has nothing left to do.
   */
  settled?(): boolean;
  /** Streamed deltas that the complete records repeat; they are parsed but left out of the raw log. */
  transient?(record: unknown): boolean;
}

/** Rough output tokens for streamed text, for backends that report no count while streaming. */
export function estimateTokens(chars: number): number {
  return Math.round(chars / 4);
}

export interface CommandSpec {
  command: string;
  args: string[];
  stdin?: string;
  /** Per-invocation settings; merged over the existing environment without changing HOME. */
  env?: EnvMap;
}

const MAX_SUMMARY = 240;

export function clip(text: string, max = MAX_SUMMARY): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export function clipBlock(text: string, max = 4000): string {
  return text.length > max ? `${text.slice(0, max)}\n[... ${text.length - max} more chars]` : text;
}
