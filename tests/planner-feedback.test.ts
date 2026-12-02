import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, loadConfig, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { replanTriggers } from "../src/orchestrator/briefs.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { PlanParseError, parsePlanOutput, type PlanContext } from "../src/plan/plan-output.js";
import { foldEvents, queuedSteers } from "../src/state/run-state.js";
import { submitSteer } from "../src/steering/inbox.js";
import { FakeAdapter, commitFile, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

function makeRepo(): string {
  const repo = tempDir("octo-feedback-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(plan: PlanScript, work: WorkScript = defaultWork, configure: (config: Config) => void = () => {}) {
  const repo = makeRepo();
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  configure(config);
  const adapter = new FakeAdapter(plan, work);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { adapter, options: { repo, config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry } };
}

const task = (id: string, dependsOn: string[] = [], extra: Record<string, unknown> = {}) => ({
  id,
  title: `Build ${id}`,
  objective: `Create ${id}.txt`,
  ownedPaths: [`${id}.txt`],
  dependsOn,
  definitionOfDone: [`${id}.txt exists`],
  ...extra,
});

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => boolean, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function ofType<T extends RunEvent["type"]>(events: RunEvent[], type: T): Extract<RunEvent, { type: T }>[] {
  return events.filter((event): event is Extract<RunEvent, { type: T }> => event.type === type);
}

describe("Feedback to the planner", () => {
  it("starts a pass mid-run, forwards tailored messages to running agents and is handled exactly once", async () => {
    const prompts: string[] = [];
    let runDir = "";
    const revised = (revision: number) => ofType(readEvents(join(runDir, "events.jsonl")), "plan_revised").some((event) => event.revision === revision);
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one long task", finishWhenDone: true, tasks: [task("a")] };
      if (revision > 2) return { summary: "done", goalComplete: true };
      return { summary: "took the feedback", finishWhenDone: true, tasks: [task("c")], forward: [{ to: "a", message: "Indent with tabs from now on." }], decisions: ["Indent with tabs (user feedback)"] };
    };
    let sent = false;
    const work: WorkScript = async (taskId, request, onEvent) => {
      // The forward resumes a's session, which runs this script again.
      if (taskId === "a" && !sent) {
        sent = true;
        const steered = await waitFor(() => runDir !== "" && foldEvents(readEvents(join(runDir, "events.jsonl"))).agents["a-a1"]?.status === "running");
        expect(steered).toBe(true);
        submitSteer(runDir, { agentId: "planner", text: "Use tabs, not spaces, everywhere.", source: "cli" });
        expect(await waitFor(() => revised(2))).toBe(true);
      }
      return defaultWork(taskId, request, onEvent);
    };
    const { options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build a", options);
    runDir = orchestrator.runDir;
    const outcome = await orchestrator.execute();

    expect(outcome.status).toBe("completed");
    const withFeedback = prompts.filter((prompt) => prompt.includes("Use tabs, not spaces, everywhere."));
    expect(withFeedback).toHaveLength(1);
    expect(withFeedback[0]).toContain("The user sent you feedback");
    expect(withFeedback[0]).toMatch(/Working now:\n- `a-a1` \(task `a`\)/);

    const events = readEvents(join(runDir, "events.jsonl"));
    const second = ofType(events, "plan_revised").find((event) => event.revision === 2);
    const feedback = outcome.state.steers.find((steer) => steer.agentId === "planner");
    expect(second?.feedback).toEqual([feedback?.steerId]);
    expect(feedback).toMatchObject({ status: "acknowledged", deliveredTo: second?.agentId, handled: { revision: 2 } });
    const forward = outcome.state.steers.find((steer) => steer.source === "planner");
    expect(forward).toMatchObject({ agentId: "a-a1", status: "acknowledged", method: "resume", from: second?.agentId, text: "Indent with tabs from now on.", inReplyTo: [feedback?.steerId] });
    expect(feedback?.handled?.forwards).toEqual([forward?.steerId]);
    expect(outcome.state.agents["a-a1"]?.transcript.some((item) => item.kind === "steer" && item.steerId === forward?.steerId)).toBe(true);
    expect(outcome.state.plans.find((record) => record.revision === 2)).toMatchObject({ feedback: [feedback?.steerId], forwards: [forward?.steerId] });
    expect(ofType(events, "memory_write").some((event) => event.kind === "decision" && event.text.includes("Indent with tabs"))).toBe(true);
    // Replaying the log keeps it handled: nothing is left for another pass.
    expect(queuedSteers(foldEvents(events), "planner")).toEqual([]);
  }, 60_000);

  it("starts ready tasks in the order the planner prioritized", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "three", finishWhenDone: true, prioritize: ["z", "y"], tasks: [task("x"), task("y"), task("z")] } : { summary: "done", goalComplete: true });
    const { adapter, options } = setup(plan, defaultWork, (config) => {
      config.concurrency = 1;
    });
    const outcome = await (await Orchestrator.create("Build three", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call.startsWith("work:"))).toEqual(["work:z", "work:y", "work:x"]);
    expect(outcome.state.priority).toEqual(["z", "y"]);
  });
});

