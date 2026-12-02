import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { sharedCacheDirs } from "../src/agents/caches.js";
import { codexCommand } from "../src/agents/codex.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { dependencyDirs, seedDependencies } from "../src/git/seed.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, commitFile, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

/** A repository with a lockfile, an install in node_modules (root and one workspace package) and a fresh worktree. */
function installed(options: { ignore?: boolean } = {}) {
  const repo = tempDir("octo-seed-");
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, ".gitignore"), options.ignore === false ? "" : "node_modules/\n");
  writeFileSync(join(repo, "package.json"), '{"name":"toy","workspaces":["packages/*"]}\n');
  writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
  mkdirSync(join(repo, "packages", "ui"), { recursive: true });
  writeFileSync(join(repo, "packages", "ui", "package.json"), '{"name":"ui"}\n');
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "init");
  for (const dir of ["node_modules/left-pad", "packages/ui/node_modules/dep"]) {
    mkdirSync(join(repo, dir), { recursive: true });
    writeFileSync(join(repo, dir, "index.js"), "module.exports = 1;\n");
  }
  writeFileSync(join(repo, "node_modules", ".package-lock.json"), "{}\n");
  const worktree = join(tempDir("octo-seed-wt-"), "task");
  git(repo, "worktree", "add", "-q", "-b", "task", worktree);
  return { repo, worktree };
}

describe("seeding node_modules", () => {
  it("finds node_modules at the root and in workspace packages", () => {
    const { repo } = installed();
    expect(dependencyDirs(repo).sort()).toEqual(["", "packages/ui"]);
  });

  it("copies an install that matches the lockfile, as an independent copy", async () => {
    const { repo, worktree } = installed();
    const result = await seedDependencies(repo, worktree, "copy");
    expect(result).toMatchObject({ dirs: ["node_modules", "packages/ui/node_modules"], method: "copy" });
    expect(result.skipped).toBeUndefined();
    writeFileSync(join(worktree, "node_modules", "left-pad", "index.js"), "changed\n");
    expect(readFileSync(join(repo, "node_modules", "left-pad", "index.js"), "utf8")).toBe("module.exports = 1;\n");
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(await seedDependencies(repo, worktree, "copy")).toMatchObject({ dirs: [] });
    expect(readFileSync(join(worktree, "node_modules", "left-pad", "index.js"), "utf8")).toBe("changed\n");
  });

  it("clones copy-on-write where the filesystem can, and says so where it cannot", async () => {
    const { repo, worktree } = installed();
    const result = await seedDependencies(repo, worktree, "clone");
    if (result.dirs.length > 0) expect(existsSync(join(worktree, "packages", "ui", "node_modules", "dep", "index.js"))).toBe(true);
    else expect(result.skipped).toContain('set caches.nodeModules to "copy"');
    expect(git(worktree, "status", "--porcelain")).toBe("");
  });

  it("does not seed when the lockfile differs, the install is older than the lockfile, or git would not ignore it", async () => {
    const changed = installed();
    writeFileSync(join(changed.worktree, "package-lock.json"), '{"lockfileVersion":3,"x":1}\n');
    expect(await seedDependencies(changed.repo, changed.worktree, "copy")).toMatchObject({ dirs: [], skipped: "package-lock.json differs from the source checkout" });

    const stale = installed();
    utimesSync(join(stale.repo, "node_modules", ".package-lock.json"), new Date(2000, 0, 1), new Date(2000, 0, 1));
    expect((await seedDependencies(stale.repo, stale.worktree, "copy")).skipped).toBe("the source's lockfile changed after its last install");

    const tracked = installed({ ignore: false });
    expect((await seedDependencies(tracked.repo, tracked.worktree, "copy")).skipped).toContain("git does not ignore node_modules");
    expect(existsSync(join(tracked.worktree, "node_modules"))).toBe(false);

    const off = installed();
    expect(await seedDependencies(off.repo, off.worktree, "off")).toMatchObject({ dirs: [], skipped: "caches.nodeModules is off" });
  });
});

