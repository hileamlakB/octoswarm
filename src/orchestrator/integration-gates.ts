/**
 * Integration gates (`integrationGates`): the heavy checks that would slow every merge run on the
 * integration branch head instead, every N merges and/or M minutes and at completion. They run in a
 * worktree of their own, in the background, in a heavy-slot lane of their own (merge checks never
 * wait behind them). A failure is bisected over the integration branch's first-parent commits since
 * the last green one, and the first bad merge goes back to the planner (and, with `onFail: "revert"`,
 * is reverted).
 *
 * In "mergeInQueue" mode (`merge.mode`) the same scheduler promotes the merge queue: the integration
 * branch takes finished branches ungated, and these checks are its only tests. A pass promotes the
 * head (the new last green commit, landed on the branch the run started from); a failure is
 * reported to the planner with the merges since the last green commit (`merge.promote.onFail:
 * "report"`). Nothing is reverted: the queue keeps taking merges and the next promotion runs on
 * the usual schedule.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandGateConfig, IntegrationGatesConfig } from "../config/config.js";
import type { IntegrationCheckReason } from "../events/types.js";
import { selectAffected } from "../gates/affected.js";
import { checkedTree } from "../gates/gate.js";
import { changedFiles, git, GitError, headSha } from "../git/git.js";
import { logger } from "../log.js";
import { firstBad } from "../merge/bisect.js";
import { firstParentCommits } from "../merge/first-parent.js";
import type { RunContext } from "./context.js";
import { checkGates } from "./gating.js";
import { integrationCheckDue, msUntilTimeDue } from "./integration-schedule.js";
import type { LandResult } from "./landing.js";
import type { RedQueue } from "./red-queue.js";

export type { IntegrationCheckReason };

export interface IntegrationFailure {
  sha: string;
  gate: string;
  detail: string;
}

export interface IntegrationGatesHooks {
  /** Hands a failure (with its culprit) to the planner. */
  trigger(text: string): void;
  /** Called once after the check worktree is created (seeding dependencies). */
  prepare?(worktree: string): Promise<void>;
  now?(): number;
  /** Promotions: no task is running or merging (`merge.promote.onIdle`). */
  idle?(): boolean;
  /** Promotions: lands a green commit on the branch the run started from; unset when `land` is off. */
  land?(sha: string): Promise<LandResult>;
  /** Promotions: classifies red ones' failing tests and holds the queue for fixes (`merge.promote.redQueue`). */
  redQueue?: RedQueue;
}

/** "mergeInQueue": the checks promote the merge queue. */
export interface PromotionOptions {
  onIdle: boolean;
}

/** The checks' settings; promotions have no `onFail` of their own here (they always report). */
export type IntegrationChecksConfig = Omit<IntegrationGatesConfig, "onFail"> & Partial<Pick<IntegrationGatesConfig, "onFail">>;

/** Gate-runner task id for integration checks: their processes and slots are tagged with it. */
export const INTEGRATION_CHECK_ID = "_integration-check";

const DETAIL_LIMIT = 4000;
/** Merges a promotion report lists before summing up the rest. */
const REPORT_MERGES = 50;

export function gateName(gate: CommandGateConfig): string {
  return `command: ${gate.run}`;
}

interface Commit {
  sha: string;
  subject: string;
}

export class IntegrationGates {
  private job?: Promise<IntegrationFailure | undefined>;
  private timer?: NodeJS.Timeout;
  private readonly since: number;
  /** Culprits already handed back, so a still-failing head does not hand the same merge back again. */
  private readonly handedBack = new Set<string>();
  readonly worktree: string;

