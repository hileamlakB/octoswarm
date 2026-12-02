import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvents } from "../src/events/log.js";
import { RunStateUnreadableError, findRunSummary, listRuns, scanRuns } from "../src/state/run-store.js";
import { tempDir } from "./helpers.js";

const demo = join(import.meta.dirname, "..", "examples", "demo");
const demoRunId = readEvents(join(demo, "events.jsonl")).find((event) => event.type === "run_started")?.runId ?? "demo";

function repoWith(runs: { demo?: boolean; broken?: string[] }): string {
  const repo = tempDir("octo-unreadable-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  if (runs.demo) {
    const dir = join(repo, ".octoswarm", "runs", demoRunId);
    mkdirSync(dir, { recursive: true });
    copyFileSync(join(demo, "manifest.json"), join(dir, "manifest.json"));
    copyFileSync(join(demo, "events.jsonl"), join(dir, "events.jsonl"));
  }
  for (const runId of runs.broken ?? []) {
    const dir = join(repo, ".octoswarm", "runs", runId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "events.jsonl"), "\0\0\0\0\n\0\0\0\n");
  }
  return repo;
}

function cli(repo: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((done) => {
    execFile(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), ...args, "--repo", repo], { env: { PATH: process.env.PATH ?? "", HOME: repo } }, (error, stdout, stderr) => {
      done({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr });
    });
  });
}

describe("runs whose state cannot be read", () => {
  it("are never taken for no run: the latest run throws, older ones are left out", () => {
    const latest = repoWith({ demo: true, broken: ["20991231-000000-broken"] });
    expect(() => listRuns(latest)).toThrow(RunStateUnreadableError);
    expect(() => findRunSummary(latest)).toThrow(/not a missing run/);
    expect(listRuns(latest, { skipUnreadable: true }).map((run) => run.runId)).toEqual([demoRunId]);
    expect(scanRuns(latest).unreadable.map((run) => run.runId)).toEqual(["20991231-000000-broken"]);

    const older = repoWith({ demo: true, broken: ["20000101-000000-broken"] });
    expect(listRuns(older).map((run) => run.runId)).toEqual([demoRunId]);
    expect(() => findRunSummary(older, "20000101-000000-broken")).toThrow(RunStateUnreadableError);
  });

  it("make the CLI exit 3, distinct from no run (4)", { timeout: 60_000 }, async () => {
    const broken = repoWith({ demo: true, broken: ["20991231-000000-broken"] });
    const status = await cli(broken, "status");
    expect(status.code).toBe(3);
    expect(status.stderr).toContain("not a missing run");
    const json = await cli(broken, "status", "--json");
    expect(json.code).toBe(3);
    expect(JSON.parse(json.stdout)).toMatchObject({ status: "unreadable", runId: "20991231-000000-broken" });
    const run = await cli(broken, "run", "do something");
    expect(run.code).toBe(3);
    const runs = await cli(broken, "runs");
    expect(runs.code).toBe(0);
    expect(runs.stdout).toMatch(/20991231-000000-broken {2}unreadable/);

    const empty = repoWith({});
    const none = await cli(empty, "status", "--json");
    expect(none.code).toBe(4);
    expect(JSON.parse(none.stdout)).toEqual({ status: "none" });
    expect((await cli(empty, "status")).code).toBe(4);

    const fine = await cli(repoWith({ demo: true }), "status", "--json");
    expect(fine.code).toBe(0);
    expect(JSON.parse(fine.stdout)).toMatchObject({ runId: demoRunId, status: "completed", live: false });
  });
});
