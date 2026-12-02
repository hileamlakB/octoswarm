/**
 * Log lines for the live log view: run events, loop driver lines and agent transcripts (Claude
 * Code stream-json, Codex exec --json, Cursor stream-json) all become `LogLine`s. Shared with the UI, so this file
 * imports nothing from Node.
 */
import type { RunEvent } from "../events/types.js";
import { describeReap, describeRunaway } from "../processes/describe.js";
import { formatSize } from "../state/abandoned.js";
import type { RunState } from "../state/run-state.js";

export const RUNAWAYS_SHOWN = 3;

/** `octoswarm status` lines for runaways stopped while they ran, newest first. */
export function runawayLines(state: Pick<RunState, "resources">): string[] {
  const reaps = state.resources?.reaps ?? [];
  if (reaps.length === 0) return [];
  const lines = [`  runaways: ${reaps.length} stopped${reaps.length > RUNAWAYS_SHOWN ? ` (latest ${RUNAWAYS_SHOWN})` : ""}`];
  for (const reap of reaps.slice(-RUNAWAYS_SHOWN).reverse()) lines.push(`    ${reap.ts.slice(11, 19)}Z ${reap.agentId ?? reap.owner} ${describeRunaway(reap)}`);
  return lines;
}

export type LogLevel = "message" | "user" | "tool" | "result" | "error" | "warn" | "status" | "debug";

export const LOG_LEVELS: readonly LogLevel[] = ["message", "user", "tool", "result", "status", "warn", "error", "debug"];

export interface LogLine {
  /** Unique within one stream. */
  key: string;
  ts?: string;
  level: LogLevel;
  /** Who wrote it: an agent id, `driver` or `agent` (a loop's transcript). */
  source: string;
  text: string;
}

const MAX_TEXT = 4000;

export function clip(text: string, max = MAX_TEXT): string {
  const trimmed = text.replace(/\s+$/, "");
  return trimmed.length > max ? `${trimmed.slice(0, max)}\u2026 (${(trimmed.length - max).toLocaleString()} more chars)` : trimmed;
}

