import { mergeGates, mergeInQueue, type GateConfig } from "../config/config.js";
import { selectAffected } from "../gates/affected.js";
import { changedFiles } from "../git/git.js";
import { checkedTree, createGates, type Gate, type GateContext, type GateResult } from "../gates/gate.js";
import { changedPaths, gateApplies, gateEstimateKey, isPathFiltered } from "../gates/spec.js";
import { gatePassKey } from "../state/run-state.js";
import { logger } from "../log.js";
import type { CriticalGate } from "../resources/heavy.js";
import type { RunContext } from "./context.js";

export interface CheckedGate {
  gate: string;
  result: GateResult;
  tree?: string;
  reused: boolean;
  /** Not run: no changed file needs it (`paths` / `skipPaths`); counts as a pass. */
  skipped?: boolean;
  /** The gate's configured `name`. */
  name?: string;
}

export interface CheckOptions {
  /**
   * Base of the change the gates check, diffed `base...HEAD` in the worktree for path-filtered
   * gates. Default: the check's `baseRef`. Empty: unknown, so every gate runs.
   */
  changedSince?: string;
  /** "integration": an integration check, in its own heavy-slot lane outside `maxGates`. */
  lane?: "integration";
  /** A check the run cannot advance without: first in line for a heavy slot, with a floor of its own. */
  critical?: CriticalGate;
}

/**
 * Runs gates in order and stops at the first failure. A command gate that already passed on the
 * same git tree (a retry or resume with no new commits, a salvaged branch, a completion check of
 * a tree a merge gate already checked) is not run again. With `resources.heavy.gates`, a command
 * gate waits for a heavy-process slot like the agents' Blender and Godot runs. A gate with `paths`
 * or `skipPaths` that no changed file needs is skipped and counts as a pass, so a change that
 * skips every gate is gated-ok.
 */
export async function checkGates(context: RunContext, configs: readonly GateConfig[], check: GateContext, onResult: (checked: CheckedGate) => void, options: CheckOptions = {}): Promise<CheckedGate | undefined> {
  const tree = await checkedTree(check.worktree);
  const base = options.changedSince ?? check.baseRef;
  let changed: Promise<string[] | undefined> | undefined;
  const changes = (): Promise<string[] | undefined> => (changed ??= base ? changedPaths(check.worktree, base, "HEAD").catch(() => undefined) : Promise.resolve(undefined));
  const gates = createGates(configs);
  for (const [index, gate] of gates.entries()) {
    const config = configs[index]!;
    const name = config.type === "command" && config.name ? { name: config.name } : {};
    if (config.type === "command" && isPathFiltered(config)) {
      const paths = await changes();
      if (paths && !gateApplies(config, paths)) {
        onResult({ gate: gate.name, ...name, tree, reused: false, skipped: true, result: { passed: true, detail: `skipped: none of the ${paths.length} changed file(s) needs it (paths)` } });
        continue;
      }
    }
    const seq = gate.reusable && tree ? context.state.gatePasses[gatePassKey(gate.name, tree)] : undefined;
    const checked: CheckedGate =
      seq !== undefined && tree
        ? { gate: gate.name, ...name, tree, reused: true, result: { passed: true, detail: `passed on this tree (${tree.slice(0, 10)}) earlier; not run again` } }
        : { gate: gate.name, ...name, tree, reused: false, result: await runRetryingKills(context, gate, config, check, options) };
    onResult(checked);
    if (!checked.result.passed) return checked;
  }
  return undefined;
}

/** Re-runs of a gate step that something outside Octoswarm killed, before its kill counts as a failure. */
export const GATE_KILL_RETRIES = 2;
const KILL_RETRY_DELAY_MS = 2_000;
/** A SIGKILL this soon after the governor counted an OOM kill is put down to the kernel's OOM killer. */
const OOM_SENDER_MS = 60_000;

