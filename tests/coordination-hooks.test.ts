import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { startCoordinationHooks, type CoordinationHooks } from "../src/git/coordination-hooks.js";
import { stagedPathsFromNameStatus, type HookManifest } from "../src/git/coordination-hook-client.js";
import { git } from "../src/git/git.js";

const exec = promisify(execFile);
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "octoswarm-hooks-")));
  cleanups.push(async () => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  mkdirSync(repo);
  await git(repo, ["init", "-q"]);
  await git(repo, ["config", "user.email", "hooks@example.test"]);
  await git(repo, ["config", "user.name", "Hook test"]);
  writeFileSync(join(repo, "existing file.txt"), "original\n");
  writeFileSync(join(repo, "other.txt"), "other\n");
  await git(repo, ["add", "."]);
  await git(repo, ["commit", "-qm", "initial"]);
  const a = join(root, "worker a");
  const b = join(root, "worker b");
  await git(repo, ["worktree", "add", "-qb", "a", a]);
  await git(repo, ["worktree", "add", "-qb", "b", b]);
  let now = Date.now();
  const eventPath = join(root, "events.jsonl");
  const service = await startCoordinationService({ log: new EventLog(eventPath), now: () => now, credentialDir: join(root, "credentials") });
  cleanups.push(() => service.close());
  const artifacts = join(root, "hook-artifacts");
  const hooks = await startCoordinationHooks(service, artifacts);
  cleanups.push(() => hooks.close());
  const agentA = service.registerAgent("worker-a");
  const agentB = service.registerAgent("worker-b");
  return { root, repo, a, b, service, hooks, artifacts, agentA, agentB, eventPath, advance: (ms: number) => { now += ms; } };
}

async function commit(cwd: string, message = "change") { return git(cwd, ["commit", "-qm", message]); }
async function stage(cwd: string) { await git(cwd, ["add", "-A"]); }