describe("shared caches", () => {
  it("parses caches and rejects unknown modes", () => {
    expect(DEFAULT_CONFIG.caches).toEqual({ nodeModules: "clone", sandboxWritable: true });
    expect(mergeConfig(DEFAULT_CONFIG, { caches: { nodeModules: "off", sandboxWritable: false } }).caches).toEqual({ nodeModules: "off", sandboxWritable: false });
    expect(() => mergeConfig(DEFAULT_CONFIG, { caches: { nodeModules: "hardlink" } })).toThrow(/clone, copy, off/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { caches: { dir: "/tmp" } })).toThrow(/caches.dir is not a setting/);
  });

  it("lists the package caches and browsers that exist, honouring overrides", () => {
    const home = tempDir("octo-home-");
    const browsers = tempDir("octo-browsers-");
    mkdirSync(join(home, ".npm"));
    mkdirSync(join(home, ".cache", "yarn"), { recursive: true });
    expect(sharedCacheDirs({ HOME: home }, "linux")).toEqual([join(home, ".npm"), join(home, ".cache", "yarn")]);
    expect(sharedCacheDirs({ HOME: home, PLAYWRIGHT_BROWSERS_PATH: browsers }, "linux")).toContain(browsers);
  });

  it("lets Codex write the shared caches in write runs only", () => {
    const request = {
      agentId: "a",
      role: "worker" as const,
      prompt: "p",
      cwd: "/w",
      model: "gpt",
      extraArgs: [],
      readOnly: false,
      allowSubagents: false,
      writableDirs: ["/repo/.git"],
      cacheDirs: ["/home/u/.npm"],
      env: {},
      rawLogPath: "/tmp/raw",
      signal: new AbortController().signal,
    };
    const write = codexCommand(request, {}).args;
    expect(write.join(" ")).toContain("--add-dir /repo/.git --add-dir /home/u/.npm");
    const resumed = codexCommand({ ...request, resumeSessionId: "s1" }, {}).args;
    expect(resumed).toContain(`sandbox_workspace_write.writable_roots=${JSON.stringify(["/repo/.git", "/home/u/.npm"])}`);
    expect(codexCommand({ ...request, readOnly: true }, {}).args).not.toContain("/home/u/.npm");
  });
});

describe("seeding in a run", () => {
  it("gives each new task worktree the repository's node_modules", async () => {
    const { repo } = installed();
    const seen: boolean[] = [];
    const plan: PlanScript = () => ({ summary: "one", finishWhenDone: true, tasks: [{ id: "one", title: "One", objective: "o", ownedPaths: ["one.txt"], dependsOn: [], definitionOfDone: ["d"] }] });
    const work: WorkScript = async (taskId, request) => {
      seen.push(existsSync(join(request.cwd, "node_modules", "left-pad", "index.js")));
      await commitFile(request.cwd, `${taskId}.txt`, "x\n");
      writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
      return "handoff";
    };
    const registry = new AdapterRegistry();
    registry.register(new FakeAdapter(plan, work));
    const config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker"];
    config.caches.nodeModules = "copy";
    const orchestrator = await Orchestrator.create("Seeded", { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry });
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    expect(seen).toEqual([true]);
    const seeded = readEvents(runPaths(orchestrator.runDir).events).filter((event) => event.type === "dependencies_seeded");
    expect(seeded.map((event) => event.type === "dependencies_seeded" && [event.taskId ?? "integration", event.dirs.length])).toEqual([
      ["integration", 2],
      ["one", 2],
    ]);
    const [line] = seeded[1] ? runEventLines(seeded[1]) : [];
    expect(line?.text).toContain("seeded node_modules, packages/ui/node_modules for one by copying");
    expect(existsSync(join(repo, "one.txt"))).toBe(true);
  }, 120_000);
});