  constructor(
    private readonly context: RunContext,
    private readonly config: IntegrationChecksConfig,
    private readonly hooks: IntegrationGatesHooks,
    private readonly promotion?: PromotionOptions,
  ) {
    this.since = this.now();
    this.worktree = join(context.worktreeRoot(), INTEGRATION_CHECK_ID);
    const last = context.state.integrationGates.lastBisect;
    if (last?.culpritSha && last.action !== "none") this.handedBack.add(last.culpritSha);
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  get running(): boolean {
    return this.job !== undefined;
  }

  /** The checks promote a merge queue ("mergeInQueue"). */
  get promoting(): boolean {
    return this.promotion !== undefined;
  }

  /** Starts a periodic check when one is due; arms the timer for the next time threshold otherwise. */
  poke(): void {
    if (this.context.stopController.signal.aborted) return;
    const state = this.context.state.integrationGates;
    const lastCheckAt = state.lastCheck ? Date.parse(state.lastCheck.startedAt) : undefined;
    const input = {
      everyMerges: this.config.everyMerges,
      everyMinutes: this.config.everyMinutes,
      merges: state.merges,
      checkedMerges: state.lastCheck?.merges ?? 0,
      ...(lastCheckAt !== undefined && Number.isFinite(lastCheckAt) ? { lastCheckAt } : {}),
      since: this.since,
      now: this.now(),
      running: this.running,
    };
    const idle = this.promotion?.onIdle === true && !this.running && input.merges > input.checkedMerges && this.hooks.idle?.() === true;
    // While the queue holds for fixes, each merge is a fix: promote it at once.
    const held = this.promotion !== undefined && this.hooks.redQueue?.holding === true && !this.running && input.merges > input.checkedMerges;
    const due = integrationCheckDue(input) ?? (idle || held ? "idle" : undefined);
    if (due) {
      void this.start(due).catch((error: unknown) => logger.warn("Integration check failed to run", { error: error instanceof Error ? error.message : String(error) }));
      return;
    }
    this.arm(msUntilTimeDue(input));
  }

  private arm(ms: number | undefined): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (ms === undefined || this.context.stopController.signal.aborted) return;
    this.timer = setTimeout(() => this.poke(), Math.max(ms, 1_000));
    this.timer.unref();
  }

  /**
   * The completion check: waits for a running check, then checks the head unless it is already
   * green. Failures are bisected and handed back like periodic ones.
   */
  async check(): Promise<IntegrationFailure | undefined> {
    await this.settled();
    const head = await headSha(this.context.integrationWorktree);
    if (head === this.context.state.integrationGates.lastGreenSha) return undefined;
    return this.start("completion");
  }

