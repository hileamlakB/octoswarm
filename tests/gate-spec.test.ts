import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { changedPaths, gateApplies, gateEstimateKey, normalizeGates } from "../src/gates/spec.js";

const git = (repo: string, args: string[]) =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8" });

describe("gate config parsing", () => {
  it("keeps string gates and completionGates unchanged", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: ["has-commits", "pnpm test"],
      completionGates: ["pnpm run build"],
    });
    expect(config.gates).toEqual([
      { type: "has-commits" },
      { type: "command", run: "pnpm test" },
    ]);
    expect(config.completionGates).toEqual([{ type: "command", run: "pnpm run build" }]);
  });

  it("parses object gates with cmd, name, paths, and skipPaths", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: [
        {
          cmd: "npm test",
          name: "Unit tests",
          paths: ["./src/**"],
          skipPaths: ["src/**/*.test.ts"],
        },
      ],
    });
    expect(config.gates).toEqual([
      {
        type: "command",
        run: "npm test",
        name: "Unit tests",
        paths: ["src/**"],
        skipPaths: ["src/**/*.test.ts"],
      },
    ]);
  });

  it("accepts run instead of cmd on completionGates", () => {
    expect(
      mergeConfig(DEFAULT_CONFIG, {
        completionGates: [{ run: "npm run build", paths: ["src/**"] }],
      }).completionGates,
    ).toEqual([{ type: "command", run: "npm run build", paths: ["src/**"] }]);
  });

  it("rejects run and cmd together", () => {
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, {
        gates: [{ run: "a", cmd: "b" }],
      }),
    ).toThrow(/run.*cmd.*not both/i);
  });

  it("rejects empty paths and non-string path entries", () => {
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, {
        gates: [{ run: "npm test", paths: [] }],
      }),
    ).toThrow(/paths must be a non-empty array/);
    expect(() =>
      mergeConfig(DEFAULT_CONFIG, {
        gates: [{ run: "npm test", paths: [123] }],
      }),
    ).toThrow(/paths must be a non-empty array/);
  });
});

describe("normalizeGates", () => {
  it("orders merge then completion phases, drops has-commits, and carries path filters", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: [
        "has-commits",
        "npm test",
        { run: "pnpm lint", name: "Lint", paths: ["src/**"], skipPaths: ["src/generated/**"] },
      ],
      completionGates: [{ cmd: "npm run build", skipPaths: ["docs/**"] }],
      tests: {
        smoke: ["npm run smoke"],
        merge: [{ type: "command", run: "npm run merge-tier" }],
        final: ["npm run final"],
      },
    });

    expect(normalizeGates(config)).toEqual([
      {
        id: "command: npm test",
        name: "npm test",
        cmd: "npm test",
        phase: "merge",
      },
      {
        id: "command: pnpm lint",
        name: "Lint",
        cmd: "pnpm lint",
        phase: "merge",
        paths: ["src/**"],
        skipPaths: ["src/generated/**"],
      },
      {
        id: "command: npm run smoke",
        name: "npm run smoke",
        cmd: "npm run smoke",
        phase: "merge",
      },
      {
        id: "command: npm run merge-tier",
        name: "npm run merge-tier",
        cmd: "npm run merge-tier",
        phase: "merge",
      },
      {
        id: "command: npm run build",
        name: "npm run build",
        cmd: "npm run build",
        phase: "completion",
        skipPaths: ["docs/**"],
      },
      {
        id: "command: npm run final",
        name: "npm run final",
        cmd: "npm run final",
        phase: "completion",
      },
    ]);
  });
});

