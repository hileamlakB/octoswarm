/**
 * Merge batching (`merge.batch`). A branch that passed its per-branch gates (stage "branch") waits
 * here while `maxInFlight` batches or branches are in their gates. When one finishes, the waiting
 * branches are grouped into batches whose changed files are pairwise disjoint (`groupBatches`),
 * each batch is merged in order onto the integration branch's tip in a scratch checkout, and its
 * batch-stage gates run once on the combined tree. On a pass the integration branch fast-forwards to it, with a merge record per task.
 * On a failure the batch is bisected: the branches that pass together land, the culprits fail their
 * gate as they would alone. A batch of one, or a branch whose merge into the batch conflicts or
 * needs derived files regenerated, goes through its own gates and the usual merge, exactly as
 * without batching. Merges use the integration branch's merge: union and derived rules apply.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { changedFiles, git, headSha, mergeBranch } from "../git/git.js";
import { derivedChangedOnBothSides, resolveDerivedConflicts } from "../git/merge-rules.js";
import { logger } from "../log.js";
import { bisect } from "../merge/bisect.js";
import { groupBatches, type BatchCandidate } from "../merge/batch.js";
import type { RunContext } from "./context.js";
import { checkGates, gateStage, mergeChecks, type CheckedGate } from "./gating.js";

/** A branch that passed its per-branch gates, ready to merge into the integration branch. */
export interface BatchEntry extends BatchCandidate {
  agentId?: string;
  branch: string;
  branchSha: string;
  commits: number;
  message: string;
}

/**
 * How a waiting branch continues. alone: run its batch-stage gates in its own worktree and merge as
 * without batching. landed: on the integration branch with its batch, merge events logged. merge:
 * passed with its batch, but the integration branch moved before it landed, so merge it as usual
 * without gating it again. failed: it is a culprit of a failed batch.
 */
export type Verdict = { kind: "alone" } | { kind: "landed"; batch: string } | { kind: "merge"; batch: string } | { kind: "failed"; batch: string; failed: CheckedGate };

interface Waiting {
  entry: BatchEntry;
  resolve: (verdict: Verdict) => void;
}

interface Built {
  path: string;
  merged: { waiting: Waiting; sha: string; parent: string }[];
  dropped: { waiting: Waiting; files: string[] }[];
}

const OUTCOME_WINDOW = 50;

/**
 * Batch size for a batch-stage failure rate `q`, after Dorfman's group testing: about 1/sqrt(q)
 * branches, down to 1 once failures are common enough that bisecting costs more gate runs than
 * batching saves.
 */
export function batchSize(q: number, maxSize: number): number {
  if (q <= 0) return Math.max(1, maxSize);
  return Math.max(1, Math.min(maxSize, Math.floor(1 / Math.sqrt(q))));
}

const queues = new WeakMap<RunContext, MergeBatcher>();

/** The run's merge batcher. */
export function mergeBatcher(context: RunContext): MergeBatcher {
  let queue = queues.get(context);
  if (!queue) queues.set(context, (queue = new MergeBatcher(context)));
  return queue;
}

export class MergeBatcher {
  private waiting: Waiting[] = [];
  private inFlight = 0;
  private outcomes: boolean[] = [];
  private count = 0;
  private scheduled = false;
  private readonly stamp = Date.now().toString(36);

  constructor(private readonly context: RunContext) {
    context.stopController.signal.addEventListener("abort", () => this.flush(), { once: true });
  }

  get enabled(): boolean {
    const batch = this.context.config.merge?.batch;
    return Boolean(batch?.enabled) && (batch?.maxSize ?? 1) > 1;
  }

  /** Waits for a gate slot, then batches the branch with the others waiting. */
  submit(entry: BatchEntry): Promise<Verdict> {
    if (this.context.stopController.signal.aborted) return Promise.resolve(this.alone());
    return new Promise((resolve) => {
      this.waiting.push({ entry, resolve });
      this.schedule();
    });
  }

  /** A branch handed `alone` finished its batch-stage gates. */
  release(passed: boolean): void {
    this.inFlight--;
    this.record(passed);
    this.schedule();
  }

  /** The batch size aimed for now, from the recent batch-stage failure rate (starting from 10%). */
  target(): number {
    const fails = this.outcomes.filter((passed) => !passed).length;
    return batchSize((fails + 1) / (this.outcomes.length + 10), this.context.config.merge.batch.maxSize);
  }

  private record(passed: boolean): void {
    this.outcomes.push(passed);
    if (this.outcomes.length > OUTCOME_WINDOW) this.outcomes.shift();
  }

  private alone(): Verdict {
    this.inFlight++;
    return { kind: "alone" };
  }

  private flush(): void {
    for (const waiting of this.waiting.splice(0)) waiting.resolve(this.alone());
  }