describe("Replan triggers", () => {
  it("runs a pass for decisions a worker raised, once they have been quiet", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "two", tasks: [task("d1"), task("d2", ["d1"])] };
      return revision === 2 ? { summary: "settled the database question", decisions: ["Use SQLite"], finishWhenDone: true } : { summary: "done", goalComplete: true };
    };
    const work: WorkScript = async (taskId, request, onEvent) => {
      await defaultWork(taskId, request, onEvent);
      if (taskId === "d1") {
        writeFileSync(
          join(request.cwd, "HANDOFF.md"),
          "## Summary\nBuilt d1.\n\n## Needs a decision\n- Q: Which database should d2 use?\n  Options: A) Postgres B) SQLite\n  Recommended: B, because it needs no server\n  If no answer: SQLite\n",
        );
      }
      return "handoff";
    };
    const { options } = setup(plan, work, (config) => {
      config.replan = { ...config.replan, quietSeconds: 0, onUnderutilized: false };
    });
    const outcome = await (await Orchestrator.create("Build d", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(prompts[1]).toContain("Workers raised decisions for the user");
  }, 60_000);

  it("runs a pass after every N merges when replan.afterMerges is set", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      return revision === 1 ? { summary: "chain", finishWhenDone: true, tasks: [task("p1"), task("p2", ["p1"])] } : { summary: "still on track", finishWhenDone: true };
    };
    const { options } = setup(plan, defaultWork, (config) => {
      config.replan = { ...config.replan, afterMerges: 1 };
    });
    const outcome = await (await Orchestrator.create("Build p", options)).execute();
    expect(outcome.status).toBe("completed");
    expect(prompts.some((prompt) => prompt.includes("1 task has merged since your last pass (replan.afterMerges)"))).toBe(true);
    expect(prompts[0]).toContain("- every 1 merge into the integration branch");
  }, 60_000);

  it("lists only the built-in triggers plus the ones configured", () => {
    expect(replanTriggers(undefined)).not.toContain("mail");
    const all = replanTriggers({ onMail: true, onDecisions: true, onUnderutilized: true, quietSeconds: 30, afterMerges: 5 });
    expect(all).toContain("orchestrator mail (once no new mail has come for 30s)");
    expect(all).toContain("every 5 merges");
  });

  it("parses the replan config and has no merge trigger by default", () => {
    expect(DEFAULT_CONFIG.replan).toEqual({ onMail: true, onDecisions: true, onUnderutilized: true, quietSeconds: 60 });
    const dir = tempDir("octo-replan-");
    writeFileSync(join(dir, "good.json"), JSON.stringify({ replan: { afterMerges: 3, onMail: false } }));
    expect(loadConfig(dir, join(dir, "good.json")).config.replan).toEqual({ onMail: false, onDecisions: true, onUnderutilized: true, quietSeconds: 60, afterMerges: 3 });
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ replan: { afterMerges: 0 } }));
    expect(() => loadConfig(dir, join(dir, "bad.json"))).toThrow(/replan.afterMerges/);
  });
});

