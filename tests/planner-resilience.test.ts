import { execFileSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeStreamParser } from "../src/agents/claude-code.js";
import type { AgentAdapter, AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { DRAIN_IDLE_MS, runCliAgent } from "../src/agents/process.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { readEvents } from "../src/events/log.js";
import { Orchestrator, planRetry } from "../src/orchestrator/orchestrator.js";
import { foldEvents } from "../src/state/run-state.js";
import { submitSteer } from "../src/steering/inbox.js";
import { FakeAdapter, defaultWork, type PlanScript, type WorkScript } from "./fake-adapter.js";
import { tempDir } from "./helpers.js";

const SESSION = "sess-noresult";
const planJson = { summary: "lifted the cap", choices: [], tasks: [] };
const planMessage = `Freeze lifted.\n\`\`\`json\n${JSON.stringify(planJson)}\n\`\`\``;
const assistant = (id: string, block: object) => ({ type: "assistant", parent_tool_use_id: null, session_id: SESSION, message: { id, content: [block] } });
const result = (text: string) => ({ type: "result", subtype: "success", session_id: SESSION, result: text, total_cost_usd: 0.1 });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check: () => boolean, ms = 20_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await sleep(25);
  }
  return check();
}

function makeRepo(): string {
  const repo = tempDir("octo-planres-");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  writeFileSync(join(repo, "README.md"), "# test project\n");
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

function setup(adapter: AgentAdapter, configure: (config: Config) => void = () => {}) {
  const config = structuredClone(DEFAULT_CONFIG);
  config.roles.planner = { backend: "fake", model: "fake-planner" };
  config.roles.worker = { backend: "fake", model: "fake-worker" };
  config.preflight = false;
  config.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  config.explicit = ["planner", "worker"];
  config.recovery = { ...config.recovery, retryBaseSeconds: 0 };
  configure(config);
  const registry = new AdapterRegistry();
  registry.register(adapter);
  return { repo: makeRepo(), config, env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
}

const task = (id: string) => ({ id, title: `Build ${id}`, objective: `Create ${id}.txt`, ownedPaths: [`${id}.txt`], dependsOn: [], definitionOfDone: [`${id}.txt exists`] });

describe("Claude stream without a result record (GHOSTLINE planner-64/65)", () => {
  it("keeps the last top-level assistant message as the answer and flags the missing result", () => {
    const parser = new ClaudeStreamParser();
    parser.feed({ type: "system", subtype: "init", session_id: SESSION, model: "m" });
    parser.feed(assistant("m1", { type: "text", text: "Reading the plan." }));
    parser.feed(assistant("m1", { type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }));
    parser.feed({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] } });
    parser.feed(assistant("m2", { type: "thinking", thinking: "" }));
    parser.feed(assistant("m2", { type: "text", text: planMessage }));
    parser.feed({ type: "assistant", parent_tool_use_id: "toolu_sub", message: { id: "s1", content: [{ type: "text", text: "subagent text" }] } });
    expect(parser.finish()).toMatchObject({ ok: false, error: "No result record", resultMissing: true, finalText: planMessage });
  });

  it("a result record still decides when it arrives", () => {
    const parser = new ClaudeStreamParser();
    parser.feed(assistant("m1", { type: "text", text: "draft" }));
    parser.feed(result("final"));
    const finished = parser.finish();
    expect(finished).toMatchObject({ ok: true, finalText: "final" });
    expect(finished.resultMissing).toBeUndefined();
  });
});

/* A fake CLI: prints the plan message, exits; a detached grandchild keeps stdout open and prints the result late. */
const FAKE_CLI = `#!${process.execPath}
const { spawn } = require("node:child_process");
const out = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
out({ type: "system", subtype: "init", session_id: "${SESSION}", model: "m" });
out(${JSON.stringify(assistant("m1", { type: "text", text: planMessage }))});
const late = ${JSON.stringify(JSON.stringify(result(planMessage)))};
spawn(process.execPath, ["-e", "setTimeout(() => process.stdout.write(" + JSON.stringify(late + "\\n") + "), Number(process.env.LATE_MS)); setTimeout(() => {}, Number(process.env.HOLD_MS));"], { detached: true, stdio: ["ignore", "inherit", "ignore"] }).unref();
process.exit(Number(process.env.EXIT_CODE ?? 0));
`;

function fakeCli(): string {
  const path = join(tempDir("octo-fakecli-"), "fake-claude");
  writeFileSync(path, FAKE_CLI);
  chmodSync(path, 0o755);
  return path;
}

function request(dir: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    agentId: "planner-x",
    prompt: "plan",
    cwd: dir,
    readOnly: true,
    rawLogPath: join(dir, "raw.jsonl"),
    signal: new AbortController().signal,
    env: { PATH: process.env.PATH ?? "" },
    profile: { backend: "claude-code", model: "m" },
    ...extra,
  } as AgentRunRequest;
}

function busyWait(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* an orchestrator stalled on disk writes */
  }
}

