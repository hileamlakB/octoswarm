/**
 * What a red promotion of the merge queue ("mergeInQueue") sets off (`merge.promote.redQueue`):
 *
 * - Classification: each failing test is rerun on the last green commit (only the failing tests,
 *   with the project's `rerun` command), telling regressions (pass there) from failures that were
 *   already there (fail there too) and tests that are new (their file is not there). Verdicts are
 *   cached per green commit and go into the planner's report.
 * - Owned fixes: after the planning pass that read the report, every failing test no live task
 *   names (in `fixes`, its tests or its text) gets a fix task from the orchestrator, first in line.
 * - Fix-first: after `holdAfterFailures` red promotions in a row, or once the base branch has not
 *   moved for `holdAfterMinutes` while merges wait, merges of work that fixes nothing wait (agents
 *   keep working) until a promotion is green; fix tasks merge, and each merge is promoted at once.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { FILES_PLACEHOLDER, mergeInQueue, TESTS_PLACEHOLDER, type RedQueueConfig } from "../config/config.js";
import type { ClassifiedTest, FailingTestVerdict, TaskSpec } from "../events/types.js";
import { git } from "../git/git.js";
import { logger } from "../log.js";
import type { MergeRecord, RunState, TaskNode } from "../state/run-state.js";
import type { RunContext } from "./context.js";
import { checkGates } from "./gating.js";

export const RED_QUEUE_CHECK_ID = "_red-queue-check";
/** `TaskSpec.reason` of the fix tasks the orchestrator adds. */
export const FIX_TASK_REASON = "added by the orchestrator: a failing test of a red promotion that no task named";
/** Fix tasks added per failing test before it is left to the planner. */
const FIX_TASKS_PER_TEST = 3;
const SUSPECTS_SHOWN = 8;
const OUTPUT_SHOWN = 2500;

