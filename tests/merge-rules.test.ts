import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { commonDir, headSha, isClean, mergeBranch } from "../src/git/git.js";
import {
  derivedChangedOnBothSides,
  installMergeRules,
  resolveDerivedConflicts,
  syncSide,
} from "../src/git/merge-rules.js";
import { removeTempDirs, tempDir } from "./helpers.js";

const MANAGED_BEGIN = "# octoswarm merge rules (managed; edit merge.union / merge.derived instead)";
const MANAGED_END = "# end octoswarm merge rules";

function sh(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(): string {
  const repo = tempDir("merge-rules-");
  sh(repo, "init", "-q", "-b", "main");
  sh(repo, "config", "user.name", "test");
  sh(repo, "config", "user.email", "test@test");
  return repo;
}

function seed(repo: string, path: string, content: string): string {
  writeFileSync(join(repo, path), content);
  sh(repo, "add", path);
  sh(repo, "commit", "-q", "-m", "seed");
  return sh(repo, "rev-parse", "HEAD");
}

function branchFrom(repo: string, name: string, base: string): void {
  sh(repo, "branch", name, base);
}

function commitOn(repo: string, ref: string, edit: () => void, message: string): string {
  sh(repo, "checkout", "-q", ref);
  edit();
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", message);
  return sh(repo, "rev-parse", "HEAD");
}

beforeAll(() => {
  Object.assign(process.env, { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" });
});
afterAll(removeTempDirs);

describe("installMergeRules and mergeBranch", () => {
  it("union merge keeps both sides' lines; without rules the same edit conflicts", async () => {
    const repo = initRepo();
    seed(repo, "registry.txt", "base\n");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);

    await installMergeRules(repo, { union: ["registry.txt"], derived: [] });

    commitOn(repo, "main", () => writeFileSync(join(repo, "registry.txt"), "base\nfrom-main\n"), "main");
    commitOn(repo, "feature", () => writeFileSync(join(repo, "registry.txt"), "base\nfrom-feature\n"), "feature");

    sh(repo, "checkout", "-q", "main");
    const merged = await mergeBranch(repo, "feature", "merge feature");
    expect(merged.status).toBe("merged");
    expect(readFileSync(join(repo, "registry.txt"), "utf8").split("\n").filter(Boolean).sort()).toEqual(["base", "from-feature", "from-main"]);

    const repo2 = initRepo();
    seed(repo2, "registry.txt", "base\n");
    const base2 = sh(repo2, "rev-parse", "HEAD");
    branchFrom(repo2, "feature", base2);
    commitOn(repo2, "main", () => writeFileSync(join(repo2, "registry.txt"), "base\nfrom-main\n"), "main");
    commitOn(repo2, "feature", () => writeFileSync(join(repo2, "registry.txt"), "base\nfrom-feature\n"), "feature");
    sh(repo2, "checkout", "-q", "main");
    const conflict = await mergeBranch(repo2, "feature", "merge feature");
    expect(conflict).toMatchObject({ status: "conflict", files: expect.arrayContaining(["registry.txt"]) });
  });

  it("derived driver keeps the checked-out side on content conflicts and merges non-overlapping edits", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs"), { recursive: true });
    seed(repo, "docs/audit.json", "line1\nline2\nline3\n");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);
    await installMergeRules(repo, { union: [], derived: [{ paths: ["docs/audit.json"] }] });

    commitOn(repo, "main", () => writeFileSync(join(repo, "docs/audit.json"), "line1\nMAIN\nline3\n"), "main");
    commitOn(repo, "feature", () => writeFileSync(join(repo, "docs/audit.json"), "line1\nFEATURE\nline3\n"), "feature");
    sh(repo, "checkout", "-q", "main");
    const overlap = await mergeBranch(repo, "feature", "merge overlap");
    expect(overlap.status).toBe("merged");
    expect(readFileSync(join(repo, "docs/audit.json"), "utf8")).toBe("line1\nMAIN\nline3\n");

    const repo2 = initRepo();
    mkdirSync(join(repo2, "docs"), { recursive: true });
    seed(repo2, "docs/audit.json", "a\nb\nc\nd\n");
    const base2 = sh(repo2, "rev-parse", "HEAD");
    branchFrom(repo2, "feature", base2);
    await installMergeRules(repo2, { union: [], derived: [{ paths: ["docs/audit.json"] }] });
    commitOn(repo2, "main", () => writeFileSync(join(repo2, "docs/audit.json"), "a\nMAIN\nc\nd\n"), "main");
    commitOn(repo2, "feature", () => writeFileSync(join(repo2, "docs/audit.json"), "a\nb\nc\nFEATURE\n"), "feature");
    sh(repo2, "checkout", "-q", "main");
    const clean = await mergeBranch(repo2, "feature", "merge clean");
    expect(clean.status).toBe("merged");
    expect(readFileSync(join(repo2, "docs/audit.json"), "utf8")).toBe("a\nMAIN\nc\nFEATURE\n");
  });

  it("resolveDerivedConflicts settles modify/delete to the checked-out side", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "gen"), { recursive: true });
    seed(repo, "gen/a.import", "generated\n");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);

    commitOn(repo, "main", () => {
      sh(repo, "rm", "-q", "gen/a.import");
    }, "delete on main");
    commitOn(repo, "feature", () => writeFileSync(join(repo, "gen/a.import"), "changed on feature\n"), "change on feature");

    sh(repo, "checkout", "-q", "main");
    const result = await mergeBranch(repo, "feature", "m", (files) => resolveDerivedConflicts(repo, files, [{ paths: ["gen/**"] }]));
    expect(result.status).toBe("merged");
    expect(result.resolved).toEqual(["gen/a.import"]);
    expect(existsSync(join(repo, "gen/a.import"))).toBe(false);
  });

  it("resolver resolves derived files and aborts when source files still conflict", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    seed(repo, "docs/audit.json", "derived\n");
    writeFileSync(join(repo, "src/x.ts"), "export const x = 1;\n");
    sh(repo, "add", "src/x.ts");
    sh(repo, "commit", "-q", "-m", "add src");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);

    commitOn(repo, "main", () => {
      writeFileSync(join(repo, "docs/audit.json"), "main-derived\n");
      writeFileSync(join(repo, "src/x.ts"), "export const x = 2;\n");
    }, "main");
    commitOn(repo, "feature", () => {
      writeFileSync(join(repo, "docs/audit.json"), "feature-derived\n");
      writeFileSync(join(repo, "src/x.ts"), "export const x = 3;\n");
    }, "feature");

    sh(repo, "checkout", "-q", "main");
    const before = await headSha(repo);
    const result = await mergeBranch(repo, "feature", "m", (files) => resolveDerivedConflicts(repo, files, [{ paths: ["docs/**"] }]));
    expect(result).toEqual({ status: "conflict", files: ["src/x.ts"], resolved: ["docs/audit.json"] });
    expect(await headSha(repo)).toBe(before);
    expect(await isClean(repo)).toBe(true);
  });

  it("derivedChangedOnBothSides lists only derived paths changed on both sides", async () => {
    const repo = initRepo();
    mkdirSync(join(repo, "docs"), { recursive: true });
    mkdirSync(join(repo, "src"), { recursive: true });
    seed(repo, "docs/audit.json", "d\n");
    writeFileSync(join(repo, "src/x.ts"), "s\n");
    sh(repo, "add", "src/x.ts");
    sh(repo, "commit", "-q", "-m", "both");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);

    const mainSha = commitOn(repo, "main", () => {
      writeFileSync(join(repo, "docs/audit.json"), "main\n");
      writeFileSync(join(repo, "src/x.ts"), "main-src\n");
    }, "main");
    const featureSha = commitOn(repo, "feature", () => {
      writeFileSync(join(repo, "docs/audit.json"), "feature\n");
      writeFileSync(join(repo, "src/y.ts"), "only-feature\n");
      sh(repo, "add", "src/y.ts");
    }, "feature");

    const rules = [{ paths: ["docs/**"] }];
    expect(await derivedChangedOnBothSides(repo, mainSha, featureSha, rules)).toEqual(["docs/audit.json"]);
    expect(await derivedChangedOnBothSides(repo, mainSha, featureSha, [])).toEqual([]);
  });

  it("installMergeRules is idempotent, preserves other attributes, and clears the managed block when empty", async () => {
    const repo = initRepo();
    seed(repo, "README.md", "hi\n");
    const attrs = join(await commonDir(repo), "info", "attributes");
    mkdirSync(join(await commonDir(repo), "info"), { recursive: true });
    writeFileSync(attrs, "custom.txt merge=binary\n");

    await installMergeRules(repo, { union: ["registry.txt"], derived: [{ paths: ["gen/**"] }] });
    await installMergeRules(repo, { union: ["registry.txt"], derived: [{ paths: ["gen/**"] }] });
    const once = readFileSync(attrs, "utf8");
    expect(once.indexOf(MANAGED_BEGIN)).toBe(once.lastIndexOf(MANAGED_BEGIN));
    expect(once).toMatch(/^custom\.txt merge=binary/m);
    expect(once).toContain("/registry.txt merge=union");
    expect(once).toContain("/gen/** merge=octoswarm-derived");

    await installMergeRules(repo, { union: [], derived: [] });
    const cleared = readFileSync(attrs, "utf8");
    expect(cleared).toBe("custom.txt merge=binary\n");
    expect(cleared).not.toContain(MANAGED_BEGIN);
  });

  it("union rules in info/attributes apply inside a linked worktree", async () => {
    const repo = initRepo();
    seed(repo, "registry.txt", "base\n");
    const base = sh(repo, "rev-parse", "HEAD");
    branchFrom(repo, "feature", base);
    await installMergeRules(repo, { union: ["registry.txt"], derived: [] });

    commitOn(repo, "main", () => writeFileSync(join(repo, "registry.txt"), "base\nfrom-main\n"), "main");
    commitOn(repo, "feature", () => writeFileSync(join(repo, "registry.txt"), "base\nfrom-feature\n"), "feature");

    const wt = join(repo, "..", "merge-wt");
    sh(repo, "worktree", "add", "-q", wt, "main");
    const merged = await mergeBranch(wt, "feature", "merge in worktree");
    expect(merged.status).toBe("merged");
    expect(readFileSync(join(wt, "registry.txt"), "utf8").split("\n").filter(Boolean).sort()).toEqual(["base", "from-feature", "from-main"]);
    sh(repo, "worktree", "remove", "-f", wt);
  });

  it("a task branch syncing with the integration branch settles derived files to the integration side, merge or rebase", async () => {
    for (const how of ["merge", "rebase"] as const) {
      const repo = initRepo();
      mkdirSync(join(repo, "gen"), { recursive: true });
      const base = seed(repo, "gen/a.txt", "base\n");
      branchFrom(repo, "task", base);
      commitOn(repo, "main", () => writeFileSync(join(repo, "gen/a.txt"), "integration\n"), "main");
      commitOn(repo, "task", () => writeFileSync(join(repo, "gen/a.txt"), "task\n"), "task");
      expect(() => sh(repo, how, "main")).toThrow();
      const files = sh(repo, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      const side = await syncSide(repo);
      expect(side).toBe(how === "merge" ? "MERGE_HEAD" : "HEAD");
      const { remaining } = await resolveDerivedConflicts(repo, files, [{ paths: ["gen/**"] }], side);
      expect(remaining).toEqual([]);
      expect(readFileSync(join(repo, "gen/a.txt"), "utf8")).toBe("integration\n");
    }
  });
});
