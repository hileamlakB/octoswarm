import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { ensureGitIdentity, gitIdentity } from "../src/git/git.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const exec = promisify(execFile);

/** A host like a fresh server: no global or system git config, and git may not guess an identity. */
const NO_IDENTITY: Record<string, string> = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "1",
  GIT_CONFIG_KEY_0: "user.useConfigOnly",
  GIT_CONFIG_VALUE_0: "true",
};
const IDENTITY_ENV = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
let saved: Record<string, string | undefined> = {};

beforeEach(() => {
  saved = Object.fromEntries([...Object.keys(NO_IDENTITY), ...IDENTITY_ENV].map((key) => [key, process.env[key]]));
  for (const key of IDENTITY_ENV) delete process.env[key];
  Object.assign(process.env, NO_IDENTITY);
});

afterEach(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function newRepo(): string {
  const repo = tempDir("octo-identity-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# new project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

const localConfig = (repo: string, key: string): string => execFileSync("git", ["config", "--local", "--get", key], { cwd: repo, encoding: "utf8" }).trim();

describe("git identity preflight", () => {
  it("sets a repo-local Octoswarm identity when git has none, once", async () => {
    const repo = newRepo();
    const before = await gitIdentity(repo);
    expect(before.ident).toBeUndefined();
    expect(before).toMatchObject({ error: expect.stringContaining("auto-detection is disabled"), missing: ["user.name", "user.email"] });
    expect(await ensureGitIdentity(repo)).toEqual(["user.name", "user.email"]);
    expect(localConfig(repo, "user.name")).toBe("Octoswarm");
    expect(localConfig(repo, "user.email")).toBe("octoswarm@localhost");
    expect((await gitIdentity(repo)).ident).toBe("Octoswarm <octoswarm@localhost>");
    expect(await ensureGitIdentity(repo)).toEqual([]);
  });

  it("fills in only the missing key and keeps the user's name", async () => {
    const repo = newRepo();
    execFileSync("git", ["config", "user.name", "Ada"], { cwd: repo });
    expect(await ensureGitIdentity(repo)).toEqual(["user.email"]);
    expect((await gitIdentity(repo)).ident).toBe("Ada <octoswarm@localhost>");
  });

  it("leaves an identity git can already use alone", async () => {
    const repo = newRepo();
    process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "Env User";
    process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "env@example.test";
    expect(await ensureGitIdentity(repo)).toEqual([]);
    expect(() => localConfig(repo, "user.name")).toThrow();
  });

  it("fails fast with a clear message when no repo-local identity can fix it", async () => {
    const repo = newRepo();
    Object.assign(process.env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_1: "user.name", GIT_CONFIG_VALUE_1: "" });
    try {
      await expect(ensureGitIdentity(repo)).rejects.toThrow(/git cannot commit in .*Set user\.name and user\.email/);
    } finally {
      delete process.env.GIT_CONFIG_KEY_1;
      delete process.env.GIT_CONFIG_VALUE_1;
    }
  });

  it("lets the first run in a repo without an identity set up and finish", async () => {
    const repo = newRepo();
    const config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker"];
    const registry = new AdapterRegistry();
    registry.register(new FakeAdapter((revision) => (revision === 1 ? { summary: "one", tasks: [{ id: "one", title: "One", objective: "Create one.txt", ownedPaths: ["one.txt"], dependsOn: [], definitionOfDone: ["one.txt exists"] }] } : { summary: "done", goalComplete: true, tasks: [] })));
    const orchestrator = await Orchestrator.create("First run", { repo, config, env: { env: { ...process.env } as Record<string, string>, aliased: [] }, registry });
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(localConfig(repo, "user.email")).toBe("octoswarm@localhost");
    const activities = readEvents(runPaths(orchestrator.runDir).events).flatMap((event) => (event.type === "agent_activity" ? [event.activity] : []));
    expect(activities).toContain("set repo-local git identity (user.name=Octoswarm, user.email=octoswarm@localhost)");
  });

  it("doctor reports the missing identity and what a run will do", async () => {
    const dir = tempDir("octo-identity-doctor-");
    const missing = join(dir, "not-installed");
    const configPath = join(dir, "config.json");
    writeFileSync(configPath, JSON.stringify({ catalog: { discover: [] }, backends: Object.fromEntries(["claude-code", "codex", "cursor", "gemini-cli", "opencode"].map((backend) => [backend, { command: missing }])) }));
    const repo = newRepo();
    const run = exec(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "doctor", "--no-probe", "--repo", repo, "--config", configPath], { env: { PATH: process.env.PATH ?? "", HOME: dir, ...NO_IDENTITY } });
    const { stdout } = await run.catch((error: { stdout: string }) => error);
    expect(stdout).toMatch(/git identity: none \(.+\); runs set a repo-local Octoswarm <octoswarm@localhost>/);
  });
});