/**
 * Runs a gate; a step killed by SIGTERM/SIGKILL that Octoswarm did not send (not its timeout, and
 * the run is not stopping) is an infrastructure fault, not a verdict: it is logged
 * (`gate_killed`) and run again, up to `GATE_KILL_RETRIES` times. Only then does the kill fail it.
 */
async function runRetryingKills(context: RunContext, gate: Gate, config: GateConfig, check: GateContext, options: CheckOptions): Promise<GateResult> {
  for (let attempt = 1; ; attempt++) {
    const result = await runGate(context, gate, config, check, options);
    const { killed } = result;
    if (!killed || context.stopController.signal.aborted) return result;
    const retrying = attempt <= GATE_KILL_RETRIES;
    const sender = killed.signal === "SIGKILL" && context.resources?.recentOomKill(OOM_SENDER_MS) ? "the kernel's OOM killer" : undefined;
    context.log.append({ type: "gate_killed", taskId: check.taskId, gate: gate.name, signal: killed.signal, ...(killed.exitCode !== undefined ? { exitCode: killed.exitCode } : {}), ...(sender ? { sender } : {}), attempt, retrying });
    logger.warn("A gate step was killed by a signal Octoswarm did not send", { task: check.taskId, gate: gate.name, signal: killed.signal, attempt, retrying, sender });
    if (!retrying) return { ...result, detail: `${result.detail}\nKilled by ${killed.signal} from outside Octoswarm on ${attempt} runs in a row${sender ? ` (likely ${sender})` : ""}.` };
    await new Promise((resolve) => setTimeout(resolve, KILL_RETRY_DELAY_MS * attempt));
    if (context.stopController.signal.aborted) return result;
  }
}

function runGate(context: RunContext, gate: Gate, config: GateConfig, check: GateContext, { lane, critical }: CheckOptions): Promise<GateResult> {
  const stamped: GateContext = { ...check, processes: check.processes ?? context.gateProcesses(check.taskId) };
  if (!gate.reusable || !context.resources) return gate.check(stamped);
  const rank = (): number | undefined => {
    const index = context.state.priority.indexOf(check.taskId);
    return index >= 0 ? index : undefined;
  };
  const kind = lane ? "integration check" : "merge check";
  const estimateKey = config.type === "command" ? gateEstimateKey(kind, config) : undefined;
  const run = (attach: (pid: number) => void): Promise<GateResult> => gate.check({ ...stamped, onSpawn: attach });
  return context.resources.hold(kind, run, context.stopController.signal, { ...(lane ? { lane } : { rank }), estimateKey, critical });
}

/**
 * When a merge check runs with `merge.batch`: "branch" checks run on each task branch on its own
 * before it may join a batch, "batch" checks once on a batch's combined tree. `has-commits` is
 * per branch; a command gate is a batch check unless its `stage` says otherwise.
 */
export function gateStage(gate: GateConfig): "branch" | "batch" {
  return gate.type === "command" ? (gate.stage ?? "batch") : "branch";
}

/**
 * A task branch's merge checks: `gates`, then the tests `tests.affected` maps to the files it
 * changed against `baseRef`, then the smoke set and the merge tier. In "mergeInQueue" mode only
 * `has-commits`: the test gates run when the queue is promoted.
 */
export async function mergeChecks(context: RunContext, taskId: string, worktree: string, baseRef: string): Promise<GateConfig[]> {
  const { config } = context;
  if (mergeInQueue(config)) return [{ type: "has-commits" }];
  if (config.tests.affected.length === 0) return mergeGates(config);
  const changed = await changedFiles(worktree, baseRef, "HEAD");
  const selection = selectAffected(config.tests.affected, changed);
  context.log.append({ type: "tests_selected", taskId, files: changed.length, commands: selection.gates.map((gate) => gate.run), unmapped: selection.unmapped.slice(0, 50) });
  return [...config.gates, ...selection.gates, ...config.tests.smoke, ...config.tests.merge];
}