  /** Branches arriving together are batched together: wait a tick before grouping. */
  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this.pump();
    });
  }

  private limit(): number {
    return this.context.config.merge.batch.maxInFlight ?? this.context.resources?.mergeCheckLimit() ?? Number.POSITIVE_INFINITY;
  }

  /** Starts the first batch the waiting branches form, in priority order, while under the limit. */
  private pump(): void {
    while (this.waiting.length > 0 && this.inFlight < this.limit()) {
      const order = this.context.state.priority;
      const rank = (waiting: Waiting) => {
        const index = order.indexOf(waiting.entry.taskId);
        return index >= 0 ? index : order.length;
      };
      const sorted = [...this.waiting].sort((a, b) => rank(a) - rank(b));
      const byTask = new Map(sorted.map((waiting) => [waiting.entry.taskId, waiting]));
      const [group = []] = groupBatches(
        sorted.map((waiting) => waiting.entry),
        this.target(),
      );
      const members = group.map((entry) => byTask.get(entry.taskId)!);
      this.waiting = this.waiting.filter((waiting) => !members.includes(waiting));
      if (members.length === 1) {
        members[0]!.resolve(this.alone());
        continue;
      }
      this.inFlight++;
      const unresolved = new Set(members);
      const settle = (waiting: Waiting, verdict: Verdict) => {
        unresolved.delete(waiting);
        waiting.resolve(verdict);
      };
      void this.run(members, settle)
        .catch((error: unknown) => {
          logger.warn("A merge batch failed to run; its branches go through their own gates", { error: error instanceof Error ? error.message : String(error) });
          for (const waiting of [...unresolved]) settle(waiting, this.alone());
        })
        .finally(() => {
          this.inFlight--;
          this.schedule();
        });
    }
  }

  private async run(members: Waiting[], settle: (waiting: Waiting, verdict: Verdict) => void): Promise<void> {
    const { context } = this;
    const id = `batch-${this.stamp}-${++this.count}`;
    const base = await headSha(context.integrationWorktree);
    const built = await this.build(id, base, members);
    let landed = false;
    try {
      for (const { waiting } of built.dropped) settle(waiting, this.alone());
      if (built.merged.length <= 1) {
        for (const { waiting } of built.merged) settle(waiting, this.alone());
        return;
      }
      const merged = built.merged.map((item) => item.waiting);
      const taskIds = merged.map((waiting) => waiting.entry.taskId);
      const files = await changedFiles(built.path, base, "HEAD");
      context.log.append({
        type: "merge_batch_started",
        batch: id,
        members: taskIds,
        baseSha: base,
        files: files.slice(0, 500),
        ...(built.dropped.length > 0 ? { dropped: built.dropped.map(({ waiting, files: conflict }) => ({ taskId: waiting.entry.taskId, files: conflict })) } : {}),
      });
      context.activity(`checking ${taskIds.length} branches together (${id})`);
      const failed = await this.gate(id, built.path, base, merged, true);
      this.record(!failed);
      if (!failed) {
        landed = true;
        await this.land(id, base, built, settle);
        return;
      }
      await this.remove(built.path);
      const failures: { members: Waiting[]; failed: CheckedGate }[] = [{ members: merged, failed }];
      let probe = 0;
      const { good, bad } = await bisect(merged, async (subset) => {
        const tried = await this.build(`${id}-${++probe}`, base, subset);
        try {
          if (tried.dropped.length > 0) throw new Error(`a merge into ${id} conflicted on a re-check`);
          const result = await this.gate(id, tried.path, base, subset, false);
          if (result) failures.push({ members: subset, failed: result });
          return !result;
        } finally {
          await this.remove(tried.path);
        }
      });
      for (const waiting of bad) {
        const failure = failures.findLast((item) => item.members.includes(waiting)) ?? failures[0]!;
        settle(waiting, { kind: "failed", batch: id, failed: failure.failed });
      }
      const culprits = bad.map((waiting) => waiting.entry.taskId);
      if (good.length === 0) {
        context.log.append({ type: "merge_batch_result", batch: id, outcome: "bisected", landed: [], culprits, failedGate: failed.gate, detail: failed.result.detail.slice(0, 2000) });
        return;
      }
      const rebuilt = await this.build(`${id}-good`, base, good);
      if (rebuilt.dropped.length > 0) throw new Error(`a merge into ${id} conflicted on a re-check`);
      landed = true;
      await this.land(id, base, rebuilt, settle, { culprits, failed });
    } finally {
      if (!landed) await this.remove(built.path);
    }
  }

  /** Runs the batch-stage gates once on a combined tree; logs each result for every branch in it when `all`, else for its first. */
  private async gate(id: string, path: string, base: string, members: Waiting[], all: boolean): Promise<CheckedGate | undefined> {
    const { context } = this;
    const taskIds = members.map((waiting) => waiting.entry.taskId);
    const checks = (await mergeChecks(context, taskIds[0]!, path, base)).filter((gate) => gateStage(gate) === "batch");
    const note = `\n\n(checked once on ${id}: ${taskIds.join(", ")})`;
    return checkGates(context, checks, { taskId: taskIds[0]!, worktree: path, baseRef: base, env: context.gateEnv }, ({ gate, result, tree, reused, skipped, name }) => {
      for (const taskId of all ? taskIds : taskIds.slice(0, 1)) {
        context.log.append({
          type: "gate_result",
          taskId,
          gate,
          passed: result.passed,
          detail: `${result.detail}${note}`,
          batch: id,
          ...(tree ? { tree } : {}),
          ...(reused ? { reused } : {}),
          ...(skipped ? { skipped, reason: "paths" as const } : {}),
          ...(name ? { name } : {}),
        });
      }
    });
  }

  /** Merges the branches in order onto `base` in a scratch checkout, the same merge the integration branch uses. */
  private async build(id: string, base: string, members: Waiting[]): Promise<Built> {
    const path = join(this.context.worktreeRoot(), "_batches", id);
    mkdirSync(dirname(path), { recursive: true });
    if (existsSync(path)) await this.remove(path);
    await git(this.context.root, ["worktree", "add", "--force", "--detach", path, base]);
    const built: Built = { path, merged: [], dropped: [] };
    const rules = this.context.config.merge.derived;
    const resolve = rules.length > 0 ? (files: string[]) => resolveDerivedConflicts(path, files, rules) : undefined;
    for (const waiting of members) {
      const parent = await headSha(path);
      const result = await mergeBranch(path, waiting.entry.branchSha, waiting.entry.message, resolve);
      if (result.status === "conflict") {
        built.dropped.push({ waiting, files: result.files });
        continue;
      }
      // Derived files both sides changed are regenerated by the single-branch merge; that branch merges alone.
      const derived = [...(result.resolved ?? []), ...(await derivedChangedOnBothSides(path, parent, waiting.entry.branchSha, rules))];
      if (derived.length > 0) {
        await git(path, ["reset", "-q", "--hard", parent]);
        built.dropped.push({ waiting, files: [...new Set(derived)] });
        continue;
      }
      built.merged.push({ waiting, sha: result.sha, parent });
    }
    return built;
  }

  /** Fast-forwards the integration branch to the batch, or hands its branches back to merge one by one if it moved. */
  private async land(id: string, base: string, built: Built, settle: (waiting: Waiting, verdict: Verdict) => void, bisected?: { culprits: string[]; failed: CheckedGate }): Promise<void> {
    const { context } = this;
    const landed = built.merged.map((item) => item.waiting.entry.taskId);
    const culprits = bisected?.culprits ?? [];
    const failure = bisected ? { failedGate: bisected.failed.gate, detail: bisected.failed.result.detail.slice(0, 2000) } : {};
    try {
      const moved = await context.serial.run(async () => {
        const integration = context.integrationWorktree;
        if ((await headSha(integration)) !== base) return true;
        await git(integration, ["merge", "--ff-only", "-q", await headSha(built.path)]);
        for (const { waiting, sha, parent } of built.merged) {
          const { entry } = waiting;
          const ids = { taskId: entry.taskId, agentId: entry.agentId, branch: entry.branch, branchSha: entry.branchSha, baseSha: parent, batch: id };
          const files = await changedFiles(integration, parent, sha);
          context.log.append({ type: "merge_started", ...ids, files });
          context.log.append({ type: "merge_succeeded", ...ids, sha, files, commits: entry.commits });
        }
        const sha = await headSha(integration);
        context.log.append({ type: "merge_batch_result", batch: id, outcome: bisected ? "bisected" : "landed", landed, culprits, sha, ...failure });
        return false;
      });
      if (moved) {
        context.log.append({ type: "merge_batch_result", batch: id, outcome: "requeued", landed: [], culprits, ...failure, detail: "the integration branch moved before the batch landed; its branches merge one by one" });
        for (const { waiting } of built.merged) settle(waiting, { kind: "merge", batch: id });
        return;
      }
      for (const { waiting } of built.merged) settle(waiting, { kind: "landed", batch: id });
    } finally {
      await this.remove(built.path);
    }
  }

  private async remove(path: string): Promise<void> {
    await git(this.context.root, ["worktree", "remove", "--force", path]).catch((error: unknown) => {
      logger.warn("Could not remove a merge batch checkout", { path, error: error instanceof Error ? error.message : String(error) });
    });
  }
}