/** Common runner formats: `path/file.ext::name` (pytest, GUT, ...), `FAIL path/file.ext` (jest, vitest), `--- FAIL: TestName` (go). */
const TEST_ID_PATTERNS = [
  /(?:^|[\s"'`([,;])((?:[\w.@+-]+\/)*[\w.@+-]+\.\w+::[\w\][.:<>@+-]*[\w\]>])/gm,
  /^\s*(?:FAIL|FAILED|✗|×)\s+((?:[\w.@+-]+\/)+[\w.@+-]+\.\w+)(?=\s|$)/gm,
  /^\s*--- FAIL: ([\w/]+)/gm,
];

/** Failing test ids in a gate's output, in order, without duplicates: `custom` (one capture group) or the common formats. */
export function extractFailingTests(output: string, custom?: string): string[] {
  // eslint-disable-next-line no-control-regex
  const plain = output.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  const patterns = custom ? [new RegExp(custom, "gm")] : TEST_ID_PATTERNS;
  const found: string[] = [];
  for (const pattern of patterns) {
    for (const match of plain.matchAll(pattern)) {
      const id = match[1]?.trim();
      if (id && !found.includes(id)) found.push(id);
    }
  }
  return found;
}

/** The file a test id lives in ("tests/a.gd::test_x" → "tests/a.gd"); undefined for ids without one (go test names). */
export function testFile(id: string): string | undefined {
  const file = id.split("::")[0]!;
  return /\.\w+$/.test(file) && !/\s/.test(file) ? file : undefined;
}

export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`;
}

/** The rerun command for `tests`: `{tests}` and `{files}` become them, shell-quoted and space-separated. */
export function rerunCommand(template: string, tests: readonly string[]): string {
  const files = [...new Set(tests.map((id) => testFile(id)).filter((file): file is string => file !== undefined))];
  return template.replaceAll(TESTS_PLACEHOLDER, tests.map(shellQuote).join(" ")).replaceAll(FILES_PLACEHOLDER, files.map(shellQuote).join(" "));
}

export interface RerunResult {
  passed: boolean;
  /** The whole output. */
  output: string;
}

/** How tests are rerun on a commit; injected so classification can be tested without a gate. */
export interface Rerunner {
  /** Runs the rerun command for `tests` on `sha`. */
  run(sha: string, tests: readonly string[]): Promise<RerunResult>;
  /** Whether `file` exists at `sha`. */
  exists(sha: string, file: string): Promise<boolean>;
}

/**
 * Verdicts for `tests` on `against`: "new" when the test's file is not there, "regression" when it
 * passes there, "pre-existing" when it fails there too, "unknown" when the output does not say.
 * `cache` (by `against` and id) is read and filled.
 */
export async function classifyTests(tests: readonly string[], against: string, rerunner: Rerunner, options: { pattern?: string; cache: Map<string, FailingTestVerdict> }): Promise<{ tests: ClassifiedTest[]; cached: number }> {
  const verdicts = new Map<string, FailingTestVerdict>();
  let cached = 0;
  for (const id of tests) {
    const hit = options.cache.get(cacheKey(against, id));
    if (hit && hit !== "unknown") {
      verdicts.set(id, hit);
      cached++;
    }
  }
  const missing = new Set<string>();
  for (const id of tests) {
    if (verdicts.has(id)) continue;
    const file = testFile(id);
    if (file && !missing.has(file) && !(await rerunner.exists(against, file))) missing.add(file);
    if (file && missing.has(file)) verdicts.set(id, "new");
  }
  const rerun = tests.filter((id) => !verdicts.has(id));
  if (rerun.length > 0) {
    const result = await rerunner.run(against, rerun);
    const failing = new Set(result.passed ? [] : extractFailingTests(result.output, options.pattern));
    for (const id of rerun) {
      if (result.passed) verdicts.set(id, "regression");
      else if (failing.size > 0) verdicts.set(id, failing.has(id) ? "pre-existing" : "regression");
      else verdicts.set(id, rerun.length === 1 ? "pre-existing" : "unknown");
    }
  }
  for (const [id, verdict] of verdicts) options.cache.set(cacheKey(against, id), verdict);
  return { tests: tests.map((id) => ({ id, verdict: verdicts.get(id) ?? "unknown" })), cached };
}

function cacheKey(against: string, id: string): string {
  return `${against}\0${id}`;
}

/** Name tokens of a test file: "tests/unit/test_mission_data.gd" → stem "mission_data", tokens ["mission", "data"]. */
function testStem(file: string): { stem: string; tokens: string[] } {
  const stem = basename(file)
    .replace(/\.[^.]+$/, "")
    .replace(/[._-]?(?:test|spec)s?$/i, "")
    .replace(/^(?:test|spec)s?[._-]?/i, "")
    .toLowerCase();
  return { stem, tokens: stem.split(/[^a-z0-9]+/).filter((token) => token.length >= 4) };
}

/** Merges since the last green commit whose files look related to the test: the test file itself, or its name in their paths. */
export function suspectMerges(testId: string, merges: readonly MergeRecord[]): { merge: MergeRecord; files: string[] }[] {
  const file = testFile(testId);
  const name = testId.includes("::") ? testId.split("::").at(-1)!.toLowerCase() : testId.toLowerCase();
  const { stem, tokens } = file ? testStem(file) : { stem: "", tokens: name.split(/[^a-z0-9]+/).filter((token) => token.length >= 4) };
  const related = (path: string): boolean => {
    const lower = path.toLowerCase();
    if (file && path === file) return true;
    if (stem.length >= 4 && lower.includes(stem)) return true;
    return tokens.length > 1 && tokens.every((token) => lower.includes(token));
  };
  return merges
    .map((merge) => ({ merge, files: merge.files.filter(related) }))
    .filter((item) => item.files.length > 0)
    .sort((a, b) => b.files.length - a.files.length);
}

/** Text a task is known by: what it fixes, its tests, title, objective, notes and definition of done. */
function taskText(spec: TaskSpec): string {
  return [spec.title, spec.objective, spec.notes ?? "", ...(spec.tests ?? []), ...spec.definitionOfDone, ...(spec.fixes ?? [])].join("\n");
}

/** Whether a task names the test: in `fixes`, or the id (or, for long ids, its test name) in its text. */
export function namesTest(spec: TaskSpec, testId: string): boolean {
  if (spec.fixes?.includes(testId)) return true;
  const text = taskText(spec);
  if (text.includes(testId)) return true;
  const name = testId.includes("::") ? testId.split("::").at(-1)! : "";
  return name.length >= 12 && text.includes(name);
}

/** Live: may still merge (not failed or cancelled; done only after the failure). */
export function live(task: TaskNode, since: string): boolean {
  if (task.status === "failed" || task.status === "cancelled") return false;
  if (task.status === "done") return (task.finishedAt ?? "") >= since;
  return true;
}

/** The failing tests of the latest red promotion, with their verdicts when classified. */
export function currentFailures(state: RunState, extra?: { sha: string; tests: string[] }, pattern?: string): { sha: string; at: string; tests: ClassifiedTest[] } | undefined {
  const gates = state.integrationGates;
  const failure = gates.lastFailure;
  if (!failure) return undefined;
  const check = gates.checks.findLast((item) => item.sha === failure.sha && item.passed === false);
  const classified = check?.classified?.tests;
  if (classified && classified.length > 0) return { sha: failure.sha, at: failure.at, tests: classified };
  const ids = extra?.sha === failure.sha ? extra.tests : extractFailingTests(check?.detail ?? "", pattern);
  return ids.length > 0 ? { sha: failure.sha, at: failure.at, tests: ids.map((id) => ({ id, verdict: "unknown" as const })) } : undefined;
}

/** Whether a finished task's merge goes ahead while the queue holds for fixes. */
export function bypassesHold(state: RunState, taskId: string, failing: readonly string[]): boolean {
  const task = state.tasks[taskId];
  if (!task) return true;
  if ((task.spec.fixes?.length ?? 0) > 0 || task.spec.reason === FIX_TASK_REASON) return true;
  if (Object.values(state.integrationGates.fixTasks ?? {}).includes(taskId)) return true;
  return failing.some((id) => namesTest(task.spec, id));
}

const VERDICT_TEXT: Record<FailingTestVerdict, string> = {
  regression: "regression: passes on the last green commit",
  "pre-existing": "fails on the last green commit too (flaky, or broken by the environment)",
  new: "new: its file is not on the last green commit",
  unknown: "not classified",
};

export interface RedQueueHooks {
  trigger(text: string): void;
  /** Wakes whatever waits on the hold and the promotion schedule. */
  changed(): void;
  /** The worker profile fix tasks run as. */
  fixProfile(): Pick<TaskSpec, "profile" | "backend" | "model">;
  /** Seeds dependencies into the rerun worktree, once. */
  prepare?(worktree: string): Promise<void>;
  now?(): number;
}

export class RedQueue {
  private readonly cache = new Map<string, FailingTestVerdict>();
  /** The full failing-test list of the latest red head (state keeps only the output's end). */
  private latest?: { sha: string; tests: string[] };
  /** The red head reported to the planner and not yet answered, and when. */
  private pendingFix?: { sha: string; reportedAt: number };
  private waiters: (() => void)[] = [];
  private readonly worktree: string;

  constructor(
    private readonly context: RunContext,
    readonly config: RedQueueConfig,
    private readonly hooks: RedQueueHooks,
    private readonly rerunner: Rerunner = new GateRerunner(context, config, hooks),
  ) {
    this.worktree = join(context.worktreeRoot(), RED_QUEUE_CHECK_ID);
    for (const check of context.state.integrationGates.checks) {
      for (const test of check.classified?.tests ?? []) this.cache.set(cacheKey(check.classified!.against, test.id), test.verdict);
    }
  }

  get enabled(): boolean {
    return this.config.enabled && mergeInQueue(this.context.config);
  }

  private now(): number {
    return this.hooks.now?.() ?? Date.now();
  }

  /**
   * A red promotion of `sha`, about to be reported: classifies its failing tests and returns the
   * report's sections (failing tests with verdicts and suspect merges, and what the planner must do).
   */
  async classify(sha: string, detail: string): Promise<string[]> {
    if (!this.enabled) return [];
    const { context, config } = this;
    const ids = extractFailingTests(detail, config.failingTests);
    this.latest = { sha, tests: ids };
    this.pendingFix = { sha, reportedAt: this.now() };
    const gates = context.state.integrationGates;
    const against = gates.lastGreenSha ?? context.state.baseSha;
    let tests: ClassifiedTest[] = ids.map((id) => ({ id, verdict: "unknown" }));
    let skipped: string | undefined;
    let cached: number | undefined;
    const startedAt = this.now();
    if (ids.length === 0) skipped = "no failing test ids found in the gate output";
    else if (!config.rerun) skipped = "no merge.promote.redQueue.rerun command";
    else {
      const chosen = ids.slice(0, config.maxTests);
      try {
        const result = await classifyTests(chosen, against, this.rerunner, { ...(config.failingTests ? { pattern: config.failingTests } : {}), cache: this.cache });
        tests = [...result.tests, ...ids.slice(config.maxTests).map((id) => ({ id, verdict: "unknown" as const }))];
        cached = result.cached;
        if (ids.length > chosen.length) skipped = `only the first ${chosen.length} of ${ids.length} failing tests were rerun (maxTests)`;
      } catch (error) {
        skipped = `rerunning failed: ${error instanceof Error ? error.message : String(error)}`;
        logger.warn("Could not classify a red promotion's failing tests", { sha: sha.slice(0, 10), error: skipped });
      }
    }
    context.log.append({ type: "promotion_classified", sha, against, tests, ...(skipped ? { skipped } : {}), ...(cached ? { cached } : {}), durationMs: this.now() - startedAt });
    return this.reportSections(tests, against, skipped);
  }

  private reportSections(tests: readonly ClassifiedTest[], against: string, skipped: string | undefined): string[] {
    if (tests.length === 0) return [];
    const merges = this.untestedMerges();
    const lines = tests.map((test) => {
      const suspects = suspectMerges(test.id, merges).slice(0, 3);
      const named = suspects.length > 0 ? `; suspect merges: ${suspects.map(({ merge, files }) => `${merge.taskId} (${files.slice(0, 2).join(", ")})`).join(", ")}` : "";
      return `- ${test.id}: ${VERDICT_TEXT[test.verdict]}${named}`;
    });
    const sections = [`Failing tests (${tests.length}), rerun on ${against.slice(0, 10)}${skipped ? ` (${skipped})` : ""}:\n${lines.join("\n")}`];
    const auto = this.config.autoFix ? " Any failing test that no task names after this pass gets a fix task from the orchestrator." : "";
    sections.push(`Every failing test needs a task that names it: put its id in the task's "fixes" list (or add it to an existing task's objective).${auto} While promotions stay red, merges of tasks that fix nothing wait; fix tasks merge first.`);
    return sections;
  }

  /** Merges into the integration branch since the last green commit. */
  private untestedMerges(): MergeRecord[] {
    const gates = this.context.state.integrationGates;
    return this.context.state.merges.filter((merge) => merge.status === "merged" && !merge.into && (merge.ordinal ?? 0) > gates.lastGreenMerges);
  }

  /** The failing test ids of the latest red promotion. */
  failing(): string[] {
    return (currentFailures(this.context.state, this.latest, this.config.failingTests)?.tests ?? []).map((test) => test.id);
  }

  /** A planning pass finished: when it read the red report, failing tests it left unowned get fix tasks. */
  afterPlanning(trigger: string): void {
    const pending = this.pendingFix;
    if (!pending || !trigger.includes(pending.sha.slice(0, 10))) return;
    this.addFixTasks("unowned after the planning pass that read the report");
  }

  /** Timer: fix tasks for a red head no planning pass answered within `autoFixAfterMinutes`; hold start and end. */
  tick(): void {
    if (!this.enabled) return;
    const pending = this.pendingFix;
    if (pending && this.now() - pending.reportedAt >= this.config.autoFixAfterMinutes * 60_000) this.addFixTasks(`no planning pass answered within ${this.config.autoFixAfterMinutes} min`);
    this.updateHold();
  }

  private addFixTasks(reason: string): void {
    const { context, config } = this;
    const pending = this.pendingFix;
    this.pendingFix = undefined;
    if (!config.autoFix || !pending) return;
    const current = currentFailures(context.state, this.latest, config.failingTests);
    if (!current || current.sha !== pending.sha) return;
    const { state } = context;
    const tasks = state.taskOrder.map((id) => state.tasks[id]!).filter((task) => live(task, current.at));
    const unowned = current.tests.filter((test) => !tasks.some((task) => namesTest(task.spec, test.id)) && this.fixTaskCount(test.id) < FIX_TASKS_PER_TEST);
    if (unowned.length === 0) return;
    const byFile = new Map<string, ClassifiedTest[]>();
    for (const test of unowned) {
      const key = testFile(test.id) ?? test.id;
      byFile.set(key, [...(byFile.get(key) ?? []), test]);
    }
    for (const [file, group] of byFile) {
      const task = this.fixTask(file, group, current.sha);
      context.log.append({ type: "fix_task_created", task, tests: group.map((test) => test.id), sha: current.sha, reason });
      logger.warn("Added a fix task for failing tests no task named", { task: task.id, tests: group.length, sha: current.sha.slice(0, 10) });
    }
    this.hooks.changed();
  }

  private fixTaskCount(testId: string): number {
    return this.context.state.taskOrder.filter((id) => this.context.state.tasks[id]?.spec.reason === FIX_TASK_REASON && this.context.state.tasks[id]?.spec.fixes?.includes(testId)).length;
  }

  private fixTask(file: string, tests: readonly ClassifiedTest[], sha: string): TaskSpec {
    const { state } = this.context;
    const check = state.integrationGates.checks.findLast((item) => item.sha === sha && item.passed === false);
    const suspects = new Map<string, string[]>();
    for (const test of tests) for (const { merge, files } of suspectMerges(test.id, this.untestedMerges())) suspects.set(merge.taskId, [...new Set([...(suspects.get(merge.taskId) ?? []), ...files])]);
    const suspectLines = [...suspects].slice(0, SUSPECTS_SHOWN).map(([taskId, files]) => `- ${taskId}: ${files.slice(0, 4).join(", ")}${files.length > 4 ? `, and ${files.length - 4} more` : ""}`);
    const output = check?.detail ? check.detail.slice(-OUTPUT_SHOWN) : "";
    const what = tests.length === 1 ? "test" : `${tests.length} tests`;
    return {
      id: this.fixTaskId(file),
      title: `Fix failing ${what} in ${basename(file)}`,
      objective: [
        `The merge queue's promotion gate${check?.gate ? ` "${check.gate}"` : ""} fails at ${sha.slice(0, 10)} on these tests, and nothing is promoted until they pass:`,
        tests.map((test) => `- ${test.id} (${VERDICT_TEXT[test.verdict]})`).join("\n"),
        suspectLines.length > 0 ? `Merges since the last green commit that touched related files (start here):\n${suspectLines.join("\n")}` : "No merge since the last green commit touched files named like the test; look at what the test exercises.",
        output ? `End of the gate output:\n${output}` : "",
        "Find the cause and fix it: in the code, or in the test when the test is wrong (say why in the handoff). Run the listed tests to show they pass.",
      ]
        .filter(Boolean)
        .join("\n\n"),
      ownedPaths: [],
      dependsOn: [],
      tests: [],
      fixes: tests.map((test) => test.id),
      definitionOfDone: ["Each listed test passes on this branch: run it and quote the result.", "Tests that passed before still pass.", "The fix is committed."],
      budget: {},
      ...this.hooks.fixProfile(),
      reason: FIX_TASK_REASON,
      revision: state.planRevision,
    };
  }

  private fixTaskId(file: string): string {
    const slug = testStem(file).stem.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 36).replace(/-+$/, "") || "test";
    const base = `fix-${slug}`;
    let id = base;
    for (let n = 2; this.context.state.tasks[id]; n++) id = `${base}-${n}`;
    return id;
  }

  /** Why the queue should hold for fixes now, or undefined. */
  holdReason(): string | undefined {
    if (!this.enabled) return undefined;
    const { state } = this.context;
    const gates = state.integrationGates;
    const { holdAfterFailures, holdAfterMinutes } = this.config;
    if (holdAfterFailures > 0 && gates.failedInRow >= holdAfterFailures) return `${gates.failedInRow} red promotions in a row`;
    const untested = gates.merges - gates.lastGreenMerges;
    if (holdAfterMinutes > 0 && untested > 0 && gates.failedInRow > 0) {
      const minutes = this.greenAgeMinutes();
      if (minutes >= holdAfterMinutes) return `the base branch has not moved for ${Math.round(minutes)} min with ${untested} untested merge(s) waiting`;
    }
    return undefined;
  }

  private greenAgeMinutes(): number {
    const { state } = this.context;
    const gates = state.integrationGates;
    const since = gates.promoted?.at ?? gates.lastGreenAt ?? state.startedAt;
    return Math.max(0, (this.now() - Date.parse(since)) / 60_000);
  }

  /** Starts or ends the hold; called after every promotion result and on the timer. */
  updateHold(): void {
    const { context } = this;
    const gates = context.state.integrationGates;
    const reason = this.holdReason();
    if (reason && !gates.hold) {
      context.log.append({ type: "queue_hold_started", reason, failedInRow: gates.failedInRow, greenAgeMinutes: Math.round(this.greenAgeMinutes()), untested: gates.merges - gates.lastGreenMerges });
      logger.warn("Merge queue holds for fixes", { reason });
      this.hooks.trigger(
        `The merge queue now holds for fixes (${reason}): finished tasks that fix none of the failing tests wait to merge until a promotion is green; agents keep working. Tasks that name a failing test (in "fixes" or their objective) and the orchestrator's fix tasks merge, and each merge is promoted at once. Failing tests: ${this.failing().join(", ") || "see the last promotion report"}.`,
      );
      this.hooks.changed();
    } else if (!reason && gates.hold) this.endHold(gates.failedInRow === 0 ? "a promotion is green" : "the hold settings no longer apply");
  }

  private endHold(reason: string): void {
    const gates = this.context.state.integrationGates;
    const hold = gates.hold;
    if (!hold) return;
    this.context.log.append({ type: "queue_hold_ended", reason, heldMs: Math.max(0, this.now() - Date.parse(hold.since)), released: hold.held.length });
    logger.info("Merge queue hold ended", { reason, released: hold.held.length });
    const waiters = this.waiters;
    this.waiters = [];
    for (const wake of waiters) wake();
    this.hooks.changed();
  }

  /** The hold is on: every new merge is promoted at once. */
  get holding(): boolean {
    return this.context.state.integrationGates.hold !== undefined;
  }

  /** Waits while the queue holds for fixes and this task fixes none of the failing tests. */
  async waitToMerge(taskId: string): Promise<void> {
    if (!this.holding) return;
    if (bypassesHold(this.context.state, taskId, this.failing())) return;
    const signal = this.context.stopController.signal;
    this.context.log.append({ type: "merge_held", taskId, reason: this.context.state.integrationGates.hold!.reason });
    this.context.activity(`${taskId} waits to merge: the queue holds for fixes`);
    while (this.holding && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener("abort", done);
          resolve();
        };
        this.waiters.push(done);
        signal.addEventListener("abort", done, { once: true });
      });
    }
  }
}

