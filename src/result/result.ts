/**
 * What a run produced: the branch holding the result, its commits and diff, a summary from the
 * workers' handoffs and how to run the project. Shared by `octoswarm result` and the tracker.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { GitError, branchExists, diffStat, git } from "../git/git.js";
import { STATE_DIR } from "../name.js";
import { decisionsMade, type RunState } from "../state/run-state.js";
import type { RunResult } from "./types.js";

export type { RunResult };

const OWN_COMMIT = /^octoswarm: /;

/** "[task] Title: first sentence of the handoff summary", clipped for a one-line list. */
function firstSentence(text: string): string {
  const line = text.split("\n")[0] ?? "";
  const sentence = /^(.*?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return sentence.length > 180 ? `${sentence.slice(0, 177)}...` : sentence;
}

/** Integration worktree for the default worktree root. */
export function integrationCheckout(repo: string, runId: string): string {
  return join(repo, STATE_DIR, "worktrees", runId, "_integration");
}

async function readAt(repo: string, ref: string, path: string): Promise<string | undefined> {
  try {
    return await git(repo, ["show", `${ref}:${path}`]);
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}

/** Commands to try the project, from package.json scripts and bin, then the README's usage section. */
export function howToRun(packageJson: string | undefined, readme: string | undefined): string[] {
  const steps: string[] = [];
  if (packageJson) {
    try {
      const parsed = JSON.parse(packageJson) as { scripts?: Record<string, string>; bin?: string | Record<string, string> };
      if (parsed.scripts?.test) steps.push("npm test");
      for (const script of ["start", "dev"]) if (parsed.scripts?.[script]) steps.push(`npm run ${script}`);
      const bin = typeof parsed.bin === "string" ? parsed.bin : parsed.bin ? Object.values(parsed.bin)[0] : undefined;
      if (bin) steps.push(`node ${bin} --help`);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      steps.push("package.json is not valid JSON");
    }
  }
  const usage = readme ? /^#{2,3} *(usage|quick ?start|getting started|running)[^\n]*\n([\s\S]*?)(?=^#{1,3} |$(?![\s\S]))/im.exec(readme) : null;
  const block = usage?.[2] ? /```[a-z]*\n([\s\S]*?)```/.exec(usage[2]) : null;
  if (block?.[1]) {
    for (const line of block[1].split("\n").map((item) => item.trim())) {
      if (line && !line.startsWith("#") && !steps.includes(line) && steps.length < 8) steps.push(line);
    }
  }
  return steps;
}

export async function runResult(state: RunState, integrationCheckout?: string): Promise<RunResult> {
  const landed = state.landed;
  const branch = landed?.branch ?? state.integrationBranch;
  const base: RunResult = {
    runId: state.runId,
    status: state.status,
    reason: state.finishReason,
    goal: state.goal,
    repo: state.repo,
    branch,
    landed: Boolean(landed),
    integrationBranch: state.integrationBranch,
    baseSha: state.baseSha,
    commits: [],
    files: [],
    added: 0,
    removed: 0,
    summary: state.memory.filter((entry) => entry.kind === "progress").map((entry) => firstSentence(entry.text)),
    ...(state.operatorItems.length > 0 ? { operatorItems: state.operatorItems.map((item) => `${item.text}${item.source ? ` (${item.source})` : ""}`) } : {}),
    ...(state.autonomy === "full" ? { decisionsMade: decisionsMade(state).map((item) => `${item.question} -> ${item.choice}${item.reason ? `, because ${item.reason.replace(/^because\s+/i, "")}` : ""}`) } : {}),
    howToRun: [],
  };
  if (!existsSync(state.repo)) return { ...base, note: `Repository ${state.repo} is not on this machine.` };
  if (!(await branchExists(state.repo, branch))) return { ...base, note: `Branch ${branch} no longer exists.` };

  const repo = state.repo;
  const headSha = await git(repo, ["rev-parse", branch]);
  const log = await git(repo, ["log", "--no-merges", "--reverse", "--format=%h%x09%s", `${state.baseSha}..${headSha}`]);
  const commits = log
    ? log.split("\n").map((line) => {
        const [sha = "", ...subject] = line.split("\t");
        return { sha, subject: subject.join("\t") };
      })
    : [];
  const files = (await diffStat(repo, state.baseSha, headSha)).filter((file) => !file.path.startsWith(`${STATE_DIR}/`));
  const onBranch = landed ? (await git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])) === branch : false;
  return {
    ...base,
    headSha,
    checkout: onBranch ? repo : integrationCheckout && existsSync(integrationCheckout) ? integrationCheckout : undefined,
    commits: commits.filter((commit) => !OWN_COMMIT.test(commit.subject)),
    files,
    added: files.reduce((sum, file) => sum + file.added, 0),
    removed: files.reduce((sum, file) => sum + file.removed, 0),
    howToRun: howToRun(await readAt(repo, headSha, "package.json"), await readAt(repo, headSha, "README.md")),
  };
}

const DECISIONS_SHOWN = 10;

/** Plain-text report for the CLI. */
export function formatResult(result: RunResult): string {
  const lines = [`Run ${result.runId}: ${result.status}${result.reason ? ` (${result.reason})` : ""}`, ""];
  if (result.note) return [...lines, result.note, ""].join("\n");
  lines.push(result.landed ? `Result: landed on ${result.branch} (${result.headSha?.slice(0, 8)})` : `Result: branch ${result.branch} (${result.headSha?.slice(0, 8)}); merge it with: git merge ${result.branch}`);
  if (result.checkout) lines.push(`Files:  ${result.checkout}`);
  lines.push(`Diff:   ${result.files.length} files, +${result.added} -${result.removed} against ${result.baseSha.slice(0, 8)}`, "");
  if (result.summary.length > 0) lines.push("What was built:", ...result.summary.map((item) => `  - ${item}`), "");
  const decided = result.decisionsMade ?? [];
  if (decided.length > 0) {
    const more = decided.length > DECISIONS_SHOWN ? [`  (${decided.length - DECISIONS_SHOWN} more in decisions.md)`] : [];
    lines.push(`Decisions made in your place (${decided.length}):`, ...decided.slice(0, DECISIONS_SHOWN).map((item) => `  - ${item}`), ...more, "");
  }
  if (result.operatorItems?.length) lines.push("Operator items (non-blocking; the run worked around them):", ...result.operatorItems.map((item) => `  - ${item}`), "");
  if (result.commits.length > 0) lines.push(`Commits (${result.commits.length}):`, ...result.commits.slice(-15).map((commit) => `  ${commit.sha} ${commit.subject}`), "");
  if (result.howToRun.length > 0) {
    lines.push("How to run:", `  cd ${result.checkout ?? result.repo}${result.checkout || result.landed ? "" : ` && git checkout ${result.branch}`}`, ...result.howToRun.map((step) => `  ${step}`), "");
  }
  return lines.join("\n");
}