describe("Planner actions on finished work", () => {
  it("merges a blocked task's branch as it stands when the planner accepts it", async () => {
    const plan: PlanScript = (revision) =>
      revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [task("k")] } : { summary: "good enough", finishWhenDone: true, accept: [{ task: "k", reason: "the parser works; only docs are missing" }] };
    const work: WorkScript = async (_taskId, request) => {
      await commitFile(request.cwd, "parser.txt", "parser\n");
      writeFileSync(join(request.cwd, "BLOCKED.md"), "## Summary\nThe parser works, but I cannot reach the docs site.\n");
      return "blocked";
    };
    const { adapter, options } = setup(plan, work);
    const orchestrator = await Orchestrator.create("Build k", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call === "work:k")).toHaveLength(1);
    expect(outcome.state.tasks.k?.status).toBe("done");
    expect(outcome.state.tasks.k?.reason).toContain("merged as it was: accepted by the planner");
    const events = readEvents(join(orchestrator.runDir, "events.jsonl"));
    expect(ofType(events, "attempt_salvaged")).toEqual([expect.objectContaining({ taskId: "k", accepted: true, commits: 1 })]);
    expect(ofType(events, "merge_succeeded").map((event) => event.taskId)).toEqual(["k"]);
    expect(ofType(events, "plan_revised")[1]?.accepted).toEqual([{ taskId: "k", reason: "the parser works; only docs are missing" }]);
  }, 60_000);

  it("compacts decisions.md into the planner's shorter list", async () => {
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one", tasks: [task("t1")], decisions: ["Use A", "Use A, again", "Use B for storage"] };
      return { summary: "compacted", goalComplete: true, compactDecisions: ["Use A everywhere and B for storage", "t1 uses plain text files"] };
    };
    const { options } = setup(plan, defaultWork, (config) => {
      config.cleanup = "never";
    });
    const orchestrator = await Orchestrator.create("Build t1", options);
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    const path = /decisions\.md now holds 4 entries \(\d+ characters\) at `([^`]+)`/.exec(prompts[1] ?? "")?.[1];
    expect(path).toBeDefined();
    const text = readFileSync(path as string, "utf8");
    expect(text).toContain("- [plan r2] Use A everywhere and B for storage");
    expect(text).not.toContain("Use A, again");
    const second = ofType(readEvents(join(orchestrator.runDir, "events.jsonl")), "plan_revised")[1];
    expect(second?.compactedDecisions).toMatchObject({ before: 4, after: 2 });
  }, 60_000);
});

describe("Planner output for feedback and finished work", () => {
  const context = (): PlanContext => ({ revision: 2, existingTaskIds: new Set(["old"]), profiles: new Set(["worker"]) });
  const output = (body: object) => `\`\`\`json\n${JSON.stringify({ summary: "s", ...body })}\n\`\`\``;

  it("parses forward, prioritize, accept and compactDecisions", () => {
    const plan = parsePlanOutput(
      output({ tasks: [task("n")], forward: [{ to: "old", message: " Use tabs. " }], prioritize: ["n", "old"], accept: [{ task: "old", reason: "fine" }], compactDecisions: ["one", " "] }),
      context(),
    );
    expect(plan.forward).toEqual([{ to: "old", message: "Use tabs." }]);
    expect(plan.prioritize).toEqual(["n", "old"]);
    expect(plan.accept).toEqual([{ task: "old", reason: "fine" }]);
    expect(plan.compactDecisions).toEqual(["one"]);
    expect(parsePlanOutput(output({ compactDecisions: null, forward: null }), context())).toMatchObject({ compactDecisions: undefined, forward: [] });
  });

  it("rejects malformed or unknown references", () => {
    expect(() => parsePlanOutput(output({ forward: [{ to: "old" }] }), context())).toThrow(PlanParseError);
    expect(() => parsePlanOutput(output({ prioritize: ["nope"] }), context())).toThrow(/prioritize references unknown task nope/);
    expect(() => parsePlanOutput(output({ accept: [{ task: "nope" }] }), context())).toThrow(/accept references unknown task nope/);
    expect(() => parsePlanOutput(output({ compactDecisions: [] }), context())).toThrow(/compactDecisions must list/);
  });
});
