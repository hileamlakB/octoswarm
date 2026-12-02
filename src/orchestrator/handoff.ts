/**
 * Pre-handoff sync and checks. When a worker says it is done, and before its attempt ends,
 * Octoswarm brings the task branch up to date with the branch it merges into (`handoff.sync`) and
 * runs the per-branch `handoff.checks` in its worktree. A conflict or a failed check resumes the
 * same session to fix it, up to `handoff.maxSyncResumes` / `handoff.maxCheckResumes` times. Only
 * then does the task go to gating, so conflicts and cheap check failures cost a turn of the worker
 * that made them rather than a merge-time failure and a new task.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HandoffConfig } from "../config/config.js";
import type { ContinuationReason, HandoffSyncOutcome } from "../events/types.js";
import { commitLeftovers, git, GitError, headSha, isAncestor } from "../git/git.js";
import { logger } from "../log.js";
import type { RunContext } from "./context.js";
import { checkGates, type CheckedGate } from "./gating.js";
import { BLOCKED_FILE } from "./integration.js";

/** What resumes the worker's session before its turn may end. */
export interface HandoffResume {
  reason: Extract<ContinuationReason, "handoff_sync" | "handoff_check">;
  message: string;
  /** 1 for the first resume of this kind. */
  round: number;
  max: number;
}

/**
 * Settles what it can of a conflicted sync in progress (union and derived merge rules) and returns
 * the files still conflicted; the same shape as the integration merge's resolver.
 */
export type HandoffConflictResolver = (files: string[]) => Promise<{ resolved: string[]; remaining: string[] }>;

type Pending = "merge" | "rebase";

const COMMIT_IDENTITY = ["-c", "user.name=octoswarm", "-c", "user.email=octoswarm@localhost"];
/** The watchdog stops agents silent for `recovery.hungMinutes`; checks run while no CLI process does. */
const KEEPALIVE_MS = 60_000;
const DETAIL_LIMIT = 4_000;

export function handoffEnabled(config: HandoffConfig): boolean {
  return config.sync !== "off" || config.checks.length > 0;
}

/** One worker attempt's handoff. `beforeDone` runs each time the worker says it is done. */
export class WorkerHandoff {
  private syncResumes = 0;
  private checkResumes = 0;
  private syncGivenUp = false;
  /** Set when a check still fails after every resume: the attempt fails like a failed gate. */
  failure?: string;

  constructor(
    private readonly context: RunContext,
    private readonly input: { taskId: string; agentId: string; worktree: string; branch: string; base: string; resolve?: HandoffConflictResolver },
  ) {}

  /** Names the branch, not the task: integration merge subjects are matched on the task id. */
  private get syncMessage(): string {
    return `octoswarm: sync ${this.input.branch} with ${this.input.base}`;
  }

  private get settings(): HandoffConfig {
    return this.context.config.handoff;
  }

  async beforeDone(signal: AbortSignal): Promise<HandoffResume | undefined> {
    const { worktree, agentId, taskId } = this.input;
    this.failure = undefined;
    if (signal.aborted || existsSync(join(worktree, BLOCKED_FILE))) return undefined;
    let phase = "syncing";
    const started = Date.now();
    const keepAlive = setInterval(() => this.context.log.append({ type: "agent_activity", agentId, activity: `handoff: ${phase} (${Math.round((Date.now() - started) / 60_000)}m)` }), KEEPALIVE_MS);
    keepAlive.unref();
    try {
      if (this.settings.sync !== "off" && !this.syncGivenUp) {
        this.context.log.append({ type: "agent_activity", agentId, activity: `handoff: bringing ${this.input.base} into the branch` });
        const resume = await this.sync(this.settings.sync);
        if (resume || signal.aborted) return resume;
      } else {
        await this.commitLeftovers();
      }
      if (this.settings.checks.length === 0) return undefined;
      phase = "running checks";
      this.context.log.append({ type: "agent_activity", agentId, activity: "handoff: running checks" });
      return await this.check();
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      logger.warn("Pre-handoff sync failed; the branch gates as it is", { task: taskId, error: error.message.slice(0, 500) });
      return undefined;
    } finally {
      clearInterval(keepAlive);
    }
  }

