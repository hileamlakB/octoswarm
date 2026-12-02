import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { runPaths } from "../src/state/run-store.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

/**
 * The merge-tier gate. In the first session it passes after 2 s, so the three finished tasks sit
 * in gating together. After the crash: `slow` waits for `release` (30 s at most), `bad` fails,
 * everything else passes.
 */
function gateScript(ctl: string): string {
  const path = join(ctl, "gate.sh");
  writeFileSync(
    path,
    `#!/bin/sh
if [ "$(cat ${ctl}/phase)" = first ]; then sleep 2; exit 0; fi
if [ -f slow.txt ]; then
  touch ${ctl}/slow-started
  i=0; while [ ! -f ${ctl}/release ] && [ $i -lt 300 ]; do sleep 0.1; i=$((i+1)); done
  touch ${ctl}/slow-finished; exit 0
fi
if [ -f bad.txt ]; then echo "bad.txt is not allowed"; exit 1; fi
exit 0
`,
  );
  return path;
}

describe("resume: tasks caught in gating are re-gated in the background", () => {
  it("dispatches ready work while re-gates are pending and applies their pass, failure and conflict", { timeout: 90_000 }, async () => {
    const repo = tempDir("octo-regate-");
    git(repo, "init", "-q", "-b", "main");
    writeFileSync(join(repo, "README.md"), "# test project\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "init");
    const base = git(repo, "rev-parse", "HEAD");

    const ctl = tempDir("octo-regate-ctl-");
    writeFileSync(join(ctl, "phase"), "first");
    const gate = gateScript(ctl);

    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "four", tasks: [task("slow"), task("bad"), task("clash"), task("later")] } : { summary: "done", goalComplete: true, tasks: [] };
    };
    const seen: { slowStarted?: boolean; slowFinished?: boolean } = {};
    const work: WorkScript = async (taskId, request, onEvent) => {
      if (taskId === "later") {
        if (readFileSync(join(ctl, "phase"), "utf8") === "first") {
          // Still running when the other three are gating, so the crash catches it in flight.
          if (!request.signal.aborted) await new Promise((resolve) => request.signal.addEventListener("abort", resolve, { once: true }));
          return "abort";
        } else {
          seen.slowStarted = await until(() => existsSync(join(ctl, "slow-started")), 20_000);
          seen.slowFinished = existsSync(join(ctl, "slow-finished"));
          writeFileSync(join(ctl, "release"), "");
        }
      }
      return defaultWork(taskId, request, onEvent);
    };

    const config: Config = structuredClone(DEFAULT_CONFIG);
    config.roles.planner = { backend: "fake", model: "fake-planner" };
    config.roles.worker = { backend: "fake", model: "fake-worker" };
    config.concurrency = 4;
    config.maxAttempts = 1;
    config.merge = { ...config.merge, conflictRetries: 0 };
    config.preflight = false;
    config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
    config.explicit = ["planner", "worker", "concurrency"];
    config.merge.mode = "gated";
    config.tests = { ...DEFAULT_CONFIG.tests, merge: [{ type: "command", run: `sh ${gate}` }] };
    // The gate's verdict depends on which one task's file is present, so it only means something per branch.
    config.merge = { ...config.merge, batch: { enabled: false, maxSize: 1 } };
    config.budget = { ...config.budget, stopGraceMinutes: 0 };
    const registry = new AdapterRegistry();
    registry.register(new FakeAdapter(plan, work));
    const options = { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };

    // A stopped run keeps its worktrees and branches, as a killed one does.
    const first = await Orchestrator.create("Regate test", options);
    const eventsPath = runPaths(first.runDir).events;
    const running = first.execute();
    const mergedThree = () => existsSync(eventsPath) && (readFileSync(eventsPath, "utf8").match(/"type":"merge_succeeded"/g) ?? []).length >= 3;
    expect(await until(mergedThree, 30_000)).toBe(true);
    first.requestStop("test crash", "SIGINT");
    const firstOutcome = await running;
    const integration = firstOutcome.integrationBranch;

    // Crash just before the first merge-tier result: slow, bad and clash gating, later running.
    const lines = readFileSync(eventsPath, "utf8").trim().split("\n");
    const crashAt = lines.findIndex((line) => line.includes('"type":"gate_result"') && line.includes('"gate":"command:'));
    expect(crashAt).toBeGreaterThan(0);
    const kept = lines.slice(0, crashAt);
    const lastStatus = (id: string) =>
      kept
        .map((line) => JSON.parse(line) as { type: string; taskId?: string; status?: string })
        .filter((event) => event.type === "task_status" && event.taskId === id)
        .at(-1)?.status;
    expect(["slow", "bad", "clash"].map(lastStatus)).toEqual(["gating", "gating", "gating"]);
    expect(lastStatus("later")).toBe("running");
    expect(kept.some((line) => line.includes('"type":"merge_started"'))).toBe(false);
    writeFileSync(eventsPath, `${kept.join("\n")}\n`);
    writeFileSync(runPaths(first.runDir).lock, "999999");

    // Put git back where it was at the crash, plus a commit that conflicts with clash's branch.
    const integrationWorktree = git(repo, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((line) => line.startsWith("worktree "))
      .map((line) => line.slice("worktree ".length))
      .find((path) => path.endsWith("/_integration"))!;
    git(integrationWorktree, "reset", "-q", "--hard", base);
    writeFileSync(join(integrationWorktree, "clash.txt"), "someone else's clash.txt\n");
    git(integrationWorktree, "add", "clash.txt");
    git(integrationWorktree, "commit", "-q", "-m", "conflicting clash.txt");
    writeFileSync(join(ctl, "phase"), "resumed");

    const resumed = await Orchestrator.open(first.runId, options);
    const outcome = await resumed.execute();

    // `later` was dispatched while slow's re-gate was still running.
    expect(seen).toEqual({ slowStarted: true, slowFinished: false });

    const events = readEvents(eventsPath).slice(crashAt);
    expect(events.find((event) => event.type === "run_resumed")).toMatchObject({ requeuedTasks: ["later"] });
    const gateResults = events.filter((event) => event.type === "gate_result" && event.gate.startsWith("command:"));
    expect(gateResults.find((event) => event.type === "gate_result" && event.taskId === "slow")).toMatchObject({ passed: true });
    expect(gateResults.find((event) => event.type === "gate_result" && event.taskId === "bad")).toMatchObject({ passed: false });
    expect(gateResults.find((event) => event.type === "gate_result" && event.taskId === "clash")).toMatchObject({ passed: true });
    const merged = events.filter((event) => event.type === "merge_succeeded").map((event) => event.taskId);
    expect(merged.sort()).toEqual(["later", "slow"]);
    expect(events.some((event) => event.type === "merge_conflict" && event.taskId === "clash")).toBe(true);

    expect(outcome.state.tasks.slow?.status).toBe("done");
    expect(outcome.state.tasks.later?.status).toBe("done");
    expect(outcome.state.tasks.bad?.status).toBe("failed");
    expect(outcome.state.tasks.clash?.status).toBe("failed");
    expect(outcome.state.tasks.clash?.reason).toContain("merge conflict in clash.txt");
    const replanned = prompts.slice(1).join("\n");
    expect(replanned).toContain("Task bad failed");
    expect(replanned).toContain("Merging clash into the integration branch conflicted");

    expect(git(repo, "show", `${integration}:slow.txt`)).toContain("slow");
    expect(git(repo, "show", `${integration}:clash.txt`)).toBe("someone else's clash.txt");
    expect(() => git(repo, "show", `${integration}:bad.txt`)).toThrow();
  });
});