/** One run event as zero or more lines. Usage, heartbeats and bookkeeping events are left out. */
export function runEventLines(event: RunEvent): LogLine[] {
  const key = `e${event.seq}`;
  const line = (level: LogLevel, source: string, text: string): LogLine[] => [{ key, ts: event.ts, level, source, text: clip(text) }];
  switch (event.type) {
    case "run_started":
      return [
        ...line("status", "run", `run started: ${event.goal.split("\n")[0] ?? ""}`),
        ...(event.warnings ?? []).map((warning, index) => ({ key: `${key}w${index}`, ts: event.ts, level: "warn" as const, source: "run", text: clip(warning) })),
      ];
    case "run_resumed":
      return line("status", "run", `run resumed (${event.interruptedAgents.length} interrupted, ${event.requeuedTasks.length} requeued)`);
    case "run_finished":
      return line(event.status === "completed" ? "status" : "warn", "run", `run ${event.status}: ${event.reason}`);
    case "agent_spawned":
      return line("status", event.agentId, `spawned ${event.role} ${event.backend}/${event.model}: ${event.title}`);
    case "agent_process":
      return line("debug", event.agentId, `pid ${event.pid}: ${event.command}`);
    case "agent_status":
      return line(event.status === "failed" ? "error" : "status", event.agentId, `${event.status}${event.activity ? `: ${event.activity}` : ""}${event.reason ? ` (${event.reason})` : ""}`);
    case "agent_activity":
      return line("debug", event.agentId, event.activity);
    case "message":
      return line(event.role === "user" ? "user" : "message", event.agentId, event.text);
    case "tool_call":
      return line("tool", event.agentId, `${event.name} ${event.input}`);
    case "tool_result":
      return line(event.ok ? "result" : "error", event.agentId, event.output || (event.ok ? "ok" : "failed"));
    case "agent_finished":
      return line(event.status === "done" ? "status" : event.status === "cut_off" ? "warn" : "error", event.agentId, `finished ${event.status}${event.summary ? `: ${event.summary}` : ""}`);
    case "subagent_cut_off":
      return line("warn", event.agentId, `ended its turn with subagents still running: ${event.titles.join(", ")}`);
    case "continuation_requested":
      return line("warn", event.agentId, `session resumed (${event.reason}, ${event.continuation}/${event.max}): ${event.message}`);
    case "continuation_ended":
      return line(event.outcome === "failed" ? "error" : "warn", event.agentId, `not resumed again: ${event.note}`);
    case "agent_hung":
      return line("warn", event.agentId, `no output for ${event.idleSeconds}s${event.openTool ? ` while running ${event.openTool}` : ""}; stopped`);
    case "agent_lingered":
      return line("warn", event.agentId, `process stayed alive ${event.graceSeconds}s after its final result; stopped, result kept`);
    case "processes_reaped":
      return line("warn", event.agentId ?? "run", `${event.reason === "gate" ? `gate ${event.gate ?? ""} left` : event.reason === "orphan" ? "an earlier session left" : "left"} ${describeReap(event)} running; stopped`);
    case "process_reaped":
      return line("warn", event.agentId ?? "run", `stopped a runaway ${event.kind === "heavy" ? "heavy command" : "tool"}, ${describeRunaway(event)}${event.containers?.length ? `, ${event.containers.length} container(s) stopped` : ""}`);
    case "git_locks_removed":
      return line("warn", "run", `removed ${event.locks.length} stale git lock(s) a killed git process left: ${event.locks.join(", ")}${event.held?.length ? `; kept ${event.held.length} a running git process may hold: ${event.held.join(", ")}` : ""}`);
    case "bookkeeping_failed":
      return line(
        "warn",
        "run",
        event.what === "memory_commit"
          ? `memory commit (${event.label ?? ""}) failed${event.failures && event.failures > 1 ? ` ${event.failures} times in a row` : ""}; the run continues${event.retryInSeconds !== undefined ? `, retrying in ${event.retryInSeconds}s` : ""}: ${event.error}`
          : `could not commit what ${event.taskId ?? "the worker"} left uncommitted; the run continues: ${event.error}`,
      );
    case "task_escalated":
      return line("warn", "run", `escalating ${event.taskId} from ${event.from} to ${event.to.backend}:${event.to.model} for attempt ${event.attempt}: ${event.reason}`);
    case "attempt_salvaged":
      if (event.accepted) return line("status", event.agentId, `${event.reason}; gating ${event.taskId}'s ${event.commits} commit(s) as they are`);
      return line("warn", event.agentId, `ended early (${event.reason}) but left ${event.commits} commit(s) and a handoff; gating ${event.taskId} instead of retrying`);
    case "attempt_pruned":
      return line("status", "run", `pruned ${event.reason === "merged" ? "merged" : "abandoned"} ${event.taskId}: removed its worktree (${formatSize(event.bytes)}); branch ${event.branch} kept`);
    case "branch_pruned":
      return line("status", "run", `deleted ${event.reason === "merged" ? "merged" : "abandoned"} ${event.taskId}'s branch ${event.branch}`);
    case "worktree_cleaned":
      return line("status", "run", `cleaned merged ${event.taskId}'s worktree: removed its gitignored files (${formatSize(event.bytes)})`);
    case "worktree_restored":
      return line("status", "run", `recreated ${event.taskId}'s worktree from ${event.branch}: ${event.reason}`);
    case "handoff":
      return line(event.kind === "blocked" ? "warn" : "message", event.agentId, `${event.kind}: ${event.content}`);
    case "blocked":
      return line("warn", event.agentId ?? "run", `blocked ${event.taskId}: ${event.reason}`);
    case "task_status":
      return line(event.status === "failed" ? "error" : "status", "run", `task ${event.taskId} ${event.status}${event.reason ? `: ${event.reason}` : ""}`);
    case "gate_result":
      return line(event.passed ? "status" : "warn", "run", `gate ${event.name ?? event.gate} ${event.skipped ? "skipped" : event.passed ? "passed" : "failed"} for ${event.taskId}${event.skipped ? " (no changed file matches its paths)" : event.reused ? " (same tree passed earlier, not run again)" : ""}${event.passed ? "" : `: ${event.detail}`}`);
    case "handoff_sync_result": {
      const round = event.round > 0 ? ` (round ${event.round})` : "";
      let outcome: string;
      switch (event.outcome) {
        case "up_to_date":
          outcome = "up to date";
          break;
        case "conflict":
        case "unresolved": {
          const files = event.files ?? [];
          const listed = files.slice(0, 10).join(", ");
          const more = files.length > 10 ? `, and ${files.length - 10} more` : "";
          outcome = files.length > 0 ? `${event.outcome} in ${listed}${more}` : event.outcome;
          break;
        }
        default:
          outcome = event.outcome;
          break;
      }
      const detail = event.outcome === "error" && event.detail ? `: ${event.detail}` : "";
      const level: LogLevel = event.outcome === "conflict" || event.outcome === "unresolved" || event.outcome === "error" ? "warn" : "status";
      return line(level, "run", `${event.taskId} handoff sync (${event.mode} from ${event.base}): ${outcome}${detail}${round}`);
    }
    case "handoff_check_result":
      return line(event.passed ? "status" : "warn", "run", `handoff check ${event.name ?? event.gate} ${event.skipped ? "skipped" : event.passed ? "passed" : "failed"} for ${event.taskId}${event.skipped ? " (no changed file matches its paths)" : event.reused ? " (same tree passed earlier, not run again)" : ""}${event.round > 0 ? ` (round ${event.round})` : ""}${event.passed ? "" : `: ${event.detail}`}`);
    case "completion_gate": {
      const what = event.afterMerges !== undefined ? `final check ${event.gate} after ${event.afterMerges} ${event.afterMerges === 1 ? "merge" : "merges"}` : `completion gate ${event.gate}`;
      return line(event.passed ? "status" : "warn", "run", `${what} ${event.passed ? "passed" : "failed"} on the integration branch${event.skipped ? " (skipped: no changed file matches its paths)" : event.reused ? " (same tree passed earlier, not run again)" : ""}${event.passed ? "" : `: ${event.detail}`}`);
    }
    case "integration_gate_started":
      return line("status", "run", `integration gates on ${event.sha.slice(0, 10)} (${event.merges} ${event.merges === 1 ? "merge" : "merges"}, ${event.reason})`);
    case "integration_gate_result": {
      const what = `integration gates ${event.passed ? "passed" : "failed"} on ${event.sha.slice(0, 10)} (${event.reason})`;
      return line(event.passed ? "status" : "warn", "run", `${what}${event.passed ? "" : event.gate ? `: ${event.gate}` : ""}${event.passed || !event.detail ? "" : `: ${event.detail}`}`);
    }
    case "integration_bisect_result": {
      const culprit = event.culpritSha ? `${event.culpritSha.slice(0, 10)}${event.culpritTaskId ? ` (${event.culpritTaskId})` : ""}` : "none";
      return line(event.action === "none" ? "warn" : "status", "run", `integration bisect: ${event.gate} → ${culprit}, ${event.action} (${event.tests} test(s), ${event.candidates} candidate(s))`);
    }
    case "gate_killed":
      return line("warn", "run", `${event.gate} on ${event.taskId} was killed by ${event.signal}${event.sender ? ` (likely ${event.sender})` : " from outside Octoswarm"}${event.retrying ? `; running it again (run ${event.attempt + 1})` : `; failing it after ${event.attempt} runs`}`);
    case "promotion_starved": {
      const gb = (bytes: number) => (bytes / 1024 ** 3).toFixed(bytes >= 10 * 1024 ** 3 ? 0 : 1);
      const minutes = Math.max(1, Math.round(event.waitedMs / 60_000));
      const commands = (n: number) => `${n} ${n === 1 ? "command" : "commands"}`;
      return event.phase === "paused"
        ? line("warn", "run", `the ${event.gate} check has waited ${minutes} min for memory (${gb(event.usedBytes)} GB in use + ~${gb(event.estimateBytes)} GB it needs, soft mark ${gb(event.softBytes)} of ${gb(event.limitBytes)} GB): agents' heavy commands wait until it starts (${commands(event.agentCommandsRunning)} still running, ${event.agentCommandsWaiting} waiting)`)
        : line("status", "run", `the ${event.gate} check is no longer waiting for memory (${minutes} min); agents' heavy commands start again (${event.agentCommandsWaiting} waiting)`);
    }
    case "promoted":
      return line("status", "run", event.landed && event.branch ? `promoted ${event.sha.slice(0, 10)} to ${event.branch} (${event.merges} ${event.merges === 1 ? "merge" : "merges"})` : `promoted ${event.sha.slice(0, 10)} as last green${event.detail ? `; not landed: ${event.detail}` : ""}`);
    case "context_reset":
      return line("status", event.agentId, `context at ${event.contextTokens.toLocaleString("en-US")} tokens (compactAtTokens ${event.compactAtTokens.toLocaleString("en-US")}): next pass starts a fresh session with a handoff instead of resuming`);
    case "tests_selected": {
      const unmapped = event.unmapped.length > 0 ? `; no tests mapped for ${event.unmapped.slice(0, 5).join(", ")}${event.unmapped.length > 5 ? `, and ${event.unmapped.length - 5} more` : ""}` : "";
      return line(event.unmapped.length > 0 ? "warn" : "status", "run", `affected tests for ${event.taskId} (${event.files} changed files): ${event.commands.length > 0 ? event.commands.map((command) => `\`${command}\``).join(", ") : "none"}${unmapped}`);
    }
    case "dependencies_seeded": {
      const where = event.taskId ?? "the integration worktree";
      if (event.dirs.length === 0) return line("status", "run", `did not seed node_modules for ${where}: ${event.skipped ?? "nothing to seed"}`);
      return line("status", "run", `seeded ${event.dirs.join(", ")} for ${where} by ${event.method === "copy" ? "copying" : "copy-on-write clone"} in ${(event.ms / 1000).toFixed(1)}s${event.skipped ? `; stopped: ${event.skipped}` : ""}`);
    }
    case "leftovers_committed": {
      const shown = event.files.slice(0, 10).join(", ") + (event.files.length > 10 ? `, and ${event.files.length - 10} more` : "");
      const skipped = event.skipped.length > 0 ? `; left out symlinks: ${event.skipped.join(", ")}` : "";
      const truncated = event.truncated?.length ? `; restored truncated (empty) files from HEAD: ${event.truncated.join(", ")}` : "";
      return line(event.skipped.length > 0 || truncated ? "warn" : "status", event.agentId, `committed ${event.files.length} file(s) the worker left uncommitted${event.files.length > 0 ? `: ${shown}` : ""}${skipped}${truncated}`);
    }
    case "merge_succeeded":
      return line("status", event.agentId ?? "run", `merged ${event.taskId} (${event.files.length} files)`);
    case "merge_batch_started": {
      const members = event.members.join(", ");
      const dropped = event.dropped?.length ? `; dropped ${event.dropped.map((item) => item.taskId).join(", ")}` : "";
      return line("status", "run", `batch ${event.batch}: checking ${event.members.length} branches (${members})${dropped}`);
    }
    case "merge_batch_result": {
      if (event.outcome === "landed") return line("status", "run", `batch ${event.batch} landed ${event.landed.length}`);
      if (event.outcome === "bisected") {
        const gate = event.failedGate ? ` (${event.failedGate})` : "";
        return line("warn", "run", `batch ${event.batch} bisected${gate}: culprits ${event.culprits.join(", ")}`);
      }
      return line("warn", "run", `batch ${event.batch} requeued`);
    }
    case "merge_conflict":
      return line("error", event.agentId ?? "run", `merge conflict ${event.taskId}: ${event.conflictFiles.join(", ")}`);
    case "conflict_retry_started":
      return line("warn", event.agentId ?? "run", `${event.taskId} resolves its merge conflict in its own session (retry ${event.retry}/${event.max}): ${event.conflictFiles.join(", ")}${event.waitsFor ? `; waits for ${event.waitsFor} to land` : ""}`);
    case "conflict_retry_result":
      return line(event.outcome === "merged" ? "status" : "warn", event.agentId ?? "run", `conflict retry ${event.retry} of ${event.taskId}: ${event.outcome}${event.detail ? ` (${event.detail})` : ""}`);
    case "derived_resolved":
      return line(event.ok ? "status" : "error", "run", `generated files in ${event.taskId}'s merge took the integration branch's side${event.commands.length > 0 ? ` and were regenerated (${event.commands.join("; ")})` : ""}${event.ok ? "" : ` but regenerating failed: ${event.detail ?? ""}`}: ${event.files.slice(0, 10).join(", ")}`);
    case "conflict_loop":
      return line("warn", "run", `${event.taskId} and ${event.waitsFor} keep conflicting on ${event.files.join(", ")} (${event.conflicts}); ${event.taskId} waits for ${event.waitsFor}`);
    case "merge_needs_attention":
      return line("error", "run", `merging ${event.origin}'s work keeps conflicting (${event.taskId}); it needs your attention`);
    case "user_answer":
      return line("user", "you", `answer for ${event.taskId ?? event.questionRef ?? "run"}: ${event.text}`);
    case "memory_read": {
      const cut = event.slices.filter((slice) => slice.fullChars !== undefined);
      if (cut.length === 0) return [];
      return line("warn", event.agentId, `memory cut to fit the brief: ${cut.map((slice) => `${slice.source} ${slice.chars} of ${slice.fullChars} chars`).join(", ")}`);
    }
    case "message_sent":
      return line("message", event.from, `to ${event.to}: ${event.subject}`);
    case "promotion_classified": {
      if (event.skipped) return line("status", "run", `failing tests on ${event.sha.slice(0, 10)} not classified: ${event.skipped}`);
      const counts = new Map<string, number>();
      for (const test of event.tests) counts.set(test.verdict, (counts.get(test.verdict) ?? 0) + 1);
      const summary = [...counts].map(([verdict, n]) => `${n} ${verdict}`).join(", ") || "none";
      return line("status", "run", `failing tests on ${event.sha.slice(0, 10)} rerun on ${event.against.slice(0, 10)}: ${summary}${event.cached ? ` (${event.cached} cached)` : ""}`);
    }
    case "fix_task_created":
      return line("warn", "run", `added fix task ${event.task.id} for ${event.tests.slice(0, 5).join(", ")}${event.tests.length > 5 ? `, and ${event.tests.length - 5} more` : ""} (${event.reason})`);
    case "queue_hold_started":
      return line("warn", "run", `fix-first hold: merges that fix nothing wait for a green promotion (${event.reason})`);
    case "queue_hold_ended":
      return line("status", "run", `fix-first hold ended after ${Math.max(1, Math.round(event.heldMs / 60_000))} min (${event.reason}); ${event.released} held ${event.released === 1 ? "merge goes" : "merges go"} ahead`);
    case "merge_held":
      return line("status", "run", `${event.taskId}'s merge waits for the fix-first hold (${event.reason})`);
    case "run_health":
      return line(event.severity === "ok" ? "status" : event.severity === "critical" ? "error" : "warn", "run", `health ${event.detector}${event.subject ? ` ${event.subject}` : ""}: ${event.severity === "ok" ? "cleared" : `${event.severity}, ${event.reason}`}`);
    case "health_escalated":
      return line("warn", "run", `health ${event.id}: escalated to a dedicated planning pass (pass ${event.pass}): ${event.reason}`);
    case "health_escalation_answered":
      return line(event.valid ? "status" : "warn", event.agentId, `health ${event.id}: answered ${event.action} in plan r${event.revision}; check ${event.valid ? "passed" : "failed"}: ${event.validation}`);
    case "health_escalation_unanswered":
      return line("warn", "run", `health ${event.id}: escalation pass ${event.pass} unanswered: ${event.reason}`);
    case "health_needs_human":
      return line("error", "run", `health ${event.id}: NEEDS A HUMAN after ${event.passes} escalation pass(es): ${event.reason}`);
    case "heavy_refused":
      return line("warn", event.agentId ?? "run", `refused ${event.name} for ${event.taskId ?? "its task"}: stopped ${event.reaps} times unchanged (most memory ${formatSize(event.peakBytes)})`);
    case "concurrency_adjusted":
      return line(event.to === undefined ? "status" : "warn", "run", `worker limit ${event.from ?? "unlimited"} → ${event.to ?? "unlimited"}: ${event.reason}`);
    default:
      return [];
  }
}

