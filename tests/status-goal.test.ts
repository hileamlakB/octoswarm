import { execFile, execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { readEvents } from "../src/events/log.js";
import { goalHeadline } from "../src/state/goal.js";
import { tempDir } from "./helpers.js";

const exec = promisify(execFile);
const demo = join(import.meta.dirname, "..", "examples", "demo");

const LONG_GOAL = [
  "Build a `todo` CLI in TypeScript with add, list and done commands. Store items in a JSON file.",
  "",
  "Requirements:",
  "- tests for every command",
  "- a README section on usage",
].join("\n");

describe("goal titles", () => {
  it("uses the first line or sentence, without backticks", () => {
    expect(goalHeadline(LONG_GOAL)).toBe("Build a todo CLI in TypeScript with add, list and done commands");
    expect(goalHeadline("\n\n  Fix the login bug\nMore context")).toBe("Fix the login bug");
  });

  it("truncates a long first line", () => {
    const title = goalHeadline("x".repeat(200), 40);
    expect(title).toHaveLength(40);
    expect(title.endsWith("\u2026")).toBe(true);
  });
});

describe("status", () => {
  it("prints the run title and a one-line summary instead of the raw goal", async () => {
    const repo = tempDir("octo-status-goal-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const events = readEvents(join(demo, "events.jsonl")).map((event) => (event.type === "run_started" ? { ...event, goal: LONG_GOAL } : event));
    const runId = events.find((event) => event.type === "run_started")?.runId ?? "demo";
    const runDir = join(repo, ".octoswarm", "runs", runId);
    mkdirSync(runDir, { recursive: true });
    copyFileSync(join(demo, "manifest.json"), join(runDir, "manifest.json"));
    writeFileSync(join(runDir, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);

    const { stdout } = await exec(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "status", "--repo", repo], { env: { PATH: process.env.PATH ?? "", HOME: repo } });
    expect(stdout).toContain("  title: Build a todo CLI in TypeScript with add, list and done\u2026\n");
    expect(stdout).toContain("  goal: Store items in a JSON file.\n");
    expect(stdout).not.toContain("Requirements");
  });

  it("shows the last recorded memory, disk and admission while the run is running", async () => {
    const repo = tempDir("octo-status-res-");
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    const events = readEvents(join(demo, "events.jsonl")).filter((event) => event.type !== "run_finished") as unknown as Record<string, unknown>[];
    const GB = 1024 ** 3;
    events.push({
      type: "resource_status",
      seq: Number(events.at(-1)?.seq) + 1,
      ts: "2026-10-19T09:20:00.000Z",
      level: "soft",
      source: "cgroup",
      memory: { usedBytes: 12 * GB, limitBytes: 57 * GB },
      cpu: { cores: 32, load1: 4 },
      pids: {},
      disk: [{ path: "/srv/repo", freeBytes: 18 * GB, totalBytes: 581 * GB, floorBytes: 20 * GB }],
      runningAgents: 3,
      queuedTasks: 2,
      queuedSpawns: 0,
    });
    const runId = String(events.find((event) => event.type === "run_started")?.runId ?? "demo");
    const runDir = join(repo, ".octoswarm", "runs", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);

    const { stdout } = await exec(process.execPath, ["--import", "tsx", resolve("src/cli.ts"), "status", "--repo", repo], { env: { PATH: process.env.PATH ?? "", HOME: repo } });
    expect(stdout).toContain("  resources: memory 21% of 57 GB, disk 18 GB free of 581 GB on /srv/repo (under the 20 GB floor), admission paused (soft) as of 09:20:00Z\n");
  });
});
