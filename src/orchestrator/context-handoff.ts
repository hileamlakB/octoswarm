import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { GitError, git } from "../git/git.js";

async function lines(cwd: string, args: string[], limit: number): Promise<string[]> {
  try {
    return (await git(cwd, args)).split("\n").filter(Boolean).slice(0, limit);
  } catch (error) {
    if (error instanceof GitError) return [];
    throw error;
  }
}

/**
 * What a fresh session needs in place of the transcript it replaces: the branch's commits and
 * uncommitted changes, and a HANDOFF.md if the agent has started one.
 */
export async function contextHandoff(cwd: string, baseRef: string | undefined, contextTokens: number): Promise<string> {
  const parts = [
    "## Context reset",
    `This is a fresh session. Your previous session on this task had grown to ${contextTokens.toLocaleString("en-US")} tokens of context, so it was not resumed. Its work is in this worktree: read what you need from the files and git history instead of redoing it, and carry on from where it stopped.`,
  ];
  if (existsSync(cwd)) {
    const commits = await lines(cwd, ["log", "--oneline", ...(baseRef ? [`${baseRef}..HEAD`] : ["-20"])], 30);
    const status = await lines(cwd, ["status", "--short"], 50);
    if (commits.length > 0) parts.push(`Commits on this branch:\n${commits.map((line) => `- ${line}`).join("\n")}`);
    if (status.length > 0) parts.push(`Uncommitted changes:\n\`\`\`\n${status.join("\n")}\n\`\`\``);
    const handoff = join(cwd, "HANDOFF.md");
    if (existsSync(handoff)) parts.push(`Your HANDOFF.md so far:\n\n${readFileSync(handoff, "utf8").slice(0, 4000)}`);
  }
  return parts.join("\n\n");
}