/** `[2026-10-18T05:03:03Z] session 1 start` from a loop's driver.log. */
export function driverLogLine(raw: string, key: string): LogLine {
  const match = /^\[([^\]]+)\]\s*(.*)$/.exec(raw);
  const text = match ? (match[2] ?? "") : raw;
  const level: LogLevel = /\b(fail|error|interrupted|stuck)/i.test(text) ? "error" : /\b(backing off|retry|STOPPED)\b/.test(text) ? "warn" : "status";
  return { key, ts: match?.[1], level, source: "driver", text };
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map((item) => (typeof item === "object" && item && "text" in item ? String((item as { text: unknown }).text) : stringify(item))).join("\n");
  return value === undefined ? "" : JSON.stringify(value);
}

/** A Cursor `tool_call` record: `{ tool_call: { shellToolCall: { args, result? } } }`. */
function cursorToolLine(event: Record<string, unknown>, push: (level: LogLevel, text: string) => void): void {
  const entry = Object.entries((event.tool_call ?? {}) as Record<string, unknown>).find(([key, value]) => (key === "function" || key.endsWith("ToolCall")) && value && typeof value === "object");
  if (!entry) return;
  const payload = entry[1] as { args?: Record<string, unknown>; name?: unknown; result?: Record<string, unknown> };
  const args = payload.args ?? {};
  const name = entry[0] === "function" ? String(payload.name ?? "function") : entry[0] === "mcpToolCall" ? `${String(args.serverIdentifier ?? "mcp")}.${String(args.toolName ?? "tool")}` : entry[0].replace(/ToolCall$/, "");
  if (event.subtype === "started") {
    const input = args.command ?? args.path ?? args.description ?? args.pattern ?? args.args ?? args;
    push("tool", `${name} ${stringify(input)}`);
    return;
  }
  if (event.subtype !== "completed") return;
  const result = payload.result ?? {};
  const success = result.success as Record<string, unknown> | undefined;
  const detail = (success ?? result.failure ?? result.error ?? result.rejected ?? {}) as Record<string, unknown>;
  const exitCode = typeof detail.exitCode === "number" ? detail.exitCode : undefined;
  const text = typeof detail === "string" ? detail : String(detail.interleavedOutput ?? detail.message ?? (detail.content !== undefined ? stringify(detail.content) : "") ?? "");
  const ok = success !== undefined && (exitCode === undefined || exitCode === 0);
  push(ok ? "result" : "error", `${result.rejected !== undefined ? "rejected " : ""}${text || (ok ? "ok" : "failed")}${exitCode ? `\n(exit ${exitCode})` : ""}`);
}

