/**
 * Suggests quality gates from the checks a repository already declares: package.json scripts,
 * Makefile targets, Cargo and Go projects. Used by `octoswarm init`; nothing here runs them.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface GateSuggestion {
  /** Checked on each task branch before it merges. */
  gates: string[];
  /** Run on the integration branch before the run is marked complete. */
  completionGates: string[];
  /** Where each command came from, for the printed summary. */
  sources: string[];
}

/** Fast checks that belong before every merge, in the order they should run. */
const MERGE_SCRIPTS = ["check", "typecheck", "lint", "test"];
/** The full acceptance run on the merged result. */
const COMPLETION_SCRIPTS = ["build", "test"];
const MAKE_TARGETS = ["check", "lint", "test"];

function packageManager(repo: string): string {
  if (existsSync(join(repo, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(repo, "yarn.lock"))) return "yarn";
  if (existsSync(join(repo, "bun.lockb")) || existsSync(join(repo, "bun.lock"))) return "bun";
  return "npm";
}

/** npm's placeholder test script fails on purpose; it is not a check. */
function isPlaceholder(script: string): boolean {
  return /no test specified/i.test(script);
}

function packageScripts(repo: string): Record<string, string> {
  const path = join(repo, "package.json");
  if (!existsSync(path)) return {};
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { scripts?: Record<string, unknown> };
    const scripts: Record<string, string> = {};
    for (const [name, value] of Object.entries(parsed.scripts ?? {})) if (typeof value === "string" && !isPlaceholder(value)) scripts[name] = value;
    return scripts;
  } catch {
    return {};
  }
}

function makeTargets(repo: string): Set<string> {
  const path = ["Makefile", "makefile", "GNUmakefile"].map((name) => join(repo, name)).find((candidate) => existsSync(candidate));
  if (!path) return new Set();
  const targets = new Set<string>();
  for (const match of readFileSync(path, "utf8").matchAll(/^([A-Za-z0-9_.-]+)\s*:(?!=)/gm)) targets.add(match[1] as string);
  return targets;
}

export function suggestGates(repo: string): GateSuggestion {
  const gates: string[] = [];
  const completionGates: string[] = [];
  const sources: string[] = [];
  const scripts = packageScripts(repo);
  if (Object.keys(scripts).length > 0) {
    const pm = packageManager(repo);
    const run = (name: string): string => (name === "test" && pm !== "bun" ? `${pm} test` : `${pm} run ${name}`);
    const merge = MERGE_SCRIPTS.filter((name) => scripts[name] !== undefined);
    const completion = COMPLETION_SCRIPTS.filter((name) => scripts[name] !== undefined);
    gates.push(...merge.map(run));
    completionGates.push(...completion.map(run));
    if (merge.length + completion.length > 0) sources.push(`package.json scripts: ${[...new Set([...merge, ...completion])].join(", ")}`);
  } else {
    const targets = makeTargets(repo);
    const found = MAKE_TARGETS.filter((target) => targets.has(target));
    if (found.length > 0) {
      gates.push(...found.map((target) => `make ${target}`));
      if (targets.has("test")) completionGates.push("make test");
      sources.push(`Makefile targets: ${found.join(", ")}`);
    } else if (existsSync(join(repo, "Cargo.toml"))) {
      gates.push("cargo test");
      completionGates.push("cargo build", "cargo test");
      sources.push("Cargo.toml");
    } else if (existsSync(join(repo, "go.mod"))) {
      gates.push("go vet ./...", "go test ./...");
      completionGates.push("go build ./...", "go test ./...");
      sources.push("go.mod");
    }
  }
  return { gates: ["has-commits", ...gates], completionGates, sources };
}
