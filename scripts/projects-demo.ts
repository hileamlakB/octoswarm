/// <reference lib="dom" />
/**
 * Synthetic projects for the multi-project tracker: Octoswarm runs (running, needs you, done,
 * none) built from examples/demo, and two loop folders (one running, one done). Running ones keep
 * appending events so the live views move.
 *
 *   pnpm build && tsx scripts/projects-demo.ts serve [port]          serve until Ctrl-C
 *   pnpm build && tsx scripts/projects-demo.ts screenshots [outDir]  capture the README shots
 *
 * Screenshots need Chromium; set PLAYWRIGHT_CHROMIUM_PATH to use an installed one.
 */
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import type { RunEvent } from "../src/events/types.js";
import { ProjectCatalog } from "../src/projects/catalog.js";
import { ResourceMonitor } from "../src/projects/resources.js";
import { TrackerServer } from "../src/server/server.js";

const root = resolve(import.meta.dirname, "..");
const demoEvents = readFileSync(join(root, "examples", "demo", "events.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line.trim())
  .map((line) => JSON.parse(line) as RunEvent);
const manifest = readFileSync(join(root, "examples", "demo", "manifest.json"), "utf8");

interface LiveRun {
  file: string;
  rest: RunEvent[];
  seq: number;
}

/** A goal wrapped in a harness preamble, as some harnesses do: the title comes from past the rule. */
const NIGHTJAR_GOAL = [
  "This goal runs under Octoswarm: a planner splits the work into tasks and each task gets a worker agent in its own git worktree; finished work merges into one integration branch. The user's choices for this run:",
  "- GPT-6 Astra on Codex (codex:gpt-6-astra) plans and orchestrates.",
  "- Claude Code workers on Claude Opus 5.5 (claude-code:claude-opus-5-5) write all the code.",
  "- Any agent may spawn its own subagents whenever it judges that useful.",
  "- Nobody is watching this run overnight. Resolve blockers yourself.",
  "",
  "The game prompt follows.",
  "",
  "---",
  "",
  'You are building "NIGHTJAR", an original first-person stealth-action shooter for the browser (TypeScript, Vite, three.js). The campaign is fourteen missions in order, each a data file in `src/content/missions/`.',
  "",
  "## How to work",
  "",
  "1. Write the acceptance tests described in spec.md first.",
  "2. Build the milestones in order: M1-M4 are the engine and systems, M5-M8 the campaign.",
  "3. Take screenshots of your own work and check that it reads well.",
].join("\n");

const live: LiveRun[] = [];
const liveLoops: { transcript: string; lines: string[]; index: number }[] = [];

/** Demo events up to `fraction`, shifted so the last one happened `agoMs` ago, renumbered. */
function slice(fraction: number, agoMs: number, options: { runId: string; goal: string; pids?: boolean; planTitle?: string }): { events: RunEvent[]; rest: RunEvent[] } {
  const cut = Math.max(1, Math.floor(demoEvents.length * fraction));
  const head = demoEvents.slice(0, cut);
  const shift = Date.now() - agoMs - Date.parse(head.at(-1)?.ts ?? new Date().toISOString());
  const events: RunEvent[] = [];
  for (const event of head) {
    const copy = { ...event, ts: new Date(Date.parse(event.ts) + shift).toISOString() } as RunEvent;
    if (copy.type === "run_started") Object.assign(copy, { runId: options.runId, goal: options.goal });
    if (copy.type === "plan_revised" && options.planTitle) Object.assign(copy, { title: options.planTitle });
    events.push(copy);
    if (options.pids && copy.type === "agent_spawned") {
      events.push({ type: "agent_process", agentId: copy.agentId, pid: process.pid, command: `${copy.backend} ${copy.model}`, seq: 0, ts: copy.ts });
    }
  }
  events.forEach((event, index) => Object.assign(event, { seq: index + 1 }));
  return { events, rest: demoEvents.slice(cut).filter((event) => event.type !== "run_finished") };
}

function writeRun(project: string, runId: string, events: RunEvent[], lock: boolean): string {
  const dir = join(project, ".octoswarm", "runs", runId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  writeFileSync(join(dir, "manifest.json"), manifest.replace(/"simulated":\s*true/, '"simulated": false'));
  if (lock) writeFileSync(join(dir, "run.lock"), String(process.pid));
  return join(dir, "events.jsonl");
}

function claudeTranscript(): string[] {
  const tool = (name: string, input: unknown, output: string, n: number) => [
    { type: "assistant", message: { content: [{ type: "tool_use", id: `t${n}`, name, input }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: `t${n}`, content: output }] } },
  ];
  return [
    { type: "system", subtype: "init", session_id: "a46ab43b", model: "claude-opus-5-5" },
    { type: "assistant", message: { content: [{ type: "text", text: "Reading SPEC.md and PROGRESS.md, then picking up M1." }] } },
    ...tool("Read", { file_path: "SPEC.md" }, "# Lanternfall\nA lantern-lit roguelite. Milestones M1-M8...", 1),
    ...tool("Bash", { command: "npm run test:headless -- m1" }, "PASS m1.render 1/1\nPASS m1.input 1/1\n6 passed", 2),
    { type: "assistant", message: { content: [{ type: "text", text: "M1 passes headless. Moving to the lighting system for M2." }] } },
    ...tool("Edit", { file_path: "src/light.ts" }, "ok", 3),
    { type: "result", subtype: "success", total_cost_usd: 32.98 },
  ].map((line) => JSON.stringify(line));
}

function codexTranscript(): string[] {
  const lines: unknown[] = [{ type: "thread.started", thread_id: "01a14d64" }, { type: "turn.started" }];
  const steps = [
    ["Checking the failing M6 browser test.", "npm run test:browser -- m6", "FAIL m6.fog 2/3\nexpected density 0.4, got 0.25", 1],
    ["The fog falloff uses the wrong unit. Fixing.", "sed -n 40,80p src/fog.ts", "export function falloff(d) {\n  return d / 4;\n}", 0],
    ["Re-running M6 after the fix.", "npm run test:browser -- m6", "PASS m6.fog 3/3", 0],
    ["M6 is green. Starting M7: save slots.", "ls src/save", "slots.ts\nformat.ts", 0],
  ] as const;
  steps.forEach(([text, command, output, code], index) => {
    lines.push({ type: "item.completed", item: { id: `m${index}`, type: "agent_message", text } });
    lines.push({ type: "item.started", item: { id: `c${index}`, type: "command_execution", command, status: "in_progress" } });
    lines.push({ type: "item.completed", item: { id: `c${index}`, type: "command_execution", command, aggregated_output: output, exit_code: code, status: "completed" } });
  });
  return lines.map((line) => JSON.stringify(line));
}

function tests(pass: number[]): Record<string, { pass: number; total: number }> {
  const totals = [6, 7, 5, 5, 7, 3, 3, 4];
  return Object.fromEntries(totals.map((total, index) => [`m${index + 1}`, { pass: Math.min(total, pass[index] ?? total), total }]));
}

function writeLoop(project: string, options: { running: boolean }): void {
  const loop = join(project, ".loop");
  mkdirSync(join(loop, "transcripts"), { recursive: true });
  const hour = 3_600_000;
  const started = Date.now() - (options.running ? 5.2 : 3.4) * hour;
  const iso = (ms: number): string => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
  writeFileSync(join(loop, "started_at"), `${iso(started)}\n`);
  const sessions = options.running
    ? [
        { start: started, dur: 1.6 * hour, cost: 4.32, commits: 12, pass: [6, 7, 5, 5, 4, 0, 0, 0] },
        { start: started + 1.7 * hour, dur: 2.1 * hour, cost: 5.1, commits: 9, pass: [6, 7, 5, 5, 7, 2, 0, 0] },
      ]
    : [{ start: started, dur: 2.4 * hour, cost: 32.98, commits: 30, pass: [] }];
  const driver: string[] = [];
  const progress = sessions.map((session, index) => {
    const n = index + 1;
    driver.push(`[${iso(session.start)}] session ${n} start (resume=${index ? "a46ab43b" : "none"}) head=3e8e4d98`);
    driver.push(`[${iso(session.start + session.dur)}] session ${n} agent exited rc=0 after ${Math.round(session.dur / 1000)}s; running checks`);
    driver.push(`[${iso(session.start + session.dur + 300_000)}] session ${n} done: commits+${session.commits} cost=$${session.cost.toFixed(2)}`);
    return JSON.stringify({
      session: n,
      start: iso(session.start),
      end: iso(session.start + session.dur),
      duration_s: Math.round(session.dur / 1000),
      exit_code: 0,
      usage: { cost_usd: session.cost },
      cost_usd: session.cost,
      tests_headless: tests(session.pass),
      tests_browser: tests(session.pass.map((value) => Math.max(0, value - (index === 0 ? 1 : 0)))),
      commit: "b8c87ba11981f49ef1eda22ba5d9e74d5a10591e",
      new_commits: session.commits,
      declared_done: !options.running,
      last_commit: `${iso(session.start + session.dur)}\tM${index + 5}: lighting and fog pass`,
    });
  });
  writeFileSync(join(loop, "progress.jsonl"), `${progress.join("\n")}\n`);
  const transcript = join(loop, "transcripts", `session-${sessions.length + (options.running ? 1 : 0)}-run.jsonl`);
  if (options.running) {
    driver.push(`[${iso(Date.now() - 0.9 * hour)}] session 3 start (resume=01a14d64) head=ea1dea72`);
    const lines = codexTranscript();
    writeFileSync(transcript, `${lines.slice(0, 5).join("\n")}\n`);
    liveLoops.push({ transcript, lines, index: 5 });
  } else {
    writeFileSync(transcript, `${claudeTranscript().join("\n")}\n`);
    const end = started + 2.4 * hour + 300_000;
    driver.push(`[${iso(end)}] done: all M1-M8 tests pass and PROGRESS.md declares done (session 1)`);
    driver.push(`[${iso(end)}] driver stopped: done`);
    writeFileSync(join(loop, "STOPPED"), `done: all M1-M8 tests pass and PROGRESS.md declares done (session 1, ${iso(end)})\n`);
  }
  writeFileSync(join(loop, "driver.log"), `${driver.join("\n")}\n`);
}

export function makeFixture(): string {
  const dir = mkdtempSync(join(tmpdir(), "octoswarm-projects-"));
  const project = (name: string): string => {
    const path = join(dir, name);
    mkdirSync(path, { recursive: true });
    return path;
  };

  const ghost = project("nightjar-octo");
  const ghostRun = slice(0.7, 2_000, { runId: "20261018-081135-this-goal-runs-under-oct", goal: NIGHTJAR_GOAL, pids: true });
  live.push({ file: writeRun(ghost, "20261018-081135-this-goal-runs-under-oct", ghostRun.events, true), rest: ghostRun.rest, seq: ghostRun.events.length });

  const atlas = project("atlas-api");
  const running = slice(0.55, 4_000, { runId: "20261018-061500-atlas-rate-limits", goal: "Add per-tenant rate limits to the Atlas API, with tests and docs", pids: true, planTitle: "Atlas per-tenant rate limits" });
  live.push({ file: writeRun(atlas, "20261018-061500-atlas-rate-limits", running.events, true), rest: running.rest, seq: running.events.length });
  writeFileSync(join(atlas, ".octoswarm", "checks.json"), JSON.stringify({ updatedAt: new Date().toISOString(), groups: { unit: { api: { pass: 41, total: 42 }, auth: { pass: 18, total: 18 } }, e2e: { smoke: { pass: 6, total: 6 } } } }));

  const billing = project("billing-ui");
  const blocked = slice(0.4, 90_000, { runId: "20261018-071000-billing-invoices", goal: "Invoices page for the billing UI: list, filters, PDF export", pids: true });
  const taskId = (blocked.events.find((event) => event.type === "task_created") as Extract<RunEvent, { type: "task_created" }> | undefined)?.task.id ?? "t1";
  const last = blocked.events.at(-1) as RunEvent;
  blocked.events.push({ type: "task_status", taskId, status: "blocked", reason: "needs the Stripe test key", seq: last.seq + 1, ts: last.ts } as RunEvent);
  blocked.events.push({ type: "blocked", taskId, reason: "needs the Stripe test key", seq: last.seq + 2, ts: last.ts } as RunEvent);
  writeRun(billing, "20261018-071000-billing-invoices", blocked.events, true);

  const docs = project("docs-site");
  writeRun(docs, "20261017-221000-docs-search", slice(1, 9 * 3_600_000, { runId: "20261017-221000-docs-search", goal: "Search for the docs site" }).events, false);
  writeRun(docs, "20261016-101000-docs-dark-mode", slice(1, 40 * 3_600_000, { runId: "20261016-101000-docs-dark-mode", goal: "Dark mode for the docs site" }).events, false);

  mkdirSync(join(project("scratch"), ".octoswarm", "runs"), { recursive: true });
  writeLoop(project("lanternfall-opus"), { running: false });
  writeLoop(project("lanternfall-astra"), { running: true });
  return dir;
}

/** Keeps the running fixtures moving: one run event and one transcript line every so often. */
function animate(): () => void {
  const timer = setInterval(() => {
    for (const run of live) {
      const next = run.rest.shift();
      if (!next) continue;
      run.seq += 1;
      appendFileSync(run.file, `${JSON.stringify({ ...next, seq: run.seq, ts: new Date().toISOString() })}\n`);
    }
    for (const loop of liveLoops) {
      const line = loop.lines[loop.index % loop.lines.length];
      loop.index += 1;
      appendFileSync(loop.transcript, `${line}\n`);
    }
  }, 1_200);
  return () => clearInterval(timer);
}

async function serve(port: number): Promise<void> {
  const dir = makeFixture();
  const stop = animate();
  const server = new TrackerServer({ port, uiDir: join(root, "dist", "ui"), mode: "live", catalog: new ProjectCatalog({ registry: false, roots: [dir], hostName: "demo-host", monitor: new ResourceMonitor() }) });
  process.stderr.write(`Projects demo: ${await server.listen()}  (fixtures in ${dir})\n`);
  await new Promise<void>((done) => process.once("SIGINT", () => done()));
  stop();
  await server.close();
}

async function screenshots(outDir: string): Promise<void> {
  const dir = makeFixture();
  const stop = animate();
  const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), mode: "live", catalog: new ProjectCatalog({ registry: false, roots: [dir], hostName: "demo-host", monitor: new ResourceMonitor() }) });
  const origin = await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  mkdirSync(outDir, { recursive: true });
  const written: string[] = [];
  try {
    const page = await browser.newPage({ viewport: { width: 1680, height: 1000 }, deviceScaleFactor: 2 });
    const shot = async (file: string, query: string, ready: string, act?: (page: Page) => Promise<void>): Promise<void> => {
      await page.goto(`${origin}/?${query}`);
      await page.waitForSelector(ready, { timeout: 15_000 });
      await page.waitForTimeout(3_500);
      if (act) await act(page);
      const path = join(outDir, file);
      await page.screenshot({ path });
      written.push(path);
    };
    const agent = (demoEvents.find((event) => event.type === "agent_spawned" && event.role === "worker") as Extract<RunEvent, { type: "agent_spawned" }>).agentId;
    const atlasRun = "20261018-061500-atlas-rate-limits";
    const ghostRun = "20261018-081135-this-goal-runs-under-oct";
    const pins = [`nightjar-octo/${ghostRun}`, `atlas-api/${atlasRun}`, "billing-ui"].map((pin) => pin.split("/").map(encodeURIComponent).join("/")).join(",");
    const graphPins = ["atlas-api", "billing-ui"].join(",");
    const openLog = async (current: Page): Promise<void> => {
      await current.getByRole("tab", { name: "Log" }).click();
      await current.waitForSelector(".panel-log .log-line", { timeout: 15_000 });
      await current.waitForTimeout(1_000);
    };
    for (const theme of ["dark", "light"] as const) {
      const suffix = theme === "dark" ? "" : "-light";
      await shot(`projects-overview${suffix}.png`, `theme=${theme}`, ".projects-table");
      await shot(`projects-run${suffix}.png`, `theme=${theme}&project=atlas-api&run=${atlasRun}`, ".react-flow__node");
      await shot(`projects-agent-log${suffix}.png`, `theme=${theme}&project=atlas-api&run=${atlasRun}&agent=${encodeURIComponent(agent)}`, ".side-panel", openLog);
      await shot(`projects-split${suffix}.png`, `theme=${theme}&split=1&pins=${pins}`, ".split-view .react-flow__node");
      await shot(`projects-split-graphs${suffix}.png`, `theme=${theme}&split=1&pins=${graphPins}`, ".split-view .react-flow__node");
      await shot(`projects-project${suffix}.png`, `theme=${theme}&project=docs-site`, ".data-table");
      await shot(`goal-graph${suffix}.png`, `theme=${theme}&project=nightjar-octo&run=${ghostRun}`, ".goal-pill");
      await shot(`goal-panel${suffix}.png`, `theme=${theme}&project=nightjar-octo&run=${ghostRun}&agent=__goal`, ".goal-panel");
      await shot(`goal-view${suffix}.png`, `theme=${theme}&project=nightjar-octo&run=${ghostRun}&view=goal`, ".goal-view");
    }
  } finally {
    await browser.close();
    stop();
    await server.close();
  }
  process.stdout.write(`${written.join("\n")}\n`);
}

const [mode = "serve", arg] = process.argv.slice(2);
if (mode === "screenshots") await screenshots(resolve(arg ?? join(root, "docs", "screenshots")));
else await serve(Number(arg ?? 4318));