  private async sync(mode: Pending): Promise<HandoffResume | undefined> {
    const { worktree, base } = this.input;
    const pending = await inProgress(worktree);
    if (pending) return this.settle(pending, await this.finishIfResolved(pending));
    await this.commitLeftovers();
    const baseSha = await headSha(worktree, base);
    if (await isAncestor(worktree, baseSha, "HEAD")) {
      this.record(mode, "up_to_date", { baseSha });
      return undefined;
    }
    try {
      if (mode === "merge") await git(worktree, [...COMMIT_IDENTITY, "merge", "--no-edit", "-m", this.syncMessage, base]);
      else await git(worktree, [...COMMIT_IDENTITY, "rebase", base]);
      this.record(mode, mode === "merge" ? "merged" : "rebased", { baseSha });
      return undefined;
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
      let files = await conflicted(worktree);
      const stopped = await inProgress(worktree);
      if (files.length === 0 || !stopped) {
        if (stopped) await abort(worktree, stopped);
        this.record(mode, "error", { baseSha, detail: error.message.slice(0, DETAIL_LIMIT) });
        return undefined;
      }
      if (this.input.resolve) {
        files = (await this.input.resolve(files)).remaining;
        if (files.length === 0) files = await this.finishIfResolved(stopped);
      }
      return this.settle(stopped, files, baseSha);
    }
  }

  /** A sync stopped on conflicts: resume the worker to resolve them, or give up once resumes are spent. */
  private async settle(pending: Pending, files: string[], baseSha?: string): Promise<HandoffResume | undefined> {
    const { worktree, base } = this.input;
    if (!(await inProgress(worktree))) {
      this.record(pending, pending === "merge" ? "merged" : "rebased", { baseSha });
      return this.sync(this.settings.sync === "rebase" ? "rebase" : "merge");
    }
    if (this.syncResumes >= this.settings.maxSyncResumes) {
      await abort(worktree, pending);
      this.syncGivenUp = true;
      this.record(pending, "unresolved", { baseSha, files });
      logger.warn("Worker did not resolve its sync conflicts; the branch gates as it was", { task: this.input.taskId, files: files.join(", ") });
      await this.commitLeftovers();
      return undefined;
    }
    this.record(pending, "conflict", { baseSha, files });
    this.syncResumes++;
    const finish =
      pending === "merge"
        ? "then `git add` them and `git commit --no-edit` to finish the merge"
        : "then `git add` them and `git rebase --continue`, repeating until the rebase finishes";
    const message = [
      `Before your branch is handed off, Octoswarm brought the latest \`${base}\` into it (\`git ${pending}\`), and that conflicts in:`,
      files.map((file) => `- ${file}`).join("\n"),
      `Resolve every conflict so that both sides keep their intent (your change and what landed on \`${base}\`; do not simply take one side), make sure it still builds, ${finish}. Do not abort the ${pending}. Then say you are done again; the harness verifies it.`,
    ].join("\n\n");
    return { reason: "handoff_sync", message, round: this.syncResumes, max: this.settings.maxSyncResumes };
  }

  /** The worker resolved every file but left the merge or rebase open: finish it. Returns the files still conflicted. */
  private async finishIfResolved(pending: Pending): Promise<string[]> {
    const { worktree } = this.input;
    const files = await conflicted(worktree);
    if (files.length > 0) return files;
    try {
      if (pending === "merge") {
        await commitLeftovers(worktree, this.syncMessage);
        if (await inProgress(worktree)) await git(worktree, [...COMMIT_IDENTITY, "commit", "-q", "--no-edit"]);
      } else {
        await git(worktree, ["add", "-u"]);
        await git(worktree, [...COMMIT_IDENTITY, "-c", "core.editor=true", "rebase", "--continue"]);
      }
    } catch (error) {
      if (!(error instanceof GitError)) throw error;
    }
    return conflicted(worktree);
  }

