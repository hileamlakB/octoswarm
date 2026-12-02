/**
 * Cold versus forked worker starts, with no API spend. The real orchestrator drives a simulated
 * Claude Code backend that models Anthropic's prompt cache: a request reads the longest prefix an
 * earlier request wrote (on block boundaries) and writes the rest. Sizes come from the GHOSTLINE
 * measurements in docs/forking.md:
 *
 * - the system prompt and tool definitions (12,883 tokens) are cached across directories;
 * - each session then opens with a block that names its working directory and git status, so a
 *   fresh worker in its own worktree shares nothing else with any other session;
 * - the brief is the real rendered worker brief (about 4 characters per token);
 * - each worker reads files for ORIENTATION_REQUESTS requests before its first edit (median 14).
 *
 * Each worker count runs twice, with `fork.enabled` off and on, priced at the built-in price of
 * the model given (default claude-sonnet-5-5):
 *
 *   OCTOSWARM_LOG_LEVEL=error pnpm bench:fork [model]
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { AgentEventSink, AgentResult, AgentRunRequest } from "../src/agents/adapter.js";
import { AdapterRegistry } from "../src/agents/registry.js";
import { DEFAULT_CONFIG, type Config } from "../src/config/config.js";
import { Orchestrator } from "../src/orchestrator/orchestrator.js";
import { hashText } from "../src/orchestrator/briefs.js";
import { FakeAdapter, commitFile } from "../tests/fake-adapter.js";

const MODEL = process.argv[2] ?? "claude-sonnet-5-5";
const WORKERS = [2, 4, 8, 16];
const SYSTEM_TOKENS = 12_883;
const ENV_TOKENS = 3_000;
const ORIENTATION_REQUESTS = 14;
const READ_TOKENS = 1_500;
const OUTPUT_TOKENS = 300;

interface Block {
  id: string;
  tokens: number;
}

const tokens = (text: string) => Math.ceil(text.length / 4);

/** Claude Code with an in-memory prompt cache shared by every session in the run. */
class CachingClaude extends FakeAdapter {
  readonly forksSessions = true;
  readonly forkCacheHits = true;
  readonly resumesSessions = true;
  /** The planner has already cached the system prompt and tools by the time workers start. */
  private readonly cache = new Set<string>([hashText("|system")]);
  private readonly conversations = new Map<string, Block[]>();
  private sessions = 0;

  override async run(request: AgentRunRequest, onEvent: AgentEventSink): Promise<AgentResult> {
    if (request.readOnly || request.prompt.startsWith("Reply with the single word OK")) return super.run(request, onEvent);
    const sessionId = `s${++this.sessions}`;
    const source = request.forkSessionId ?? request.resumeSessionId;
    const blocks: Block[] = source
      ? [...(this.conversations.get(source) ?? [])]
      : [{ id: "system", tokens: SYSTEM_TOKENS }, { id: `env:${request.cwd}`, tokens: ENV_TOKENS }];
    onEvent({ kind: "session", sessionId });
    const send = (block: Block, reply: Block) => {
      blocks.push(block);
      let key = "";
      let cached = 0;
      let written = 0;
      for (const item of blocks) {
        key = hashText(`${key}|${item.id}`);
        if (this.cache.has(key)) cached += item.tokens;
        else {
          written += item.tokens;
          this.cache.add(key);
        }
      }
      const input = cached + written;
      onEvent({ kind: "usage", inputTokens: input, outputTokens: OUTPUT_TOKENS, cachedInputTokens: cached, cacheWriteInputTokens: written, contextTokens: input, model: MODEL });
      blocks.push(reply);
    };
    const priming = request.prompt.includes("reply with exactly: READY");
    send({ id: `prompt:${hashText(request.prompt)}`, tokens: tokens(request.prompt) }, { id: `reply:${sessionId}:0`, tokens: priming ? 2 : OUTPUT_TOKENS });
    if (!priming) {
      for (let index = 1; index <= ORIENTATION_REQUESTS; index++) {
        send({ id: `read:${sessionId}:${index}`, tokens: READ_TOKENS }, { id: `reply:${sessionId}:${index}`, tokens: OUTPUT_TOKENS });
      }
    }
    this.conversations.set(sessionId, blocks);
    const result: AgentResult = { ok: true, finalText: priming ? "READY" : "done", exitCode: 0, timedOut: false, aborted: false, sessionId };
    if (priming) return result;
    const taskId = basename(request.cwd);
    await commitFile(request.cwd, `${taskId}.txt`, `${taskId}\n`);
    writeFileSync(join(request.cwd, "HANDOFF.md"), "## Summary\nDone.\n");
    return result;
  }
}

