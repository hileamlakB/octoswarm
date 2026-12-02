/**
 * The final acceptance check: before a run is marked complete, its completion gates (and the final
 * test tier) run on the integration branch. A worker saying the goal is met is not enough.
 */
import { finalGates } from "../config/config.js";
import { headSha } from "../git/git.js";
import type { RunContext } from "./context.js";
import { checkGates } from "./gating.js";

export interface CompletionFailure {
  gate: string;
  detail: string;
}

/**
 * Runs every completion gate in order and stops at the first failure; undefined when all pass.
 * `afterMerges` marks the periodic check `tests.finalEvery` asks for, between merges.
 */
export async function runCompletionGates(context: RunContext, options: { afterMerges?: number } = {}): Promise<CompletionFailure | undefined> {
  const gates = finalGates(context.config);
  if (gates.length === 0) return undefined;
  const worktree = context.integrationWorktree;
  const sha = await headSha(worktree);
  context.activity(options.afterMerges !== undefined ? `running the final checks after ${options.afterMerges} ${options.afterMerges === 1 ? "merge" : "merges"}` : `running ${gates.length} completion ${gates.length === 1 ? "gate" : "gates"}`);
  const failed = await checkGates(context, gates, { taskId: "completion", worktree, baseRef: context.integrationBranch, env: context.gateEnv }, ({ gate, result, tree, reused, skipped, name }) => {
    context.log.append({ type: "completion_gate", gate, passed: result.passed, detail: result.detail, sha, ...(tree ? { tree } : {}), ...(reused ? { reused } : {}), ...(skipped ? { skipped, reason: "paths" as const } : {}), ...(name ? { name } : {}), ...(options.afterMerges !== undefined ? { afterMerges: options.afterMerges } : {}) });
  }, { changedSince: context.state.baseSha, critical: "completion" });
  return failed ? { gate: failed.gate, detail: failed.result.detail } : undefined;
}