/** Reruns tests through the gate runner (heavy slots, timeouts, kill retries) in a worktree of its own, keeping the whole output. */
class GateRerunner implements Rerunner {
  private readonly worktree: string;

  constructor(
    private readonly context: RunContext,
    private readonly config: RedQueueConfig,
    private readonly hooks: Pick<RedQueueHooks, "prepare">,
  ) {
    this.worktree = join(context.worktreeRoot(), RED_QUEUE_CHECK_ID);
  }

  async exists(sha: string, file: string): Promise<boolean> {
    return git(this.context.root, ["cat-file", "-e", `${sha}:${file}`]).then(
      () => true,
      () => false,
    );
  }

  async run(sha: string, tests: readonly string[]): Promise<RerunResult> {
    const { context } = this;
    if (!existsSync(join(this.worktree, ".git"))) {
      await git(context.root, ["worktree", "add", "--detach", "--force", this.worktree, sha]);
      await this.hooks.prepare?.(this.worktree);
    } else {
      await git(this.worktree, ["checkout", "--detach", "--force", sha]);
      await git(this.worktree, ["clean", "-fdq"]);
    }
    const logDir = join(context.paths.dir, "red-queue");
    mkdirSync(logDir, { recursive: true });
    const logFile = join(logDir, `${sha.slice(0, 12)}-${Date.now()}.log`);
    const run = `(${rerunCommand(this.config.rerun!, tests)}) > ${shellQuote(logFile)} 2>&1`;
    const failed = await checkGates(context, [{ type: "command", run, name: "rerun failing tests", timeoutMinutes: this.config.rerunTimeoutMinutes }], { taskId: RED_QUEUE_CHECK_ID, worktree: this.worktree, baseRef: "HEAD", env: context.env.env }, () => undefined, {
      lane: "integration",
      critical: "promotion",
    });
    const output = existsSync(logFile) ? readFileSync(logFile, "utf8") : (failed?.result.detail ?? "");
    if (failed && /timed out/i.test(failed.result.detail)) throw new Error(`the rerun timed out after ${this.config.rerunTimeoutMinutes} min`);
    return { passed: !failed, output };
  }
}