describe("isolated coordination commit hooks", () => {
  it("parses NUL-delimited statuses, spaces, tabs, newlines, and both rename/copy sides", () => {
    expect(stagedPathsFromNameStatus("M\0white space\0R100\0old\tname\0new\nname\0C090\0from\0to\0D\0gone\0")).toEqual([
      "white space", "old\tname", "new\nname", "from", "to", "gone",
    ]);
    expect(() => stagedPathsFromNameStatus("R100\0old\0")).toThrow("Missing staged path");
  });

  it.each(["addition", "modification", "deletion", "rename source", "rename destination"])("rejects another owner's lease on a staged %s using real git", async (kind) => {
    const f = await fixture();
    await Promise.all([f.hooks.install(f.a, f.agentA), f.hooks.install(f.b, f.agentB, "task-b")]);
    const existing = "existing file.txt";
    const added = "new file with spaces.txt";
    let target = existing;
    if (kind === "addition") { writeFileSync(join(f.b, added), "new\n"); target = added; }
    if (kind === "modification") writeFileSync(join(f.b, existing), "changed\n");
    if (kind === "deletion") rmSync(join(f.b, existing));
    if (kind.startsWith("rename")) {
      renameSync(join(f.b, existing), join(f.b, added));
      if (kind === "rename destination") target = added;
    }
    f.service.coordinator.claim(f.agentA.agentId, target, 60, true);
    await stage(f.b);
    await expect(commit(f.b)).rejects.toThrow(/worker-a.*claim/);
    const rejected = readEvents(f.eventPath).filter((event) => event.type === "commit_rejected");
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toMatchObject({ agentId: "worker-b", taskId: "task-b", conflicts: [{ agentId: "worker-a", target }] });
    if (kind.startsWith("rename")) expect(rejected[0]!.paths).toEqual(expect.arrayContaining([existing, added]));
    expect(await git(f.b, ["rev-list", "--count", "HEAD"])).toBe("1");
  });

  it("allows own, unclaimed, shared, released and expired paths", async () => {
    const f = await fixture();
    await f.hooks.install(f.b, f.agentB);
    f.service.coordinator.claim(f.agentB.agentId, "own/**", 60, true);
    f.service.coordinator.claim(f.agentA.agentId, "shared/**", 60, false);
    const release = f.service.coordinator.claim(f.agentA.agentId, "released/**", 60, true);
    f.service.coordinator.release(f.agentA.agentId, release.leaseId);
    f.service.coordinator.claim(f.agentA.agentId, "expired/**", 1, true);
    f.advance(1100);
    for (const path of ["own", "unclaimed", "shared", "released", "expired"]) {
      mkdirSync(join(f.b, path));
      writeFileSync(join(f.b, path, "file.txt"), path);
    }
    await stage(f.b);
    await commit(f.b);
    expect(readEvents(f.eventPath).some((event) => event.type === "commit_rejected")).toBe(false);
    expect(await git(f.b, ["rev-list", "--count", "HEAD"])).toBe("2");
  });

  it("preserves shared and worktree hook chains, private artifacts and unrelated config changes", async () => {
    const f = await fixture();
    const shared = join(f.root, "shared hooks");
    const local = join(f.root, "local hooks");
    const marker = join(f.root, "marker");
    for (const directory of [shared, local]) {
      mkdirSync(directory);
      writeFileSync(join(directory, "pre-commit"), `#!/bin/sh\necho pre >> '${marker}'\n`, { mode: 0o755 });
      writeFileSync(join(directory, "post-commit"), `#!/bin/sh\necho post >> '${marker}'\n`, { mode: 0o755 });
    }
    await git(f.repo, ["config", "core.hooksPath", shared]);
    await git(f.repo, ["config", "extensions.worktreeConfig", "true"]);
    await git(f.a, ["config", "--worktree", "core.hooksPath", local]);
    await git(f.a, ["config", "--worktree", "custom.existing", "preserved"]);
    const originalSharedConfig = readFileSync(join(f.repo, ".git", "config"), "utf8");
    const hookA = await f.hooks.install(f.a, f.agentA);
    const hookB = await f.hooks.install(f.b, f.agentB);
    const aPath = await git(f.a, ["config", "core.hooksPath"]);
    const bPath = await git(f.b, ["config", "core.hooksPath"]);
    expect(aPath).not.toBe(bPath);
    expect(await git(f.repo, ["config", "core.hooksPath"])).toBe(shared);
    expect(readFileSync(join(f.repo, ".git", "config"), "utf8")).toBe(originalSharedConfig);
    expect(statSync(join(aPath, "octoswarm-hook.json")).mode & 0o777).toBe(0o600);
    await git(f.a, ["config", "--worktree", "custom.during", "new"]);
    writeFileSync(join(f.a, "own change"), "a");
    await stage(f.a);
    await commit(f.a);
    expect(readFileSync(marker, "utf8")).toBe("pre\npost\n");
    expect(await git(f.a, ["status", "--porcelain"])).toBe("");
    await hookA.cleanup();
    await hookA.cleanup();
    await hookB.cleanup();
    expect(await git(f.a, ["config", "core.hooksPath"])).toBe(local);
    expect(await git(f.b, ["config", "core.hooksPath"])).toBe(shared);
    expect(await git(f.a, ["config", "custom.existing"])).toBe("preserved");
    expect(await git(f.a, ["config", "custom.during"])).toBe("new");
    expect(existsSync(aPath)).toBe(false);
    expect(readdirSync(shared).sort()).toEqual(["post-commit", "pre-commit"]);
  });

  it("checks changes staged by the original pre-commit hook", async () => {
    const f = await fixture();
    const originalHooks = join(f.repo, ".git", "hooks");
    writeFileSync(join(originalHooks, "pre-commit"), "#!/bin/sh\necho original-hook > 'protected file'\ngit add 'protected file'\n", { mode: 0o755 });
    await f.hooks.install(f.b, f.agentB);
    f.service.coordinator.claim(f.agentA.agentId, "protected file", 60, true);
    writeFileSync(join(f.b, "unclaimed"), "ok");
    await stage(f.b);
    await expect(commit(f.b)).rejects.toThrow(/protected file/);
  });

  it("excludes generated project config and rejects force-staging it", async () => {
    const f = await fixture();
    await f.hooks.install(f.b, f.agentB, "task-b", [".cursor/mcp.json"]);
    mkdirSync(join(f.b, ".cursor"));
    writeFileSync(join(f.b, ".cursor/mcp.json"), "{}");
    expect(await git(f.b, ["status", "--porcelain"])).toBe("");
    await git(f.b, ["add", "-f", ".cursor/mcp.json"]);
    await expect(commit(f.b)).rejects.toThrow(/temporary Octoswarm CLI configuration.*Unstage/);
  });

  it("fails closed after session revocation and restores all stale hooks on resume", async () => {
    const f = await fixture();
    await f.hooks.install(f.a, f.agentA);
    await f.hooks.install(f.b, f.agentB);
    const before = await git(f.b, ["config", "core.hooksPath"]);
    const manifestText = readFileSync(join(before, "octoswarm-hook.json"), "utf8");
    writeFileSync(join(f.b, "change"), "new");
    await stage(f.b);
    await f.service.close();
    await expect(commit(f.b)).rejects.toThrow(/coordination is unavailable.*\nResume the run/);
    try { await commit(f.b); } catch (error) { expect(String(error)).not.toContain(f.agentB.token); }
    let resumedService: CoordinationService | undefined;
    let resumedHooks: CoordinationHooks | undefined;
    try {
      resumedService = await startCoordinationService({ log: new EventLog(f.eventPath, readEvents(f.eventPath)), events: readEvents(f.eventPath) });
      resumedHooks = await startCoordinationHooks(resumedService, f.artifacts);
      // Neither old task needed to relaunch to restore its checkout.
      expect(await git(f.a, ["rev-parse", "--git-path", "hooks"])).toBe(join(f.repo, ".git", "hooks"));
      expect(await git(f.b, ["rev-parse", "--git-path", "hooks"])).toBe(join(f.repo, ".git", "hooks"));
      expect(existsSync(before)).toBe(false);
      await commit(f.b);
      expect(manifestText).toContain("recoveryCommand");
    } finally { await resumedHooks?.close(); await resumedService?.close(); }
  });

  it("provides an executable offline recovery command", async () => {
    const f = await fixture();
    await f.hooks.install(f.b, f.agentB);
    const path = await git(f.b, ["config", "core.hooksPath"]);
    const manifest = JSON.parse(readFileSync(join(path, "octoswarm-hook.json"), "utf8")) as HookManifest;
    await f.service.close();
    await exec("sh", ["-c", manifest.recoveryCommand]);
    expect(existsSync(path)).toBe(false);
    writeFileSync(join(f.b, "recovered"), "yes");
    await stage(f.b);
    await commit(f.b);
  });

  it("binds hook checks to the registered session and rejects stale or other-owner credentials", async () => {
    const f = await fixture();
    await f.hooks.install(f.b, f.agentB);
    const path = await git(f.b, ["config", "core.hooksPath"]);
    const manifest = JSON.parse(readFileSync(join(path, "octoswarm-hook.json"), "utf8")) as HookManifest;
    const call = (token: string) => fetch(manifest.endpoint, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ paths: [] }),
    });
    expect((await call(f.agentB.token)).status).toBe(200);
    expect((await call(f.agentA.token)).status).toBe(401);
    expect((await call("wrong-token")).status).toBe(401);
    const replacement = f.service.registerAgent(f.agentB.agentId);
    expect((await call(f.agentB.token)).status).toBe(401);
    expect((await call(replacement.token)).status).toBe(401);
  });

  it("preserves a main-only core.worktree when enabling isolated worktree config", async () => {
    const f = await fixture();
    await git(f.repo, ["config", "core.worktree", f.repo]);
    const mainRoot = await git(f.repo, ["rev-parse", "--show-toplevel"]);
    await f.hooks.install(f.b, f.agentB);
    expect(await git(f.repo, ["rev-parse", "--show-toplevel"])).toBe(mainRoot);
    expect(await git(f.b, ["rev-parse", "--show-toplevel"])).toBe(f.b);
    expect(await git(f.repo, ["config", "--worktree", "core.worktree"])).toBe(f.repo);
    await expect(git(f.b, ["config", "core.worktree"])).rejects.toThrow();
  });

  it("honors already-enabled boolean spellings and preserves shared settings", async () => {
    const f = await fixture();
    await git(f.repo, ["config", "extensions.worktreeConfig", "yes"]);
    const original = readFileSync(join(f.repo, ".git", "config"), "utf8");
    await f.hooks.install(f.b, f.agentB);
    expect(readFileSync(join(f.repo, ".git", "config"), "utf8")).toBe(original);
  });

  it("restores other worktrees and retains recovery data if one cleanup fails", async () => {
    const f = await fixture();
    const first = await f.hooks.install(f.a, f.agentA);
    await f.hooks.install(f.b, f.agentB);
    const firstDir = await git(f.a, ["config", "core.hooksPath"]);
    const secondDir = await git(f.b, ["config", "core.hooksPath"]);
    const manifestPath = join(firstDir, "octoswarm-hook.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as HookManifest;
    const original = readFileSync(manifest.configFile);
    writeFileSync(manifest.configFile, "[invalid configuration\n");
    try {
      await expect(f.hooks.close()).rejects.toThrow(/recovery manifests were retained/);
      expect(existsSync(manifestPath)).toBe(true);
      expect(existsSync(secondDir)).toBe(false);
    } finally {
      writeFileSync(manifest.configFile, original);
      await first.cleanup();
    }
    expect(existsSync(firstDir)).toBe(false);
  });

  it("retains a fail-closed hook through shutdown until a resumed service recovers it", async () => {
    const f = await fixture();
    const hook = await f.hooks.install(f.b, f.agentB, "task-b", [".cursor/mcp.json"]);
    const hooksDir = await git(f.b, ["config", "core.hooksPath"]);
    const manifestPath = join(hooksDir, "octoswarm-hook.json");
    writeFileSync(join(f.b, "pending change"), "new");
    await stage(f.b);
    f.service.unregisterAgent(f.agentB.agentId);
    hook.retainForRecovery();
    hook.retainForRecovery();
    await f.hooks.close();
    expect(existsSync(manifestPath)).toBe(true);
    expect(await git(f.b, ["config", "core.hooksPath"])).toBe(hooksDir);
    await expect(commit(f.b)).rejects.toThrow(/coordination is unavailable.*\nResume the run/);
    // The harness repairs the CLI overlay before restarting hooks. Startup then restores
    // retained stale hooks, including worktrees that have no task to relaunch.
    const resumed = await startCoordinationHooks(f.service, f.artifacts);
    try {
      expect(existsSync(hooksDir)).toBe(false);
      expect(await git(f.b, ["rev-parse", "--git-path", "hooks"])).toBe(join(f.repo, ".git", "hooks"));
      await commit(f.b);
    } finally { await resumed.close(); }
  });
});