  private async check(): Promise<HandoffResume | undefined> {
    const { taskId, worktree, base } = this.input;
    const round = this.checkResumes;
    const failed = await checkGates(this.context, this.settings.checks, { taskId, worktree, baseRef: base, env: this.context.gateEnv }, (checked) => this.recordCheck(checked, round));
    if (!failed) return undefined;
    const label = failed.name ?? failed.gate;
    const detail = failed.result.detail.slice(-DETAIL_LIMIT);
    if (this.checkResumes >= this.settings.maxCheckResumes) {
      this.failure = `handoff check "${label}" failed: ${detail}`;
      return undefined;
    }
    this.checkResumes++;
    const message = [
      `Before your branch is handed off, Octoswarm ran the check \`${label}\` in your worktree and it failed:`,
      "```",
      detail,
      "```",
      "Fix the cause (not the check), commit, and say you are done again; the harness runs the checks again.",
    ].join("\n");
    return { reason: "handoff_check", message, round: this.checkResumes, max: this.settings.maxCheckResumes };
  }

  private async commitLeftovers(): Promise<void> {
    const { worktree, taskId, agentId } = this.input;
    if ((await git(worktree, ["status", "--porcelain"])) === "") return;
    const leftovers = await commitLeftovers(worktree, `octoswarm: commit uncommitted work from ${taskId}`);
    if (leftovers.committed.length > 0 || leftovers.skipped.length > 0 || leftovers.truncated.length > 0) {
      this.context.log.append({ type: "leftovers_committed", taskId, agentId, files: leftovers.committed, skipped: leftovers.skipped, ...(leftovers.truncated.length > 0 ? { truncated: leftovers.truncated } : {}) });
    }
  }

  private record(mode: Pending, outcome: HandoffSyncOutcome, extra: { baseSha?: string; files?: string[]; detail?: string }): void {
    const { taskId, agentId, base } = this.input;
    this.context.log.append({
      type: "handoff_sync_result",
      taskId,
      agentId,
      mode,
      base,
      ...(extra.baseSha ? { baseSha: extra.baseSha } : {}),
      outcome,
      ...(extra.files ? { files: extra.files } : {}),
      round: this.syncResumes,
      ...(extra.detail ? { detail: extra.detail } : {}),
    });
  }

  private recordCheck(checked: CheckedGate, round: number): void {
    const { gate, result, tree, reused, skipped, name } = checked;
    this.context.log.append({
      type: "handoff_check_result",
      taskId: this.input.taskId,
      agentId: this.input.agentId,
      gate,
      ...(name ? { name } : {}),
      passed: result.passed,
      detail: result.detail.slice(-DETAIL_LIMIT),
      ...(tree ? { tree } : {}),
      ...(reused ? { reused } : {}),
      ...(skipped ? { skipped, reason: "paths" as const } : {}),
      round,
    });
  }
}

/** A merge or rebase stopped part-way in the worktree, if any. */
async function inProgress(worktree: string): Promise<Pending | undefined> {
  const exists = async (name: string): Promise<boolean> => existsSync(resolve(worktree, await git(worktree, ["rev-parse", "--git-path", name])));
  if ((await exists("rebase-merge")) || (await exists("rebase-apply"))) return "rebase";
  if (await exists("MERGE_HEAD")) return "merge";
  return undefined;
}

async function conflicted(worktree: string): Promise<string[]> {
  return (await git(worktree, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
}

async function abort(worktree: string, pending: Pending): Promise<void> {
  try {
    await git(worktree, [pending, "--abort"]);
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
  }
}