/** One transcript line from Claude Code (stream-json), Codex (exec --json) or Cursor (stream-json). Unknown shapes are skipped. */
export function transcriptLines(raw: string, key: string): LogLine[] {
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return raw.trim() ? [{ key, level: "debug", source: "agent", text: clip(raw) }] : [];
  }
  const out: LogLine[] = [];
  const push = (level: LogLevel, text: string): void => {
    if (text.trim()) out.push({ key: `${key}.${out.length}`, level, source: "agent", text: clip(text) });
  };
  const type = event.type;
  const message = event.message as { content?: unknown } | undefined;
  if ((type === "assistant" || type === "user") && Array.isArray(message?.content)) {
    for (const block of message.content as Record<string, unknown>[]) {
      if (block.type === "text") push(type === "user" ? "user" : "message", String(block.text ?? ""));
      else if (block.type === "thinking") push("debug", String(block.thinking ?? ""));
      else if (block.type === "tool_use") push("tool", `${String(block.name)} ${stringify(block.input)}`);
      else if (block.type === "tool_result") push(block.is_error ? "error" : "result", stringify(block.content));
    }
    return out;
  }
  if (type === "system" && event.subtype === "init") push("status", `session ${String(event.session_id ?? "")} ${String(event.model ?? "")}`.trim());
  else if (type === "result") push(event.is_error ? "error" : "status", `result ${String(event.subtype ?? "")}${typeof event.total_cost_usd === "number" ? ` $${event.total_cost_usd.toFixed(2)}` : ""}`);
  else if (type === "thread.started") push("status", `thread ${String(event.thread_id ?? "")}`);
  else if (type === "turn.completed") push("debug", `turn completed ${JSON.stringify(event.usage ?? {})}`);
  else if (type === "turn.failed" || type === "error") push("error", stringify(event.error ?? event.message ?? event));
  else if (type === "tool_call") cursorToolLine(event, push);
  else if (type === "item.started" || type === "item.completed" || type === "item.updated") {
    const item = (event.item ?? {}) as Record<string, unknown>;
    const done = type === "item.completed";
    switch (item.type) {
      case "agent_message":
        if (done) push("message", String(item.text ?? ""));
        break;
      case "reasoning":
        if (done) push("debug", String(item.text ?? ""));
        break;
      case "command_execution":
        if (!done) push("tool", `shell ${String(item.command ?? "")}`);
        else push(item.exit_code === 0 || item.exit_code === undefined ? "result" : "error", `${String(item.aggregated_output ?? "")}${typeof item.exit_code === "number" ? `\n(exit ${item.exit_code})` : ""}`);
        break;
      case "file_change":
        if (done) push("tool", `edit ${stringify((item.changes as { path?: string }[] | undefined)?.map((change) => change.path) ?? [])}`);
        break;
      case "mcp_tool_call":
        push(done ? "result" : "tool", `${String(item.server ?? "")}.${String(item.tool ?? "")}${done ? ` ${stringify(item.result ?? item.error ?? "")}` : ""}`);
        break;
      case "web_search":
        if (!done) push("tool", `search ${String(item.query ?? "")}`);
        break;
      case "error":
        push("error", String(item.message ?? ""));
        break;
      default:
        break;
    }
  }
  return out;
}
