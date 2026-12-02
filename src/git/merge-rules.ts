import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DerivedRule, MergeConfig } from "../config/config.js";
import { globMatches } from "../coordination/targets.js";
import { commonDir, git, GitError } from "./git.js";

/** The merge driver for `merge.derived` files: git's text merge when it is clean, else the checked-out side. */
export const DERIVED_DRIVER = "octoswarm-derived";
const BEGIN = "# octoswarm merge rules (managed; edit merge.union / merge.derived instead)";
const END = "# end octoswarm merge rules";

/**
 * `%A` is the checked-out side: the integration branch in a merge into it, the upstream in a
 * worker's `git rebase <integration>` (but the worker's own side in a `git merge <integration>`).
 * A derived file that cannot merge cleanly keeps that version, to be regenerated.
 */
const DRIVER_COMMAND = `sh -c 'cp "$0" "$0.octoswarm-ours" && if git merge-file -q "$0" "$1" "$2"; then rm -f "$0.octoswarm-ours"; else mv -f "$0.octoswarm-ours" "$0"; fi' %A %O %B`;

export function isDerived(path: string, rules: readonly DerivedRule[]): boolean {
  return rules.some((rule) => rule.paths.some((glob) => globMatches(glob, path)));
}

/** The rules whose paths cover any of `files`. */
export function derivedRulesFor(files: readonly string[], rules: readonly DerivedRule[]): DerivedRule[] {
  return rules.filter((rule) => files.some((path) => rule.paths.some((glob) => globMatches(glob, path))));
}

/** A gitattributes pattern for a repo-relative glob: anchored at the root, as config globs are. */
function attributePattern(glob: string): string {
  return glob.startsWith("/") ? glob : `/${glob}`;
}

/**
 * Writes the `merge.union` and `merge.derived` globs to the shared info/attributes (every
 * worktree, the integration merge and workers' own rebases use them) and registers the derived
 * driver in the repository's config. Idempotent; an empty config removes the block.
 */
export async function installMergeRules(repo: string, merge: Pick<MergeConfig, "union" | "derived">): Promise<void> {
  const path = join(await commonDir(repo), "info", "attributes");
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const start = current.indexOf(BEGIN);
  const end = current.indexOf(END);
  const kept = start >= 0 && end > start ? current.slice(0, start) + current.slice(end + END.length).replace(/^\n/, "") : current;
  const lines = [
    ...merge.union.map((glob) => `${attributePattern(glob)} merge=union`),
    ...merge.derived.flatMap((rule) => rule.paths.map((glob) => `${attributePattern(glob)} merge=${DERIVED_DRIVER}`)),
  ];
  const block = lines.length > 0 ? `${BEGIN}\n${lines.join("\n")}\n${END}\n` : "";
  const next = `${kept}${kept && !kept.endsWith("\n") && block ? "\n" : ""}${block}`;
  if (next !== current) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, next);
  }
  if (merge.derived.length > 0) {
    await git(repo, ["config", "--local", `merge.${DERIVED_DRIVER}.name`, "octoswarm: generated file, keep the integration branch's side"]);
    await git(repo, ["config", "--local", `merge.${DERIVED_DRIVER}.driver`, DRIVER_COMMAND]);
  }
}

async function inRef(cwd: string, ref: string, path: string): Promise<boolean> {
  try {
    await git(cwd, ["cat-file", "-e", `${ref}:${path}`]);
    return true;
  } catch (error) {
    if (error instanceof GitError) return false;
    throw error;
  }
}

/**
 * During a conflicted merge in `cwd`, resolves the derived files among `files` to `side` (the
 * integration branch's: HEAD in a merge into it or a rebase onto it, MERGE_HEAD when it is merged
 * into a task branch), deleting those it does not have, and returns the rest, still conflicted.
 * The driver handles content conflicts; this covers what it never sees (modify/delete, renames).
 */
export async function resolveDerivedConflicts(cwd: string, files: readonly string[], rules: readonly DerivedRule[], side = "HEAD"): Promise<{ resolved: string[]; remaining: string[] }> {
  const resolved = files.filter((path) => isDerived(path, rules));
  for (const path of resolved) {
    if (await inRef(cwd, side, path)) await git(cwd, ["checkout", side, "--", path]);
    else await git(cwd, ["rm", "-q", "-f", "--ignore-unmatch", "--", path]);
  }
  return { resolved, remaining: files.filter((path) => !resolved.includes(path)) };
}

/** Derived files both sides changed since they diverged: their merged content needs regenerating. */
export async function derivedChangedOnBothSides(cwd: string, baseSha: string, branchSha: string, rules: readonly DerivedRule[]): Promise<string[]> {
  if (rules.length === 0) return [];
  const fork = await git(cwd, ["merge-base", baseSha, branchSha]);
  const names = async (to: string) => new Set((await git(cwd, ["diff", "--name-only", fork, to])).split("\n").filter(Boolean));
  const ours = await names(baseSha);
  return [...(await names(branchSha))].filter((path) => ours.has(path) && isDerived(path, rules));
}

/** The integration branch's side of a conflicted sync of a task branch with it: MERGE_HEAD in a merge, HEAD in a rebase. */
export async function syncSide(cwd: string): Promise<string> {
  try {
    await git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]);
    return "MERGE_HEAD";
  } catch (error) {
    if (error instanceof GitError) return "HEAD";
    throw error;
  }
}