describe("draining output after the CLI exits", () => {
  it("reads a result record that arrives while the event loop was stalled past the drain timer", async () => {
    const dir = tempDir("octo-drain-");
    const env = { PATH: process.env.PATH ?? "", LATE_MS: "400", HOLD_MS: String(DRAIN_IDLE_MS * 3) };
    const outcome = await runCliAgent(
      { command: fakeCli(), args: [], env },
      new ClaudeStreamParser(),
      request(dir, { processLifecycle: { onSpawn: () => undefined, onExit: () => setImmediate(() => busyWait(DRAIN_IDLE_MS + 1000)) } } as Partial<AgentRunRequest>),
      () => undefined,
    );
    expect(outcome).toMatchObject({ ok: true, finalText: planMessage });
    expect(outcome.resultMissing).toBeUndefined();
    expect(readFileSync(join(dir, "raw.jsonl"), "utf8")).toContain('"type":"result"');
  }, 30_000);

  it("a clean exit without a result record keeps the last message and succeeds", async () => {
    const dir = tempDir("octo-drain-");
    const env = { PATH: process.env.PATH ?? "", LATE_MS: "600000", HOLD_MS: "100" };
    const outcome = await runCliAgent({ command: fakeCli(), args: [], env }, new ClaudeStreamParser(), request(dir), () => undefined);
    expect(outcome).toMatchObject({ ok: true, resultMissing: true, finalText: planMessage });
  }, 30_000);

  it("a failed exit without a result record still fails, with the last message kept", async () => {
    const dir = tempDir("octo-drain-");
    const env = { PATH: process.env.PATH ?? "", LATE_MS: "600000", HOLD_MS: "100", EXIT_CODE: "1" };
    const outcome = await runCliAgent({ command: fakeCli(), args: [], env }, new ClaudeStreamParser(), request(dir), () => undefined);
    expect(outcome).toMatchObject({ ok: false, resultMissing: true, finalText: planMessage, error: "No result record" });
  }, 30_000);
});

/** FakeAdapter, except chosen planner calls end like planner-64/65: no result record. */
class NoResultPlanner extends FakeAdapter {
  planCalls = 0;
  constructor(
    plan: PlanScript,
    work: WorkScript,
    private readonly mode: (call: number, revision: number) => "ok" | "lost-result" | "dead",
  ) {
    super(plan, work);
  }

  override async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    const answer = await super.run(request, onEvent);
    if (!request.readOnly || request.prompt.startsWith("Reply with the single word OK")) return answer;
    const revision = Number(/# Planning \(revision (\d+)\)/.exec(request.prompt)?.[1] ?? 0);
    const mode = this.mode(++this.planCalls, revision);
    if (mode === "ok") return answer;
    const finalText = mode === "lost-result" ? answer.finalText : "Reading the task table.";
    return { ...answer, ok: false, exitCode: null, signal: "SIGKILL", error: "No result record", resultMissing: true, finalText };
  }
}

describe("planner passes that end without a result record", () => {
  const saved = { ...planRetry };
  afterEach(() => Object.assign(planRetry, saved));

  it("accepts the plan from the last message when the result record is lost", async () => {
    const plan: PlanScript = (revision) => (revision === 1 ? { summary: "one", finishWhenDone: true, tasks: [task("a")] } : { summary: "done", goalComplete: true });
    const adapter = new NoResultPlanner(plan, defaultWork, () => "lost-result");
    const orchestrator = await Orchestrator.create("Build a", setup(adapter));
    const outcome = await orchestrator.execute();
    expect(outcome.status).toBe("completed");
    expect(adapter.calls.filter((call) => call.startsWith("plan:"))).toEqual(["plan:1"]);
    expect(outcome.state.tasks.a?.status).toBe("done");
  }, 60_000);

  it("a failed pass keeps the run and its agents going, and pending feedback triggers a prompt retry", async () => {
    planRetry.baseMs = 300;
    let runDir = "";
    let release = false;
    const prompts: string[] = [];
    const plan: PlanScript = (revision, prompt) => {
      prompts.push(prompt);
      if (revision === 1) return { summary: "one long task", finishWhenDone: true, tasks: [task("a")] };
      if (revision === 2) return { summary: "took the feedback", finishWhenDone: true, tasks: [task("c")] };
      return { summary: "done", goalComplete: true };
    };
    // Revision 2's first pass (two attempts) dies before writing a plan, like planner-64 and planner-65.
    const adapter = new NoResultPlanner(
      plan,
      async (taskId, request, onEvent) => {
        if (taskId === "a") await waitFor(() => release, 30_000);
        return defaultWork(taskId, request, onEvent);
      },
      (call, revision) => (revision === 2 && call <= 3 ? "dead" : "ok"),
    );
    const orchestrator = await Orchestrator.create("Build a", setup(adapter));
    runDir = orchestrator.runDir;
    const running = orchestrator.execute();
    const state = () => foldEvents(readEvents(join(runDir, "events.jsonl")));
    expect(await waitFor(() => state().agents["a-a1"]?.status === "running")).toBe(true);
    submitSteer(runDir, { agentId: "planner", text: "Lift the cap now.", source: "cli" });
    expect(await waitFor(() => state().plans.some((record) => record.revision === 2))).toBe(true);
    // The worker was never stopped by the failed pass.
    expect(state().agents["a-a1"]?.status).toBe("running");
    release = true;
    const outcome = await running;

    expect(outcome.status).toBe("completed");
    const planCalls = adapter.calls.filter((call) => call.startsWith("plan:"));
    expect(planCalls.filter((call) => call === "plan:2")).toHaveLength(3);
    expect(outcome.state.tasks.a?.status).toBe("done");
    expect(outcome.state.tasks.c?.status).toBe("done");
    const feedback = outcome.state.steers.find((steer) => steer.agentId === "planner");
    expect(feedback).toMatchObject({ status: "acknowledged", handled: { revision: 2 } });
    expect(prompts.filter((prompt) => prompt.includes("Lift the cap now.")).length).toBeGreaterThanOrEqual(1);
  }, 60_000);
});
