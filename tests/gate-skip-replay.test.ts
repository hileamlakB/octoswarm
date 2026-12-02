import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { checkGates, type CheckedGate } from "../src/orchestrator/gating.js";
import type { RunContext } from "../src/orchestrator/context.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { createRunState, foldEvents, gatePassKey, type RunState } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

type Draft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq" | "ts"> : never) : never;
const at = (minute: number): string => new Date(Date.UTC(2026, 9, 19, 12, minute)).toISOString();
const events = (...drafts: [number, Draft][]): RunEvent[] => drafts.map(([minute, draft], index) => ({ ...draft, seq: index + 1, ts: at(minute) }) as RunEvent);

const started: Draft = {
  type: "run_started",
  runId: "r",
  goal: "g",
  repo: "/r",
  baseSha: "a",
  integrationBranch: "octoswarm/r",
  concurrency: 1,
  budget: {},
};

const gate = "command: pnpm test";
const tree = "deadbeef00000000000000000000000000000000";

function makeRepo(): string {
  const repo = tempDir("octo-gate-skip-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# root\n");
  mkdirSync(join(repo, "docs"), { recursive: true });
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "docs", "readme.md"), "# docs\n");
  writeFileSync(join(repo, "src", "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function commitOn(repo: string, branch: string, edits: Record<string, string>): void {
  try {
    execFileSync("git", ["checkout", "-q", branch], { cwd: repo });
  } catch {
    execFileSync("git", ["checkout", "-q", "-b", branch], { cwd: repo });
  }
  for (const [path, content] of Object.entries(edits)) writeFileSync(join(repo, path), content);
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", branch], { cwd: repo });
}

function fakeContext(state: RunState = createRunState()): RunContext {
  return {
    state,
    gateProcesses: () => undefined,
    stopController: new AbortController(),
  } as unknown as RunContext;
}

describe("gate skip replay", () => {
  it("does not record gatePasses for skipped gate_result or completion_gate", () => {
    const skippedMerge = foldEvents(
      events(
        [0, started],
        [
          1,
          {
            type: "gate_result",
            taskId: "t1",
            gate,
            passed: true,
            detail: "skipped",
            tree,
            skipped: true,
            reason: "paths",
          },
        ],
      ),
    );
    expect(skippedMerge.gatePasses[gatePassKey(gate, tree)]).toBeUndefined();

    const passedMerge = foldEvents(
      events(
        [0, started],
        [1, { type: "gate_result", taskId: "t1", gate, passed: true, detail: "ok", tree }],
      ),
    );
    expect(passedMerge.gatePasses[gatePassKey(gate, tree)]).toBe(2);

    const skippedCompletion = foldEvents(
      events(
        [0, started],
        [
          1,
          {
            type: "completion_gate",
            gate,
            passed: true,
            detail: "skipped",
            sha: "abc",
            tree,
            skipped: true,
            reason: "paths",
          },
        ],
      ),
    );
    expect(skippedCompletion.gatePasses[gatePassKey(gate, tree)]).toBeUndefined();

    const passedCompletion = foldEvents(
      events(
        [0, started],
        [1, { type: "completion_gate", gate, passed: true, detail: "ok", sha: "abc", tree }],
      ),
    );
    expect(passedCompletion.gatePasses[gatePassKey(gate, tree)]).toBe(2);
  });

  it("still records gatePasses for old-format gate_result without skip fields", () => {
    const state = foldEvents(
      events([0, started], [1, { type: "gate_result", taskId: "t1", gate, passed: true, detail: "exit 0", tree }]),
    );
    expect(state.gatePasses[gatePassKey(gate, tree)]).toBe(2);
  });
});

describe("gate skip log lines", () => {
  const base = { seq: 4, ts: "2026-10-19T12:00:00.000Z" };

  it("shows skipped merge gates with name and path hint", () => {
    const [line] = runEventLines({
      ...base,
      type: "gate_result",
      taskId: "t1",
      gate,
      name: "unit tests",
      passed: true,
      detail: "",
      skipped: true,
      reason: "paths",
    });
    expect(line?.text).toContain("skipped");
    expect(line?.text).toContain("unit tests");
    expect(line?.text).toContain("(no changed file matches its paths)");
    expect(line?.text).not.toContain(gate);
  });

  it("shows skipped completion gates", () => {
    const [line] = runEventLines({
      ...base,
      type: "completion_gate",
      gate,
      passed: true,
      detail: "",
      sha: "abc",
      skipped: true,
      reason: "paths",
    });
    expect(line?.text).toContain("skipped");
    expect(line?.text).toContain("no changed file matches its paths");
  });
});

describe("checkGates path filtering", () => {
  const configs = [{ type: "command" as const, run: "exit 1", paths: ["src/**"] }];

  it("skips when the diff touches no matching paths and runs when src changes", async () => {
    const repo = makeRepo();
    commitOn(repo, "task-docs", { "docs/readme.md": "# docs updated\n" });

    const skipped: CheckedGate[] = [];
    const docsOnly = await checkGates(
      fakeContext(),
      configs,
      { taskId: "task-docs", worktree: repo, baseRef: "main", env: { PATH: process.env.PATH ?? "" } },
      (checked) => skipped.push(checked),
    );
    expect(docsOnly).toBeUndefined();
    expect(skipped).toHaveLength(1);
    expect(skipped[0]).toMatchObject({ skipped: true, reused: false, result: { passed: true } });

    execFileSync("git", ["checkout", "-q", "main"], { cwd: repo });
    commitOn(repo, "task-src", { "src/a.ts": "export const a = 2;\n" });

    const ran: CheckedGate[] = [];
    const failed = await checkGates(
      fakeContext(),
      configs,
      { taskId: "task-src", worktree: repo, baseRef: "main", env: { PATH: process.env.PATH ?? "" } },
      (checked) => ran.push(checked),
    );
    expect(failed?.result.passed).toBe(false);
    expect(ran).toHaveLength(1);
    expect(ran[0]?.skipped).toBeFalsy();
  });
});
