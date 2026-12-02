/**
 * What lets a run survive a kill -9, a reboot or a hung agent: stopping orphaned agent
 * processes, continuing an interrupted backend session, briefing a retry on the work already
 * done, and a watchdog that logs heartbeats, stops hung agents and snapshots work in progress.
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import type { RoleProfile } from "../config/config.js";
import { GitError, git } from "../git/git.js";
import { pushRefs, snapshotWorktree, wipRef } from "../git/wip.js";
import { logger } from "../log.js";
import { openToolCall, type AgentNode, type RunState } from "../state/run-state.js";
import type { RunContext } from "./context.js";
import { HANDOFF_FILE } from "./integration.js";

const execFileAsync = promisify(execFile);
const ORPHAN_GRACE_MS = 5_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/** The pid still runs the agent's command, not some unrelated process that reused the pid. */
async function runsCommand(pid: number, command: string): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "command=", "-p", String(pid)]);
    return stdout.includes(basename(command));
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

/**
 * Agents run in their own process group, so they outlive a killed orchestrator. Their stream
 * is gone, so they cannot be adopted: stop them (group SIGTERM, then SIGKILL) before retrying.
 */
export async function stopOrphans(agents: AgentNode[]): Promise<{ agentId: string; pid: number }[]> {
  const stopped: { agentId: string; pid: number }[] = [];
  for (const agent of agents) {
    if (agent.pid === undefined || !agent.processCommand || !alive(agent.pid)) continue;
    if (!(await runsCommand(agent.pid, agent.processCommand))) continue;
    logger.warn("Stopping an orphaned agent process from the previous session", { agent: agent.id, pid: agent.pid });
    const signal = (name: NodeJS.Signals): void => {
      try {
        process.kill(-agent.pid!, name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    };
    signal("SIGTERM");
    const deadline = Date.now() + ORPHAN_GRACE_MS;
    while (alive(agent.pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 200));
    if (alive(agent.pid)) signal("SIGKILL");
    stopped.push({ agentId: agent.id, pid: agent.pid });
  }
  return stopped;
}

/** The task's most recent worker attempt. */
export function previousWorker(state: RunState, taskId: string): AgentNode | undefined {
  const ids = state.tasks[taskId]?.agentIds ?? [];
  for (let index = ids.length - 1; index >= 0; index--) {
    const agent = state.agents[ids[index]!];
    if (agent?.role === "worker") return agent;
  }
  return undefined;
}

/**
 * An attempt set out to continue the session but the CLI put it in another one. An attempt that
 * continued it under the same id (Claude Code's `--resume`) is the session itself, not a failed try.
 */
function resumedElsewhere(state: RunState, session: string): boolean {
  return Object.values(state.agents).some((agent) => agent.resumedFrom === session && agent.sessionId !== session);
}

/**
 * A session to continue: the previous attempt was interrupted (not failed or hung) on the same
 * backend and model, and no attempt that tried continuing it ended up in another session.
 */
export function resumableSession(state: RunState, taskId: string, profile: RoleProfile): string | undefined {
  const previous = previousWorker(state, taskId);
  // The kernel's OOM killer stopping a CLI is not the session's fault: it continues (retries are capped by the orchestrator).
  const resumable = previous?.status === "interrupted" || (previous?.status === "failed" && previous.oomKilled === true);
  if (!previous?.sessionId || !resumable || previous.hung) return undefined;
  if (previous.backend !== profile.backend || previous.model !== profile.model) return undefined;
  const tried = !previous.oomKilled && resumedElsewhere(state, previous.sessionId);
  return tried ? undefined : previous.sessionId;
}

/** Failures a continued session would hit again. */
const BROKEN_SESSION = /prompt is too long|context (window|length)|maximum context|no conversation found|session not found/i;

/**
 * A retry that continues the previous attempt's session instead of starting over (`fork.retries`):
 * the previous attempt failed without hanging, or finished but its task was sent back (a gate
 * failed, it blocked and was answered), on the same backend and model; its context is below
 * `maxContextTokens`; and no later attempt forked it or tried continuing it into another session.
 * Interrupted attempts are `resumableSession`'s.
 */
export function retrySession(state: RunState, taskId: string, profile: RoleProfile, maxContextTokens: number): AgentNode | undefined {
  const previous = previousWorker(state, taskId);
  if (!previous?.sessionId || previous.hung || previous.oomKilled) return undefined;
  if (previous.status !== "failed" && previous.status !== "done") return undefined;
  if (previous.backend !== profile.backend || previous.model !== profile.model) return undefined;
  if ((previous.maxContextTokens ?? previous.contextTokens ?? 0) >= maxContextTokens) return undefined;
  if (previous.summary && previous.status === "failed" && BROKEN_SESSION.test(previous.summary)) return undefined;
  const session = previous.sessionId;
  const tried = resumedElsewhere(state, session) || Object.values(state.agents).some((agent) => agent.fork?.from === session);
  return tried ? undefined : previous;
}

async function gitLines(cwd: string, args: string[], limit: number): Promise<string[]> {
  try {
    return (await git(cwd, args)).split("\n").filter(Boolean).slice(0, limit);
  } catch (error) {
    if (error instanceof GitError) return [];
    throw error;
  }
}

function howItEnded(agent: AgentNode): string {
  if (agent.hung) return "was stopped by the watchdog after producing no output for too long";
  if (agent.status === "interrupted") return "was interrupted when the run stopped";
  if (agent.status === "cancelled") return "was stopped before it reported a result";
  if (agent.status === "failed") return `failed${agent.summary ? `: ${agent.summary.replace(/\s+/g, " ").slice(0, 300)}` : ""}`;
  return `ended (${agent.status})`;
}

/** For a retry after an unfinished attempt: its handoff, commits and uncommitted changes. */
export async function continuationNote(worktree: string, integrationBranch: string, previous: AgentNode | undefined): Promise<string | undefined> {
  if (!previous || previous.status === "done" || !existsSync(worktree)) return undefined;
  const commits = await gitLines(worktree, ["log", "--oneline", `${integrationBranch}..HEAD`], 20);
  const status = await gitLines(worktree, ["status", "--short"], 40);
  const diff = await gitLines(worktree, ["diff", "--stat", integrationBranch], 40);
  const handoffPath = join(worktree, HANDOFF_FILE);
  const handoff = existsSync(handoffPath) ? readFileSync(handoffPath, "utf8").slice(0, 4000) : undefined;
  if (commits.length === 0 && status.length === 0 && !handoff) return undefined;
  const parts = [`The previous attempt (${previous.id}) ${howItEnded(previous)}.`];
  if (handoff) parts.push("It wrote a handoff, so it may have finished some or all of the work. Check its commits and handoff first; do not redo work or repeat checks it already recorded unless something has changed.");
  const lastWords = [...previous.transcript].reverse().find((item) => item.kind === "message" && item.role === "assistant");
  if (lastWords?.kind === "message") parts.push(`Its last message: ${lastWords.text.replace(/\s+/g, " ").slice(0, 500)}`);
  else if (previous.activity) parts.push(`Its last activity: ${previous.activity.slice(0, 300)}`);
  if (commits.length > 0) parts.push(`Commits already on this branch:\n${commits.map((line) => `- ${line}`).join("\n")}`);
  if (status.length > 0) parts.push(`Uncommitted changes in the worktree:\n\`\`\`\n${status.join("\n")}\n\`\`\``);
  if (diff.length > 0) parts.push(`Diff against the integration branch:\n\`\`\`\n${diff.join("\n")}\n\`\`\``);
  if (handoff) parts.push(`It left this HANDOFF.md:\n\n${handoff}`);
  return parts.join("\n\n");
}

export interface WatchedTask {
  taskId: string;
  agentId: string;
  worktree: string;
  abort: () => void;
}

/**
 * Timers for a running session: a heartbeat (and hung-agent check) every heartbeatSeconds, and
 * a work-in-progress snapshot of every running worker every checkpointMinutes.
 */
/** A heartbeat with nothing new is logged at most this often; changes are logged on the next beat. */
export const HEARTBEAT_LOG_MS = 5 * 60_000;

export class Watchdog {
  private timers: NodeJS.Timeout[] = [];
  private checkpointing = false;
  /** Task ids the watchdog stopped, with why. */
  readonly hung = new Map<string, string>();
  private lastLogged?: { at: number; running: number; quietest?: string };

  constructor(
    private readonly context: RunContext,
    private readonly running: () => WatchedTask[],
  ) {}

  start(): void {
    const { heartbeatSeconds, checkpointMinutes } = this.context.config.recovery;
    this.timers.push(setInterval(() => this.beat(), heartbeatSeconds * 1000));
    if (checkpointMinutes > 0) this.timers.push(setInterval(() => void this.checkpoint("timer"), checkpointMinutes * 60_000));
    for (const timer of this.timers) timer.unref();
  }

  stop(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  beat(now = Date.now()): void {
    const { state, log, config } = this.context;
    let quietest: { agentId: string; idleSeconds: number } | undefined;
    for (const task of this.running()) {
      const agent = state.agents[task.agentId];
      if (!agent || agent.status !== "running") continue;
      const idleSeconds = Math.round((now - Date.parse(agent.lastOutputAt ?? agent.spawnedAt)) / 1000);
      if (!quietest || idleSeconds > quietest.idleSeconds) quietest = { agentId: agent.id, idleSeconds };
      const tool = openToolCall(state, agent.id);
      const limit = tool ? config.recovery.toolHungMinutes : config.recovery.hungMinutes;
      if (limit > 0 && idleSeconds >= limit * 60 && !this.hung.has(task.taskId)) {
        const reason = tool ? `no output for ${limit} minutes while running ${tool.name}; the agent was stopped` : `no output for ${limit} minutes; the agent was stopped`;
        this.hung.set(task.taskId, reason);
        logger.warn("Agent produced no output for too long; stopping it so the task can retry", { agent: agent.id, idleSeconds, openTool: tool?.name });
        log.append({ type: "agent_hung", agentId: agent.id, idleSeconds, ...(tool ? { openTool: tool.name } : {}) });
        task.abort();
      }
    }
    const running = this.running().length;
    const last = this.lastLogged;
    if (last && last.running === running && last.quietest === quietest?.agentId && now - last.at < HEARTBEAT_LOG_MS) return;
    this.lastLogged = { at: now, running, quietest: quietest?.agentId };
    log.append({ type: "heartbeat", running, quietest });
  }

  /** Snapshots each running worker's uncommitted files to its wip ref, pushing if configured. */
  async checkpoint(label: string, tasks = this.running()): Promise<void> {
    if (this.checkpointing) return;
    this.checkpointing = true;
    const { context } = this;
    try {
      for (const task of tasks) {
        if (!existsSync(task.worktree)) continue;
        const ref = wipRef(context.runId, task.taskId);
        try {
          const sha = await snapshotWorktree(task.worktree, ref, `octoswarm: work in progress on ${task.taskId} (${label})`);
          if (!sha) continue;
          const pushed = context.config.recovery.push
            ? (await pushRefs(context.root, [ref, `refs/heads/${context.integrationBranch}`, `refs/heads/${context.memoryBranch}`])).ok
            : undefined;
          context.log.append({ type: "wip_checkpoint", taskId: task.taskId, agentId: task.agentId, ref, sha, pushed });
        } catch (error) {
          if (!(error instanceof GitError)) throw error;
          logger.warn("Could not snapshot work in progress", { task: task.taskId, error: error.message });
        }
      }
    } finally {
      this.checkpointing = false;
    }
  }
}
