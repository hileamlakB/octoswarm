import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "./helpers.js";

const SCRIPT = join(import.meta.dirname, "..", "scripts", "deploy-remote.sh");

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

/** A repository with one commit holding `files` (path -> content). */
function repoWith(files: Record<string, string>): { dir: string; sha: string } {
  const dir = tempDir("deploy-repo-");
  git(dir, "init", "-q");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "user.name", "Test");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    writeFileSync(join(dir, path), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "init");
  return { dir, sha: git(dir, "rev-parse", "HEAD") };
}

const GOOD_TREE = { "package.json": "{\"name\":\"app\"}\n", "src/index.ts": "export {};\n", "README.md": "app\n" };

/** Fake ssh and rsync that log each call (and ssh's stdin) instead of touching the network. */
function fakeRemote(preflightOutput = ""): { bin: string; log: string; key: string } {
  const bin = tempDir("deploy-bin-");
  const log = join(bin, "calls.log");
  writeFileSync(
    join(bin, "ssh"),
    `#!/usr/bin/env bash\necho "ssh $*" >> ${JSON.stringify(log)}\ninput=$(cat)\nprintf '%s\\n' "$input" >> ${JSON.stringify(log)}\n` +
      `case "$input" in *ALREADY_LIVE*) printf '%s' ${JSON.stringify(preflightOutput)} ;; esac\n`,
  );
  writeFileSync(join(bin, "rsync"), `#!/usr/bin/env bash\necho "rsync $*" >> ${JSON.stringify(log)}\n`);
  chmodSync(join(bin, "ssh"), 0o755);
  chmodSync(join(bin, "rsync"), 0o755);
  const key = join(bin, "deploy.pem");
  writeFileSync(key, "not a real key\n");
  return { bin, log, key };
}

const REQUIRED = (key: string) => [
  "--host", "deploy@203.0.113.7",
  "--key", key,
  "--target", "/srv/octoswarm/dashboard",
  "--tmux", "dash",
  "--port", "4318",
  "--command", "node dist/cli.js serve --port 4318 --name 'it''s ours'",
];

