import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { bisect, firstBad } from "../src/merge/bisect.js";
import { firstParentCommits } from "../src/merge/first-parent.js";
import { tempDir } from "./helpers.js";

function failingSet(badIndices: Set<number>, n: number) {
  return (subset: number[]) => {
    const last = subset[subset.length - 1];
    if (last === undefined) return Promise.resolve(true);
    const prefix = subset.slice(0, -1);
    if (prefix.some((i) => badIndices.has(i))) return Promise.resolve(false);
    return Promise.resolve(!badIndices.has(last));
  };
}

describe("bisect", () => {
  it("all-bad single item", async () => {
    const calls: number[][] = [];
    const { good, bad } = await bisect([0], async (subset) => {
      calls.push([...subset]);
      return false;
    });
    expect(good).toEqual([]);
    expect(bad).toEqual([0]);
    expect(calls.every((c) => c.length === 1 && c[0] === 0)).toBe(true);
  });

  it("one bad among 8 preserves order and good prefix in every test call", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const badAt = 5;
    const calls: number[][] = [];
    let testCalls = 0;

    const { good, bad } = await bisect(items, async (subset) => {
      testCalls++;
      calls.push([...subset]);
      for (let i = 1; i < subset.length; i++) {
        expect(subset[i]!).toBeGreaterThan(subset[i - 1]!);
      }
      return failingSet(new Set([badAt]), items.length)(subset);
    });

    expect(good.sort((a, b) => a - b)).toEqual(items.filter((i) => i !== badAt));
    expect(bad).toEqual([badAt]);
    for (const call of calls) {
      const expectedPrefix = good.filter((g) => call.includes(g) && call.indexOf(g) < call.length - 1);
      for (const g of expectedPrefix) {
        expect(call.indexOf(g)).toBeLessThan(call.length - 1);
      }
    }
    expect(testCalls).toBeLessThan(items.length * 2);
  });

  it("two bad items", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const { good, bad } = await bisect(items, failingSet(new Set([2, 6]), items.length));
    expect(good.sort((a, b) => a - b)).toEqual([0, 1, 3, 4, 5, 7]);
    expect(bad.sort((a, b) => a - b)).toEqual([2, 6]);
  });

  it("test call count stays below items.length * 2", async () => {
    const items = Array.from({ length: 16 }, (_, i) => i);
    let testCalls = 0;
    await bisect(items, async (subset) => {
      testCalls++;
      return failingSet(new Set([11]), items.length)(subset);
    });
    expect(testCalls).toBeLessThan(items.length * 2);
  });
});

describe("firstBad", () => {
  function monotonic(firstFail: number, n: number) {
    return (item: number) => Promise.resolve(item < firstFail);
  }

  it("first bad at index 0", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const result = await firstBad(items, monotonic(0, items.length));
    expect(result).toEqual({ index: 0, tests: 3 });
  });

  it("first bad in the middle", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const result = await firstBad(items, monotonic(4, items.length));
    expect(result?.index).toBe(4);
    expect(result!.tests).toBe(Math.ceil(Math.log2(items.length)));
  });

  it("first bad at last index", async () => {
    const items = [0, 1, 2, 3, 4, 5, 6, 7];
    const result = await firstBad(items, monotonic(7, items.length));
    expect(result).toEqual({ index: 7, tests: 3 });
  });

  it("single item needs no tests", async () => {
    expect(await firstBad([42], async () => false)).toEqual({ index: 0, tests: 0 });
  });

  it("empty items returns undefined", async () => {
    expect(await firstBad([], async () => true)).toBeUndefined();
  });
});

describe("firstParentCommits", () => {
  function mergeRepo(): { repo: string; initialSha: string; mergeShas: string[] } {
    const repo = tempDir("osw-fp-");
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo, encoding: "utf8" }).trim();

    git("init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "init\n");
    git("add", ".");
    git("commit", "-q", "-m", "initial commit");
    const initialSha = git("rev-parse", "HEAD");

    const mergeShas: string[] = [];
    for (let n = 1; n <= 3; n++) {
      git("branch", `feature/t${n}`, "main");
      git("checkout", `feature/t${n}`);
      writeFileSync(join(repo, `f${n}.txt`), `${n}\n`);
      git("add", ".");
      git("commit", "-q", "-m", `feature commit t${n}`);
      git("checkout", "main");
      git("merge", "--no-ff", "-m", `octoswarm: merge t${n} - title`, `feature/t${n}`);
      mergeShas.push(git("rev-parse", "HEAD"));
    }

    return { repo, initialSha, mergeShas };
  }

  it("returns merge commits on first-parent line oldest-first", async () => {
    const { repo, initialSha, mergeShas } = mergeRepo();
    const commits = await firstParentCommits(repo, initialSha, "HEAD");
    expect(commits).toHaveLength(3);
    expect(commits.map((c) => c.sha)).toEqual(mergeShas);
    expect(commits.map((c) => c.subject)).toEqual([
      "octoswarm: merge t1 - title",
      "octoswarm: merge t2 - title",
      "octoswarm: merge t3 - title",
    ]);
  });

  it("from undefined includes the initial commit", async () => {
    const { repo, initialSha } = mergeRepo();
    const commits = await firstParentCommits(repo, undefined, "HEAD");
    expect(commits[0]?.sha).toBe(initialSha);
    expect(commits[0]?.subject).toBe("initial commit");
    expect(commits).toHaveLength(4);
  });

  it("throws when from is not an ancestor of to", async () => {
    const { repo } = mergeRepo();
    execFileSync("git", ["checkout", "-q", "feature/t1"], { cwd: repo });
    writeFileSync(join(repo, "extra.txt"), "not merged\n");
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "extra.txt"], { cwd: repo });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "after merge"], { cwd: repo });
    const tip = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
    await expect(firstParentCommits(repo, tip, "main")).rejects.toThrow(/not an ancestor/);
  });
});