  /** Resolves once no check runs. */
  async settled(): Promise<void> {
    while (this.job) await this.job.catch(() => undefined);
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private start(reason: IntegrationCheckReason): Promise<IntegrationFailure | undefined> {
    const job = this.run(reason).finally(() => {
      if (this.job === job) this.job = undefined;
      if (reason !== "completion") this.poke();
    });
    this.job = job;
    return job;
  }

  private async run(reason: IntegrationCheckReason, options: { bisect?: boolean } = {}): Promise<IntegrationFailure | undefined> {
    const { context } = this;
    // Read the head and the merge count together, between merges.
    const { sha, merges } = await context.serial.run(async () => ({ sha: await headSha(context.integrationWorktree), merges: context.state.integrationGates.merges }));
    await this.checkout(sha);
    const since = this.promotion ? (context.state.integrationGates.lastGreenSha ?? context.state.baseSha) : "";
    const gates = await this.gatesFor(since, sha);
    context.log.append({ type: "integration_gate_started", sha, merges, reason, gates: gates.map(gateName) });
    context.activity(`${this.promotion ? "promotion gates" : "integration gates"} on ${sha.slice(0, 10)} (${merges} ${merges === 1 ? "merge" : "merges"})`);
    const startedAt = this.now();
    const tree = await checkedTree(this.worktree);
    const failed = await this.runGates(gates, since);
    const reported = context.state.integrationGates.lastFailure;
    context.log.append({
      type: "integration_gate_result",
      sha,
      merges,
      reason,
      passed: !failed,
      ...(failed ? { gate: failed.gate, detail: failed.detail.slice(0, DETAIL_LIMIT) } : {}),
      durationMs: this.now() - startedAt,
      ...(tree ? { tree } : {}),
    });
    if (!failed) {
      if (this.promotion) {
        await this.promote(sha, merges);
        this.hooks.redQueue?.updateHold();
      }
      return undefined;
    }
    const failure = { sha, ...failed };
    if (context.stopController.signal.aborted) return failure;
    if (this.promotion) {
      if (reported?.sha !== failure.sha || reported.gate !== failure.gate) await this.report(failure, since, (await this.hooks.redQueue?.classify(sha, failed.detail)) ?? []);
      this.hooks.redQueue?.updateHold();
    } else if (options.bisect !== false) await this.handleFailure(failure);
    return failure;
  }

  /** The configured gates, plus (promotions) the tests `tests.affected` maps to the files changed since the last green commit. */
  private async gatesFor(since: string, sha: string): Promise<CommandGateConfig[]> {
    const affected = this.context.config.tests.affected;
    if (!this.promotion || affected.length === 0) return this.config.gates;
    const changed = await changedFiles(this.context.root, since, sha);
    return [...this.config.gates, ...selectAffected(affected, changed).gates];
  }

  private async runGates(gates: readonly CommandGateConfig[], since = ""): Promise<{ gate: string; detail: string } | undefined> {
    const failed = await checkGates(this.context, gates, { taskId: INTEGRATION_CHECK_ID, worktree: this.worktree, baseRef: "HEAD", env: this.context.gateEnv }, () => undefined, { lane: "integration", critical: this.promotion ? "promotion" : "integration", changedSince: since });
    return failed ? { gate: failed.gate, detail: failed.result.detail } : undefined;
  }

  /** The check worktree, detached at `sha`; untracked files go, ignored ones (dependencies) stay. */
  private async checkout(sha: string): Promise<void> {
    if (!existsSync(join(this.worktree, ".git"))) {
      await git(this.context.root, ["worktree", "add", "--detach", "--force", this.worktree, sha]);
      await this.hooks.prepare?.(this.worktree);
      return;
    }
    await git(this.worktree, ["cherry-pick", "--abort"]).catch(() => undefined);
    await git(this.worktree, ["checkout", "--detach", "--force", sha]);
    await git(this.worktree, ["clean", "-fdq"]);
  }

  /** A passing promotion: the head is the new last green commit, and lands on the base branch. */
  private async promote(sha: string, merges: number): Promise<void> {
    const landing: LandResult = this.hooks.land ? await this.hooks.land(sha) : { landed: false, detail: "land is off" };
    this.context.log.append({
      type: "promoted",
      sha,
      merges,
      landed: landing.landed,
      ...(landing.branch ? { branch: landing.branch } : {}),
      ...(landing.fromSha ? { fromSha: landing.fromSha } : {}),
      ...(landing.detail ? { detail: landing.detail } : {}),
    });
    this.context.activity(`promoted ${sha.slice(0, 10)}${landing.landed && landing.branch ? ` to ${landing.branch}` : ""}`);
  }

  /** Bisects the failure to the first bad first-parent commit and hands it back. */
  private async handleFailure(failure: IntegrationFailure): Promise<void> {
    const { context } = this;
    const state = context.state.integrationGates;
    const lastGreen = state.lastGreenSha;
    const gate = this.config.gates.find((candidate) => gateName(candidate) === failure.gate);
    const base = { testedSha: failure.sha, ...(lastGreen ? { lastGreenSha: lastGreen } : {}), gate: failure.gate };
    let tests = 0;
    const passes = async (sha: string): Promise<boolean> => {
      tests++;
      await this.checkout(sha);
      return (await this.runGates(gate ? [gate] : this.config.gates)) === undefined;
    };

    let commits: { sha: string; subject: string }[] = [];
    let culprit: { sha: string; subject: string } | undefined;
    let note = "";
    try {
      const from = lastGreen ?? context.state.baseSha;
      commits = await firstParentCommits(context.root, from, failure.sha);
      const known = [...this.handedBack].find((sha) => commits.some((commit) => commit.sha === sha));
      if (known && state.lastBisect?.gate === failure.gate) {
        context.log.append({ type: "integration_bisect_result", ...base, culpritSha: known, ...this.taskOf(known), candidates: commits.length, tests: 0, detail: "still failing; this merge was handed back already", action: "none" });
        return;
      }
      if (!lastGreen && !(await passes(from))) note = "it fails on the run's base commit too, so no merge of this run is the cause";
      else if (commits.length === 0) note = "no commits since the last green one: the gate may be flaky";
      else {
        const found = await firstBad(commits, (commit) => passes(commit.sha));
        culprit = found ? commits[found.index] : undefined;
      }
    } catch (error) {
      note = `bisect could not run: ${error instanceof Error ? error.message : String(error)}`;
    }

    const detail = failure.detail.slice(0, DETAIL_LIMIT);
    if (!culprit) {
      context.log.append({ type: "integration_bisect_result", ...base, candidates: commits.length, tests, detail: note, action: "none" });
      this.hooks.trigger(
        `Integration gate "${failure.gate}" failed on the integration branch at ${failure.sha.slice(0, 10)}; ${note}.\n\n${detail}\n\nAdd a task that makes it pass before more work builds on it.`,
      );
      return;
    }

    const owner = this.taskOf(culprit.sha);
    const task = owner.culpritTaskId ? context.state.tasks[owner.culpritTaskId] : undefined;
    const who = task ? `task ${task.spec.id} ("${task.spec.title}")` : `commit "${culprit.subject}"`;
    const revertSha = this.config.onFail === "revert" ? await this.revert(culprit.sha) : undefined;
    this.handedBack.add(culprit.sha);
    const action = revertSha ? "revert" : "fix";
    context.log.append({ type: "integration_bisect_result", ...base, culpritSha: culprit.sha, ...owner, candidates: commits.length, tests, detail: `first bad merge: ${culprit.subject}`, action, ...(revertSha ? { revertSha } : {}) });
    logger.warn("Integration gate failed; bisected to a merge", { gate: failure.gate, culprit: culprit.sha.slice(0, 10), task: owner.culpritTaskId, action });
    const reverted = revertSha
      ? `That merge was reverted on the integration branch (${revertSha.slice(0, 10)}). Add a task that redoes ${task ? task.spec.id : "that work"} so this gate passes.`
      : `${this.config.onFail === "revert" ? "Reverting it conflicted, so it stays. " : ""}Add a task that fixes it${task ? ` (${task.spec.id} owned this work)` : ""} before more work builds on it.`;
    this.hooks.trigger(
      `Integration gate "${failure.gate}" failed on the integration branch at ${failure.sha.slice(0, 10)}. Bisected over ${commits.length} merge(s) since the last green commit${lastGreen ? ` ${lastGreen.slice(0, 10)}` : ""}: the first bad one is ${culprit.sha.slice(0, 10)}, from ${who}.\n\nGate output:\n${detail}\n\n${reverted}`,
    );
    if (revertSha) await this.run("merges", { bisect: false });
  }

  /**
   * A failed promotion: one message to the planner with the gate output and the merges since the
   * last green commit. The base branch stays at the last green commit and nothing is reverted.
   */
  private async report(failure: IntegrationFailure, from: string, classified: readonly string[] = []): Promise<void> {
    const { context } = this;
    const lastGreen = context.state.integrationGates.lastGreenSha;
    let merges: string[];
    try {
      merges = (await firstParentCommits(context.root, from, failure.sha)).map((commit) => `- ${this.describeMerge(commit)}`);
    } catch (error) {
      merges = [`- (could not list them: ${error instanceof Error ? error.message : String(error)})`];
    }
    const listed = merges.length > REPORT_MERGES ? [...merges.slice(0, REPORT_MERGES), `- and ${merges.length - REPORT_MERGES} more`] : merges;
    const green = lastGreen ? `the last green commit ${lastGreen.slice(0, 10)}` : `the run's base commit ${from.slice(0, 10)} (no green promotion yet)`;
    logger.warn("Promotion failed; reported to the planner", { gate: failure.gate, head: failure.sha.slice(0, 10), lastGreen: lastGreen?.slice(0, 10), merges: merges.length });
    this.hooks.trigger(
      [
        `Promotion gate "${failure.gate}" failed on the integration branch (the merge queue) at ${failure.sha.slice(0, 10)}. Nothing was promoted or reverted: the base branch stays at ${green}, and the queue keeps taking merges.`,
        `Merged since ${lastGreen ? "the last green commit" : "the run's base commit"} (${merges.length}):\n${listed.join("\n") || "- none"}`,
        `Gate output:\n${failure.detail.slice(0, DETAIL_LIMIT)}`,
        ...classified,
        "Add tasks that make this gate pass on the queue; the merges above are where the failure came from. The next promotion runs on the usual schedule.",
      ].join("\n\n"),
    );
  }

  /** "abc1234567 task two ("Build two"), branch octoswarm/r1/two" for a queue commit. */
  private describeMerge(commit: Commit): string {
    const { state } = this.context;
    const record = state.merges.find((merge) => merge.sha === commit.sha && merge.status === "merged");
    const taskId = record?.taskId ?? this.taskOf(commit).culpritTaskId;
    const title = taskId ? state.tasks[taskId]?.spec.title : undefined;
    const who = taskId ? `task ${taskId}${title ? ` ("${title}")` : ""}` : `"${commit.subject}"`;
    return `${commit.sha.slice(0, 10)} ${who}${record?.branch ? `, branch ${record.branch}` : ""}`;
  }

  private taskOf(commit: string | Commit): { culpritTaskId?: string } {
    const { state } = this.context;
    const sha = typeof commit === "string" ? commit : commit.sha;
    const id = state.taskOrder.find((taskId) => state.tasks[taskId]?.mergeSha === sha) ?? (typeof commit === "string" ? undefined : /^octoswarm: merge (\S+) - /.exec(commit.subject)?.[1]);
    return id && state.tasks[id] ? { culpritTaskId: id } : {};
  }

  /** Reverts `sha` on the integration branch between merges; undefined (nothing changed) when it conflicts. */
  private async revert(sha: string): Promise<string | undefined> {
    const target = this.context.integrationWorktree;
    return this.context.serial.run(async () => {
      try {
        const parents = (await git(target, ["rev-list", "--parents", "-n", "1", sha])).split(" ").length - 1;
        await git(target, ["revert", "--no-edit", ...(parents > 1 ? ["-m", "1"] : []), sha]);
        return await headSha(target);
      } catch (error) {
        if (!(error instanceof GitError)) throw error;
        logger.warn("Could not revert the culprit merge; handing it back to fix instead", { sha, error: error.message.slice(0, 300) });
        await git(target, ["revert", "--abort"]).catch(() => undefined);
        return undefined;
      }
    });
  }
}
