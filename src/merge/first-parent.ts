import { git, isAncestor } from "../git/git.js";

/** Commits on `to`'s first-parent line after `from` (exclusive), oldest first; from `to`'s root when `from` is undefined. Each with its subject. */
export async function firstParentCommits(
  cwd: string,
  from: string | undefined,
  to: string,
): Promise<{ sha: string; subject: string }[]> {
  if (from !== undefined && !(await isAncestor(cwd, from, to))) {
    throw new Error(`${from} is not an ancestor of ${to}`);
  }

  const range = from === undefined ? to : `${from}..${to}`;
  const output = await git(cwd, ["log", "--first-parent", "--reverse", "--format=%H%x09%s", range]);
  if (!output) return [];

  return output.split("\n").map((line) => {
    const tab = line.indexOf("\t");
    return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
  });
}
