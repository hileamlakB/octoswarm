import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { plannerCheckout } from "../src/orchestrator/planning.js";
import { tempDir } from "./helpers.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();
}

describe("plannerCheckout", () => {
  it("gives the planner its own detached checkout at integration's commit, refreshed and cleaned each pass", async () => {
    const root = tempDir("octo-planner-checkout-");
    git(root, "init", "-q", "-b", "main");
    writeFileSync(join(root, "a.txt"), "one\n");
    git(root, "add", ".");
    git(root, "commit", "-q", "-m", "one");
    const integrationWorktree = join(root, ".octoswarm", "worktrees", "run", "_integration");
    const plannerWorktree = join(root, ".octoswarm", "worktrees", "run", "_planner");
    git(root, "worktree", "add", "-q", "-b", "integration", integrationWorktree);
    const context = { root, integrationWorktree, plannerWorktree };

    expect(await plannerCheckout(context)).toBe(plannerWorktree);
    expect(git(plannerWorktree, "rev-parse", "HEAD")).toBe(git(integrationWorktree, "rev-parse", "HEAD"));
    expect(git(plannerWorktree, "branch", "--show-current")).toBe("");

    writeFileSync(join(integrationWorktree, "a.txt"), "two\n");
    git(integrationWorktree, "commit", "-q", "-am", "two");
    writeFileSync(join(plannerWorktree, "a.txt"), "planner edit\n");
    writeFileSync(join(plannerWorktree, "stray.txt"), "left behind\n");

    await plannerCheckout(context);
    expect(git(plannerWorktree, "rev-parse", "HEAD")).toBe(git(integrationWorktree, "rev-parse", "HEAD"));
    expect(readFileSync(join(plannerWorktree, "a.txt"), "utf8")).toBe("two\n");
    expect(existsSync(join(plannerWorktree, "stray.txt"))).toBe(false);
    expect(git(integrationWorktree, "status", "--porcelain")).toBe("");
  });
});
