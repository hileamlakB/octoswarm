import { currentBranch, git, GitError, headSha, isAncestor } from "../git/git.js";
import { logger } from "../log.js";
import type { RunContext } from "./context.js";

export interface LandResult {
  landed: boolean;
  /** The branch the run started from, and its commit before. */
  branch?: string;
  fromSha?: string;
  /** Why it did not land. */
  detail?: string;
}

/**
 * Fast-forwards the branch the run started from to `sha`, a commit on the integration branch.
 * Skipped, with the reason returned and logged, when the run started on a detached HEAD, that
 * branch moved meanwhile or its checkout has local edits. Logs `landed` when the branch moved.
 */
export async function landOnBase(context: RunContext, sha: string): Promise<LandResult> {
  const branch = context.state.baseBranch;
  if (!branch) {
    logger.info("Result stays on the integration branch: the run started on a detached HEAD", { branch: context.integrationBranch });
    return { landed: false, detail: "the run started on a detached HEAD" };
  }
  const root = context.root;
  const tip = await headSha(root, `refs/heads/${branch}`);
  if (tip === sha) return { landed: true, branch, fromSha: tip };
  if (!(await isAncestor(root, tip, sha))) {
    logger.warn("Not landing: the starting branch moved during the run", { branch, integration: context.integrationBranch });
    return { landed: false, branch, fromSha: tip, detail: `${branch} moved during the run` };
  }
  try {
    if ((await currentBranch(root)) === branch) {
      if ((await git(root, ["status", "--porcelain", "--untracked-files=no"])) !== "") {
        logger.warn("Not landing: the checkout has uncommitted changes", { branch, integration: context.integrationBranch });
        return { landed: false, branch, fromSha: tip, detail: `the ${branch} checkout has uncommitted changes` };
      }
      await git(root, ["merge", "--ff-only", "-q", sha]);
    } else {
      await git(root, ["update-ref", `refs/heads/${branch}`, sha, tip]);
    }
  } catch (error) {
    if (!(error instanceof GitError)) throw error;
    logger.warn("Not landing: fast-forward failed", { branch, error: error.message });
    return { landed: false, branch, fromSha: tip, detail: `fast-forward failed: ${error.message.slice(0, 300)}` };
  }
  context.log.append({ type: "landed", branch, fromSha: tip, toSha: sha });
  logger.info("Landed the result", { branch, from: tip.slice(0, 8), to: sha.slice(0, 8) });
  return { landed: true, branch, fromSha: tip };
}