function repo(): string {
  const dir = mkdtempSync(join(tmpdir(), "octo-fork-bench-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  writeFileSync(join(dir, "README.md"), "# bench\n");
  writeFileSync(join(dir, "CLAUDE.md"), "Run tools/check.sh before you hand off.\n");
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["-c", "user.name=b", "-c", "user.email=b@b", "commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function config(fork: boolean, workers: number): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  base.roles = { planner: { backend: "fake", model: "fake-planner" }, worker: { backend: "fake", model: MODEL } };
  base.concurrency = Math.min(workers, 8);
  base.preflight = false;
  base.catalog = { discover: [], models: {}, probeCacheHours: 0 };
  base.explicit = ["planner", "worker", "concurrency"];
  base.tests = { ...base.tests, fast: ["npm run test:unit"], merge: [{ type: "command", run: "true" }], final: [{ type: "command", run: "true" }] };
  base.fork = { ...base.fork, enabled: fork, base: { fake: true } };
  return base;
}

const task = (index: number) => ({
  id: `t${index}`,
  title: `Feature ${index}`,
  objective: `Implement feature ${index} as described in spec.md section ${index}, with its unit tests.`,
  ownedPaths: [`t${index}.txt`],
  dependsOn: [],
  definitionOfDone: [`t${index}.txt exists`, "tools/check.sh passes"],
  startHere: ["spec.md", "docs/architecture.md"],
});

async function run(workers: number, fork: boolean) {
  const adapter = new CachingClaude((revision) =>
    revision === 1 ? { summary: "bench", finishWhenDone: true, tasks: Array.from({ length: workers }, (_, index) => task(index + 1)) } : { summary: "done", goalComplete: true, tasks: [] },
  );
  const registry = new AdapterRegistry();
  registry.register(adapter);
  const dir = repo();
  const options = { repo: dir, config: config(fork, workers), env: { env: { PATH: process.env.PATH ?? "" }, aliased: [] }, registry };
  const { state } = await (await Orchestrator.create("Fork bench", options)).execute();
  const agents = Object.values(state.agents).filter((agent) => agent.role === "worker");
  const firsts = agents.map((agent) => agent.firstRequest!).filter(Boolean);
  const firstInput = firsts.reduce((sum, item) => sum + item.inputTokens, 0);
  return {
    workerUsd: agents.reduce((sum, agent) => sum + agent.costUsd, 0) + state.totals.forkBaseUsd,
    firstUsd: firsts.reduce((sum, item) => sum + (item.costUsd ?? 0), 0) + state.totals.forkBaseUsd,
    firstHit: firstInput ? firsts.reduce((sum, item) => sum + item.cachedInputTokens, 0) / firstInput : 0,
    baseUsd: state.totals.forkBaseUsd,
    forked: state.totals.forked,
  };
}

const usd = (value: number) => `$${value.toFixed(3)}`;
const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

console.log(`model ${MODEL}; first request = each worker's first API request, plus warm base priming when forking\n`);
console.log("workers | first requests cold -> forked (saved) | first-request cache hits cold -> forked | all worker requests cold -> forked (saved) | forked/base");
for (const workers of WORKERS) {
  const cold = await run(workers, false);
  const warm = await run(workers, true);
  console.log(
    [
      String(workers).padStart(7),
      `${usd(cold.firstUsd)} -> ${usd(warm.firstUsd)} (${pct(1 - warm.firstUsd / cold.firstUsd)})`,
      `${pct(cold.firstHit)} -> ${pct(warm.firstHit)}`,
      `${usd(cold.workerUsd)} -> ${usd(warm.workerUsd)} (${pct(1 - warm.workerUsd / cold.workerUsd)})`,
      `${warm.forked}/${usd(warm.baseUsd)}`,
    ].join(" | "),
  );
}