function deploy(cwd: string, args: string[], bin?: string) {
  const env = { ...process.env, PATH: bin ? `${bin}:${process.env.PATH}` : process.env.PATH };
  const result = spawnSync("bash", [SCRIPT, ...args], { cwd, env, encoding: "utf8" });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

function calls(log: string): string {
  return existsSync(log) ? readFileSync(log, "utf8") : "";
}

describe("scripts/deploy-remote.sh export checks", () => {
  it("dry run exports the commit, passes the checks and prints the plan without contacting the host", () => {
    const repo = repoWith(GOOD_TREE);
    const remote = fakeRemote();
    const { status, out } = deploy(repo.dir, [...REQUIRED(remote.key), "--dry-run"], remote.bin);
    expect(status, out).toBe(0);
    expect(out).toContain(`exporting ${repo.sha.slice(0, 12)}`);
    expect(out).toContain("export checks passed (3 files, package.json and src/ present)");
    expect(out).toContain(`/srv/octoswarm/dashboard/releases/${repo.sha}`);
    expect(out).toContain(`current -> releases/${repo.sha}`);
    expect(out).toContain("rsync -az --delete");
    expect(out).toContain("tmux session 'dash'");
    expect(calls(remote.log)).toBe("");
  });

  it("refuses an export without package.json and never runs rsync or ssh", () => {
    const repo = repoWith({ "src/index.ts": "export {};\n" });
    const remote = fakeRemote();
    for (const extra of [["--dry-run"], []]) {
      const { status, out } = deploy(repo.dir, [...REQUIRED(remote.key), ...extra], remote.bin);
      expect(status).not.toBe(0);
      expect(out).toContain("has no package.json; refusing to deploy");
      expect(out).not.toContain("export checks passed");
    }
    expect(calls(remote.log)).toBe("");
  });

  it("refuses an export without src/ and never runs rsync or ssh", () => {
    const repo = repoWith({ "package.json": "{}\n", "lib/index.js": "\n" });
    const remote = fakeRemote();
    const { status, out } = deploy(repo.dir, REQUIRED(remote.key), remote.bin);
    expect(status).not.toBe(0);
    expect(out).toContain("has no src/ directory; refusing to deploy");
    expect(calls(remote.log)).toBe("");
  });

  it("refuses an empty export and never runs rsync or ssh", () => {
    const repo = repoWith({});
    const remote = fakeRemote();
    const { status, out } = deploy(repo.dir, REQUIRED(remote.key), remote.bin);
    expect(status).not.toBe(0);
    expect(out).toContain("is empty; refusing to deploy");
    expect(calls(remote.log)).toBe("");
  });

  it("ships only committed files", () => {
    const repo = repoWith(GOOD_TREE);
    writeFileSync(join(repo.dir, "src", "scratch.ts"), "uncommitted\n");
    const { status, out } = deploy(repo.dir, [...REQUIRED("/unused"), "--dry-run"]);
    expect(status, out).toBe(0);
    expect(out).toContain("uncommitted changes; only commit");
    expect(out).toContain("(3 files,");
  });

  it("deploys an older ref when asked", () => {
    const repo = repoWith(GOOD_TREE);
    writeFileSync(join(repo.dir, "src", "more.ts"), "export {};\n");
    git(repo.dir, "add", "-A");
    git(repo.dir, "commit", "-q", "-m", "more");
    const { status, out } = deploy(repo.dir, [...REQUIRED("/unused"), "--dry-run", "--ref", repo.sha]);
    expect(status, out).toBe(0);
    expect(out).toContain(`releases/${repo.sha}`);
    expect(out).toContain("(3 files,");
  });

  it.each([
    [["--port", "43a8"], "--port must be a number"],
    [["--port", "70000"], "between 1 and 65535"],
    [["--tmux", "dash;rm"], "--tmux may only contain"],
    [["--target", "relative/dir"], "must be an absolute path"],
    [["--target", "/srv"], "too close to /"],
    [["--target", "/"], "too close to /"],
    [["--target", "/srv/../etc"], "must be a plain path"],
    [["--target", "/srv/my app"], "must be a plain path"],
    [["--health-path", "health"], "must start with /"],
    [["--ref", "no-such-ref"], "cannot resolve 'no-such-ref'"],
  ])("rejects bad parameters: %j", (override, message) => {
    const repo = repoWith(GOOD_TREE);
    const args = [...REQUIRED("/unused"), "--dry-run", ...override];
    const { status, out } = deploy(repo.dir, args);
    expect(status).not.toBe(0);
    expect(out).toContain(message);
  });

  it("lists every missing required option", () => {
    const repo = repoWith(GOOD_TREE);
    const { status, out } = deploy(repo.dir, ["--host", "h", "--dry-run"]);
    expect(status).toBe(1);
    expect(out).toContain("missing required option(s): --key --target --tmux --port --command");
  });

  it("requires the key file outside dry runs", () => {
    const repo = repoWith(GOOD_TREE);
    const { status, out } = deploy(repo.dir, REQUIRED("/nonexistent/key.pem"));
    expect(status).not.toBe(0);
    expect(out).toContain("--key file not found");
  });
});

describe("scripts/deploy-remote.sh remote sequence", () => {
  it("runs preflight, then rsync --delete into the release dir, then the remote build and swap", () => {
    const repo = repoWith(GOOD_TREE);
    const remote = fakeRemote();
    const { status, out } = deploy(repo.dir, REQUIRED(remote.key), remote.bin);
    expect(status, out).toBe(0);
    const log = calls(remote.log);
    const preflight = log.indexOf('mkdir -p "$TARGET/releases"');
    const rsync = log.indexOf("rsync -az --delete");
    const build = log.indexOf('bash -c "$BUILD_COMMAND"');
    expect(preflight).toBeGreaterThan(-1);
    expect(rsync).toBeGreaterThan(preflight);
    expect(build).toBeGreaterThan(rsync);
    expect(log).toMatch(new RegExp(`rsync .*--exclude /node_modules/ --exclude /dist/ .*/export/ deploy@203\\.0\\.113\\.7:/srv/octoswarm/dashboard/releases/${repo.sha}/`));
    expect(log).toContain("TARGET=/srv/octoswarm/dashboard");
    expect(log).toContain(`SHA=${repo.sha}`);
    expect(log).toContain("TMUX_NAME=dash");
    expect(log).toContain("RUN_COMMAND=node\\ dist/cli.js\\ serve\\ --port\\ 4318\\ --name\\ \\'it\\'\\'s\\ ours\\'");
    expect(log).toContain("mv -T current.next current");
    expect(log).toContain("rolling back");
    expect(log).not.toContain("not a real key");
    expect(out).toContain(`${repo.sha.slice(0, 12)} is live in /srv/octoswarm/dashboard`);
  });

  it("stops after preflight when the commit is already live", () => {
    const repo = repoWith(GOOD_TREE);
    const remote = fakeRemote("ALREADY_LIVE");
    const { status, out } = deploy(repo.dir, REQUIRED(remote.key), remote.bin);
    expect(status, out).toBe(0);
    expect(out).toContain("is already live");
    expect(calls(remote.log)).not.toContain("rsync");
  });
});