describe("gateApplies", () => {
  it.each([
    { label: "no filters, empty diff", spec: {}, paths: [], expected: true },
    { label: "no filters, non-empty diff", spec: {}, paths: ["a.ts"], expected: true },
    { label: "paths match", spec: { paths: ["src/**"] }, paths: ["src/foo.ts"], expected: true },
    { label: "paths no match", spec: { paths: ["src/**"] }, paths: ["docs/readme.md"], expected: false },
    {
      label: "paths match but all matches skipped",
      spec: { paths: ["src/**"], skipPaths: ["src/**"] },
      paths: ["src/foo.ts", "src/bar.ts"],
      expected: false,
    },
    {
      label: "paths match with one non-skipped file",
      spec: { paths: ["src/**"], skipPaths: ["src/generated/**"] },
      paths: ["src/generated/x.ts", "src/hand-written.ts"],
      expected: true,
    },
    {
      label: "skipPaths only, all changed files skipped",
      spec: { skipPaths: ["docs/**"] },
      paths: ["docs/a.md", "docs/b.md"],
      expected: false,
    },
    {
      label: "skipPaths only, one file not skipped",
      spec: { skipPaths: ["docs/**"] },
      paths: ["docs/a.md", "src/index.ts"],
      expected: true,
    },
    { label: "skipPaths only, empty diff", spec: { skipPaths: ["docs/**"] }, paths: [], expected: true },
    { label: "paths only, empty diff", spec: { paths: ["src/**"] }, paths: [], expected: false },
    {
      label: "directory-prefix glob docs",
      spec: { paths: ["docs"] },
      paths: ["docs/a/b.md"],
      expected: true,
    },
    {
      label: "**/*.md matches nested markdown",
      spec: { paths: ["**/*.md"] },
      paths: ["notes/deep/readme.md"],
      expected: true,
    },
    {
      label: "**/*.md does not match non-md",
      spec: { paths: ["**/*.md"] },
      paths: ["src/index.ts"],
      expected: false,
    },
  ])("$label", ({ spec, paths, expected }) => {
    expect(gateApplies(spec, paths)).toBe(expected);
  });
});

describe("changedPaths", () => {
  let repo: string;

  afterAll(() => {
    if (repo) rmSync(repo, { recursive: true, force: true });
  });

  it("lists added, modified, deleted, and both rename sides; ignores post-branch main commits", async () => {
    repo = mkdtempSync(join(tmpdir(), "osw-gate-spec-"));
    git(repo, ["init", "-b", "main"]);
    writeFileSync(join(repo, "README.md"), "base\n");
    writeFileSync(join(repo, "modify-me.txt"), "v1\n");
    writeFileSync(join(repo, "delete-me.txt"), "gone\n");
    writeFileSync(join(repo, "rename-old.txt"), "same content\n");
    git(repo, ["add", "."]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "base"]);

    git(repo, ["checkout", "-b", "feature"]);

    writeFileSync(join(repo, "added.txt"), "new\n");
    writeFileSync(join(repo, "modify-me.txt"), "v2\n");
    execFileSync("rm", [join(repo, "delete-me.txt")]);
    git(repo, ["mv", "rename-old.txt", "rename-new.txt"]);
    git(repo, ["add", "-A"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "feature work"]);

    git(repo, ["checkout", "main"]);
    writeFileSync(join(repo, "main-only.txt"), "not on feature\n");
    git(repo, ["add", "main-only.txt"]);
    git(repo, ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-m", "main moves on"]);

    const changed = await changedPaths(repo, "main", "feature");
    expect(changed).toEqual(expect.arrayContaining(["added.txt", "modify-me.txt", "delete-me.txt", "rename-old.txt", "rename-new.txt"]));
    expect(changed).not.toContain("main-only.txt");
    expect(changed).not.toContain("README.md");
  });
});

describe("gate estimate keys", () => {
  it("identify a gate by its command and shards, labelled with its name, so a changed command is a new identity", () => {
    const fast = gateEstimateKey("merge check", { run: "bash gates.sh fast", name: "fast" });
    expect(fast).toMatch(/^merge check: fast #[0-9a-f]{8}$/);
    expect(gateEstimateKey("merge check", { run: "bash gates.sh fast", name: "fast" })).toBe(fast);
    expect(gateEstimateKey("merge check", { run: "bash checks.sh headless", name: "fast" })).not.toBe(fast);
    expect(gateEstimateKey("merge check", { run: "bash gates.sh fast", name: "fast", shards: 4 })).not.toBe(fast);
    expect(gateEstimateKey("integration check", { run: "bash gates.sh fast", name: "fast" })).toMatch(/^integration check: fast #/);
    expect(gateEstimateKey("merge check", { run: "pnpm test" })).toMatch(/^merge check: pnpm test #[0-9a-f]{8}$/);
  });
});
