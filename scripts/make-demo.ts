/**
 * Generates examples/demo: a recorded-style run log for `octoswarm replay examples/demo`.
 *
 * The run is synthetic (no API spend) but every event uses the real schema, briefs are built
 * with the real brief and memory-selection code, and the shapes of nested subagents mirror
 * captured Claude Code and Codex streams. It includes nested subagents two levels deep, a
 * blocker that triggers re-planning, a merge conflict resolved by a follow-up task, and
 * memory written from handoffs.
 *
 *   pnpm demo:generate
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryKind, MemorySlice, RunEvent, RunEventInput, TaskSpec } from "../src/events/types.js";
import { selectMemory, type MemorySnapshot } from "../src/memory/memory.js";
import { workerBrief, plannerBrief, hashText, formatPaths } from "../src/orchestrator/briefs.js";
import { createRunState } from "../src/state/run-state.js";
import { DEFAULT_CONFIG } from "../src/config/config.js";
import { readFileSync } from "node:fs";
import { shippedTemplatePath } from "../src/prompts/templates.js";

const PLANNER_TEMPLATE = readFileSync(shippedTemplatePath("planner"), "utf8");
const WORKER_TEMPLATE = readFileSync(shippedTemplatePath("worker"), "utf8");
const DEMO_CATALOG = [
  "| backend | model | status | price |",
  "| --- | --- | --- | --- |",
  "| claude-code | claude-opus-5-5 | available | ~$5/$25 per MTok in/out |",
  "| codex | gpt-6-astra | available | ~$5/$30 per MTok in/out |",
  "",
  "Machine: 10 CPUs, 32 GB RAM, darwin.",
].join("\n");

const OUT = join(import.meta.dirname, "..", "examples", "demo");
const RUN_ID = "20261012-140000-mdsite-static-site-generator";
const T0 = Date.parse("2026-10-12T14:00:00.000Z");
const GOAL =
  "Build `mdsite`, a small Markdown static site generator CLI: front matter, layout templates with a default theme, a dev server with live reload, an end-to-end test suite, and a docs site built with mdsite itself.";
const INTEGRATION = `octoswarm/${RUN_ID}/integration`;
const PLANNER = { backend: "codex", model: "gpt-6-astra" };
const WORKER = { backend: "claude-code", model: "claude-opus-5-5" };

const pending: { at: number; order: number; event: RunEventInput }[] = [];
let order = 0;

function emit(atMs: number, event: RunEventInput): void {
  pending.push({ at: atMs, order: order++, event });
}

const min = (minutes: number): number => T0 + minutes * 60_000;

/* ---------- memory model (mirrors what the orchestrator writes) ---------- */

const memory: MemorySnapshot = { goal: `# Goal\n\n${GOAL}\n`, plan: "", decisions: [], facts: [], questions: [], notes: [], progress: [], handoffs: {} };
const tasks: { spec: TaskSpec; status: string }[] = [];

function memoryWrite(at: number, agentId: string, kind: MemoryKind, file: string, text: string, taskId?: string): void {
  emit(at, { type: "memory_write", agentId, kind, file, text, taskId });
}

function remember(at: number, agentId: string, kind: "decision" | "fact" | "question" | "progress", text: string, source: string, taskId?: string): void {
  const line = `[${source}] ${text}`;
  const files = { decision: "decisions.md", fact: "facts.md", question: "questions.md", progress: "progress.md" } as const;
  const lists = { decision: memory.decisions, fact: memory.facts, question: memory.questions, progress: memory.progress } as const;
  lists[kind].push(line);
  memoryWrite(at, agentId, kind, files[kind], line, taskId);
}

function planMarkdown(revision: number, summary: string): string {
  const rows = tasks.map(
    (task) => `| ${task.spec.id} | ${task.spec.title} | ${task.status} | ${task.spec.dependsOn.join(", ") || "-"} | ${formatPaths(task.spec.ownedPaths)} |`,
  );
  return [`# Plan`, "", `Revision ${revision}. ${summary}`, "", "| id | title | status | depends on | owned paths |", "| --- | --- | --- | --- | --- |", ...rows, ""].join("\n");
}

let planRevision = 0;
let planSummary = "";
function writePlan(at: number, agentId: string): void {
  memory.plan = planMarkdown(planRevision, planSummary);
  memoryWrite(at, agentId, "plan", "PLAN.md", memory.plan);
}

function setStatus(at: number, taskId: string, status: string, extra: { reason?: string; agentId?: string; attempt?: number } = {}): void {
  const task = tasks.find((item) => item.spec.id === taskId);
  if (task) task.status = status;
  emit(at, { type: "task_status", taskId, status: status as never, ...extra });
}

/* ---------- agents ---------- */

type Step =
  | { at: number; msg: string; role?: "assistant" | "user" }
  | { at: number; tool: string; input: string; output?: string; ok?: boolean; files?: string[]; dur?: number }
  | { at: number; activity: string };

interface SubagentSpec {
  ref: string;
  title: string;
  type: string;
  start: number;
  end: number;
  prompt: string;
  tokens: number;
  steps: Step[];
  summary: string;
  children?: SubagentSpec[];
}

let callCounter = 0;

function playSteps(agentId: string, steps: Step[]): void {
  for (const step of steps) {
    if ("msg" in step) emit(step.at, { type: "message", agentId, role: step.role ?? "assistant", text: step.msg });
    else if ("activity" in step) emit(step.at, { type: "agent_activity", agentId, activity: step.activity });
    else {
      const callId = `call_${(++callCounter).toString(36).padStart(5, "0")}`;
      emit(step.at, { type: "tool_call", agentId, callId, name: step.tool, input: step.input, files: step.files });
      emit(step.at + (step.dur ?? 4000), { type: "tool_result", agentId, callId, ok: step.ok ?? true, output: step.output ?? "" });
    }
  }
}

function playSubagent(parentId: string, sub: SubagentSpec, taskId: string): void {
  const id = `${parentId}/${sub.ref}`;
  emit(sub.start, {
    type: "agent_spawned",
    agentId: id,
    parentId,
    role: "subagent",
    backend: WORKER.backend,
    model: `${WORKER.model} (${sub.type})`,
    title: sub.title,
    taskId,
    nativeId: `toolu_${sub.ref}`,
    brief: sub.prompt,
  });
  emit(sub.start + 500, { type: "message", agentId: id, role: "user", text: sub.prompt });
  playSteps(id, sub.steps);
  for (const child of sub.children ?? []) playSubagent(id, child, taskId);
  emit(sub.end, { type: "usage", agentId: id, model: "", usage: { inputTokens: sub.tokens, outputTokens: 0, cachedInputTokens: 0 }, rolledUp: true });
  emit(sub.end, { type: "agent_finished", agentId: id, status: "done", summary: sub.summary });
}

interface WorkerSpec {
  taskId: string;
  attempt?: number;
  start: number;
  end: number;
  steps: Step[];
  subagents?: SubagentSpec[];
  usage: { input: number; output: number; cached: number; cost: number };
  handoff?: string;
  blocked?: string;
  diff?: { path: string; added: number; removed: number }[];
  commits?: number;
  finalText: string;
}

function workerId(spec: WorkerSpec): string {
  return `${spec.taskId}-a${spec.attempt ?? 1}`;
}

function spawnWorker(spec: WorkerSpec): string {
  const task = tasks.find((item) => item.spec.id === spec.taskId);
  if (!task) throw new Error(`Unknown task ${spec.taskId}`);
  const id = workerId(spec);
  const selection = selectMemory(memory, task.spec, DEFAULT_CONFIG.memoryBudgetChars);
  const branch = `octoswarm/${RUN_ID}/${spec.taskId}`;
  const brief = workerBrief({ task: task.spec, branch, integrationBranch: INTEGRATION, memory: selection, attempt: spec.attempt ?? 1, subagents: "encouraged", template: WORKER_TEMPLATE });
  setStatus(spec.start - 1500, spec.taskId, "running", { agentId: id, attempt: spec.attempt ?? 1 });
  emit(spec.start, {
    type: "agent_spawned",
    agentId: id,
    parentId: "orchestrator",
    role: "worker",
    backend: WORKER.backend,
    model: WORKER.model,
    title: task.spec.title,
    taskId: spec.taskId,
    brief,
    briefHash: hashText(brief),
    worktree: `.octoswarm/worktrees/${RUN_ID}/${spec.taskId}`,
    branch,
  });
  emit(spec.start, { type: "memory_read", agentId: id, slices: selection.slices });
  playSteps(id, spec.steps);
  for (const sub of spec.subagents ?? []) playSubagent(id, sub, spec.taskId);
  const third = (spec.end - spec.start) / 3;
  for (let i = 1; i <= 3; i++) {
    emit(spec.start + third * i - 1000, {
      type: "usage",
      agentId: id,
      model: WORKER.model,
      usage: { inputTokens: Math.round(spec.usage.input / 3), outputTokens: Math.round(spec.usage.output / 3), cachedInputTokens: Math.round(spec.usage.cached / 3) },
      costUsd: i === 3 ? spec.usage.cost : undefined,
    });
  }
  emit(spec.end, { type: "agent_finished", agentId: id, status: "done", summary: spec.finalText, durationMs: spec.end - spec.start });
  emit(spec.end + 800, { type: "files_changed", taskId: spec.taskId, agentId: id, commits: spec.commits ?? 2, files: spec.diff ?? [] });
  return id;
}

function integrate(spec: WorkerSpec, opts: { conflict?: string[] } = {}): void {
  const id = workerId(spec);
  const at = spec.end + 2000;
  const branch = `octoswarm/${RUN_ID}/${spec.taskId}`;
  if (spec.blocked) {
    emit(at, { type: "handoff", agentId: id, taskId: spec.taskId, kind: "blocked", content: spec.blocked });
    const reason = spec.blocked.split("\n").find((line) => line.trim() && !line.startsWith("#")) ?? "blocked";
    emit(at + 100, { type: "agent_status", agentId: id, status: "blocked", reason });
    emit(at + 200, { type: "blocked", taskId: spec.taskId, agentId: id, reason });
    setStatus(at + 300, spec.taskId, "blocked", { reason });
    memory.handoffs[spec.taskId] = spec.blocked;
    memoryWrite(at + 400, id, "handoff", `handoffs/${spec.taskId}.md`, spec.blocked, spec.taskId);
    return;
  }
  emit(at, { type: "handoff", agentId: id, taskId: spec.taskId, kind: "handoff", content: spec.handoff ?? "" });
  setStatus(at + 200, spec.taskId, "gating");
  emit(at + 1200, { type: "gate_result", taskId: spec.taskId, gate: "has-commits", passed: true, detail: `${spec.commits ?? 2} commit(s) ahead of integration` });
  emit(at + 6200, { type: "gate_result", taskId: spec.taskId, gate: "command: npm test", passed: true, detail: "exit 0" });
  setStatus(at + 6400, spec.taskId, "merging");
  const mergeIds = { taskId: spec.taskId, agentId: id, branch, branchSha: hashText(`${spec.taskId}-tip`).slice(0, 12), baseSha: hashText(`${spec.taskId}-base`).slice(0, 12) };
  const mergeFiles = (spec.diff ?? []).map((file) => file.path);
  emit(at + 6600, { type: "merge_started", ...mergeIds, files: mergeFiles });
  if (opts.conflict) {
    emit(at + 7400, { type: "merge_conflict", ...mergeIds, conflictFiles: opts.conflict });
    setStatus(at + 7500, spec.taskId, "failed", { reason: `merge conflict in ${opts.conflict.join(", ")}` });
    return;
  }
  const sha = hashText(`${spec.taskId}-merge`).slice(0, 12);
  emit(at + 7400, { type: "merge_succeeded", ...mergeIds, sha, files: mergeFiles, commits: spec.commits ?? 2 });
  memory.handoffs[spec.taskId] = spec.handoff ?? "";
  memoryWrite(at + 7600, id, "handoff", `handoffs/${spec.taskId}.md`, spec.handoff ?? "", spec.taskId);
  setStatus(at + 7800, spec.taskId, "done");
  emit(at + 8200, { type: "checkpoint", integrationSha: sha, label: `${spec.taskId} merged` });
}

function plannerSession(index: number, start: number, end: number, trigger: string, steps: Step[], usage: { input: number; output: number; cached: number; cost: number }): string {
  const id = `planner-${index}`;
  const selection = selectMemory(memory, undefined, DEFAULT_CONFIG.memoryBudgetChars);
  const state = createRunState();
  state.goal = GOAL;
  const brief = plannerBrief({
    template: PLANNER_TEMPLATE,
    goal: GOAL,
    memory: selection,
    state,
    trigger,
    revision: index,
    catalog: DEMO_CATALOG,
    overrides: "",
    maxRevisions: 8,
  });
  emit(start - 500, { type: "agent_activity", agentId: "orchestrator", activity: `planning (revision ${index})` });
  emit(start, {
    type: "agent_spawned",
    agentId: id,
    parentId: "orchestrator",
    role: "planner",
    backend: PLANNER.backend,
    model: PLANNER.model,
    title: index === 1 ? "Initial plan" : `Plan revision ${index}`,
    brief,
    briefHash: hashText(brief),
  });
  emit(start, { type: "memory_read", agentId: id, slices: selection.slices });
  playSteps(id, steps);
  emit(end - 800, { type: "usage", agentId: id, model: PLANNER.model, usage: { inputTokens: usage.input, outputTokens: usage.output, cachedInputTokens: usage.cached }, costUsd: usage.cost });
  emit(end, { type: "agent_finished", agentId: id, status: "done", summary: "Plan returned as JSON.", durationMs: end - start });
  return id;
}

function addTasks(at: number, specs: Omit<TaskSpec, "revision" | "profile" | "budget">[], revision: number): void {
  for (const spec of specs) {
    const full: TaskSpec = { ...spec, revision, profile: "worker", budget: { maxMinutes: 30 } };
    tasks.push({ spec: full, status: "pending" });
    emit(at, { type: "task_created", task: full });
  }
}

/* ---------- the run ---------- */

emit(T0, {
  type: "run_started",
  runId: RUN_ID,
  goal: GOAL,
  repo: "~/code/mdsite",
  baseSha: "4f1c2a9d7e3b",
  integrationBranch: INTEGRATION,
  concurrency: 4,
  budget: {},
});
emit(T0, { type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
memoryWrite(T0 + 300, "orchestrator", "goal", "GOAL.md", GOAL);
emit(T0 + 900, { type: "checkpoint", integrationSha: "a01b2c3d4e5f", label: "initialize run memory" });

const p1 = plannerSession(
  1,
  min(0.1),
  min(1.9),
  "Initial planning: break the goal into tasks for parallel workers.",
  [
    { at: min(0.15), activity: "reasoning: surveying the repository" },
    { at: min(0.2), tool: "shell", input: "ls -la && git log --oneline -5", output: "README.md\npackage.json\n.gitignore\n4f1c2a9 Initial commit" },
    { at: min(0.35), tool: "shell", input: "cat package.json", output: '{ "name": "mdsite", "version": "0.0.0", "type": "module" }' },
    { at: min(0.55), tool: "shell", input: "rg --files | head -50", output: "README.md\npackage.json" },
    { at: min(0.8), activity: "reasoning: splitting work along module boundaries" },
    {
      at: min(1.6),
      msg: "Empty repository with a package.json. I will scaffold first, then fan out rendering, templates and the dev server in parallel; tests and docs depend on rendering and templates. Owned paths are disjoint to keep merges clean.",
    },
  ],
  { input: 41_200, output: 5_900, cached: 18_000, cost: 0.31 },
);

planRevision = 1;
planSummary = "Scaffold first, then rendering, templates and dev server in parallel; tests and docs last.";
addTasks(
  min(1.95),
  [
    {
      id: "scaffold-cli",
      title: "Scaffold the CLI and config loader",
      objective: "Create the TypeScript project, the `mdsite` CLI entry with build/serve commands, and a config loader for mdsite.config.json.",
      ownedPaths: ["package.json", "tsconfig.json", "src/cli.ts", "src/config/**"],
      dependsOn: [],
      definitionOfDone: ["`npx mdsite --help` lists build and serve", "config loader has unit tests", "npm test passes"],
    },
    {
      id: "markdown-pipeline",
      title: "Markdown to HTML pipeline with front matter",
      objective: "Render a content directory of Markdown files to HTML, parsing YAML front matter (title, date, layout, draft).",
      ownedPaths: ["src/render/**"],
      dependsOn: ["scaffold-cli"],
      definitionOfDone: ["drafts are skipped", "front matter fields reach templates", "unit tests for edge cases"],
    },
    {
      id: "layout-templates",
      title: "Layout templates and default theme",
      objective: "Template engine with layouts and partials, plus a clean default theme (CSS, base layout, post and index pages).",
      ownedPaths: ["src/templates/**", "themes/default/**"],
      dependsOn: ["scaffold-cli"],
      definitionOfDone: ["layouts can include partials", "default theme renders index and post pages"],
    },
    {
      id: "dev-server",
      title: "Dev server with live reload",
      objective: "`mdsite serve` builds into a temp dir, serves it and reloads open pages when content or templates change.",
      ownedPaths: ["src/server/**"],
      dependsOn: ["scaffold-cli"],
      definitionOfDone: ["editing a page reloads the browser", "server shuts down cleanly on Ctrl-C"],
    },
    {
      id: "e2e-tests",
      title: "End-to-end test suite and fixtures",
      objective: "Fixture sites and snapshot tests that run the CLI end to end.",
      ownedPaths: ["tests/e2e/**", "tests/fixtures/**"],
      dependsOn: ["markdown-pipeline", "layout-templates"],
      definitionOfDone: ["at least 3 fixture sites", "snapshot tests pass in CI mode"],
    },
    {
      id: "docs-site",
      title: "Docs site built with mdsite",
      objective: "Write user documentation as an mdsite project under docs/ and build it with the CLI.",
      ownedPaths: ["docs/**"],
      dependsOn: ["markdown-pipeline", "layout-templates"],
      definitionOfDone: ["docs build with `mdsite build docs`", "covers install, config, themes"],
    },
  ],
  1,
);
emit(min(1.97), { type: "plan_revised", revision: 1, trigger: "initial", agentId: p1, summary: planSummary, added: tasks.map((t) => t.spec.id), cancelled: [], goalComplete: false });
remember(min(1.98), p1, "decision", "TypeScript on Node 22 with no framework; keep runtime dependencies minimal", "plan r1");
remember(min(1.98), p1, "decision", "Use remark/rehype for Markdown and a tiny mustache-style template engine", "plan r1");
writePlan(min(1.99), p1);
for (const id of ["markdown-pipeline", "layout-templates", "dev-server", "e2e-tests", "docs-site"]) setStatus(min(2), id, "pending");
setStatus(min(2.0), "scaffold-cli", "queued");

const scaffold: WorkerSpec = {
  taskId: "scaffold-cli",
  start: min(2.05),
  end: min(9.4),
  steps: [
    { at: min(2.2), activity: "thinking" },
    { at: min(2.4), tool: "Read", input: "package.json", files: ["package.json"] },
    { at: min(2.8), tool: "Bash", input: "npm i -D typescript@5 vitest @types/node", output: "added 64 packages in 6s", dur: 7000 },
    { at: min(3.4), tool: "Write", input: "tsconfig.json", files: ["tsconfig.json"] },
    { at: min(3.9), tool: "Write", input: "src/cli.ts", files: ["src/cli.ts"] },
    { at: min(4.6), tool: "Write", input: "src/config/load.ts", files: ["src/config/load.ts"] },
    { at: min(5.3), tool: "Write", input: "src/config/load.test.ts", files: ["src/config/load.test.ts"] },
    { at: min(6.0), tool: "Bash", input: "npm test", output: "FAIL src/config/load.test.ts > rejects unknown keys\nExpected error, got undefined", ok: false, dur: 9000 },
    { at: min(6.4), msg: "The loader silently accepts unknown keys; tightening validation so typos in mdsite.config.json fail loudly." },
    { at: min(6.7), tool: "Edit", input: "src/config/load.ts", files: ["src/config/load.ts"] },
    { at: min(7.2), tool: "Bash", input: "npm test", output: " Test Files  1 passed (1)\n      Tests  6 passed (6)", dur: 8000 },
    { at: min(7.8), tool: "Bash", input: "npx tsx src/cli.ts --help", output: "Usage: mdsite <build|serve> [dir]" },
    { at: min(8.4), tool: "Bash", input: 'git add -A && git commit -m "Scaffold mdsite CLI and config loader"', output: "[octoswarm/... 3e1f0aa] Scaffold mdsite CLI and config loader" },
    { at: min(9.0), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
    { at: min(9.3), msg: "Scaffold done: CLI with build/serve stubs, strict config loader with tests. Handoff written." },
  ],
  subagents: [
    {
      ref: "a1f3c9e2",
      title: "Survey conventions for small Node CLIs",
      type: "Explore",
      start: min(2.5),
      end: min(3.6),
      prompt: "Look at how small Node CLIs in 2026 structure bin entries and ESM builds. Report a recommended layout in under 10 lines.",
      tokens: 18_400,
      steps: [
        { at: min(2.7), tool: "WebSearch", input: "node 22 cli esm bin entry tsx build 2026" },
        { at: min(3.1), tool: "Read", input: "node_modules/typescript/package.json", files: ["node_modules/typescript/package.json"] },
        { at: min(3.5), msg: "Recommend: src/cli.ts compiled to dist/cli.js, `bin` pointing at dist, `tsx` for dev, shebang in source." },
      ],
      summary: "Recommend src/cli.ts -> dist/cli.js with a shebang; tsx for development.",
    },
  ],
  usage: { input: 612_000, output: 21_400, cached: 480_000, cost: 1.42 },
  handoff:
    "## Summary\nScaffolded the TypeScript project and the `mdsite` CLI (build/serve stubs) with a strict config loader.\n\n## Decisions\n- Config lives in mdsite.config.json; unknown keys are an error so typos fail loudly\n- CLI uses node:util parseArgs, no CLI framework\n\n## Facts\n- `npm test` runs vitest; `npx tsx src/cli.ts` runs the CLI without building\n- Commands are registered in src/cli.ts via a `commands` map; add new ones there\n\n## Open questions\n- None\n\n## Next steps\n- Wire `build` to the render pipeline once it lands\n",
  diff: [
    { path: "package.json", added: 18, removed: 2 },
    { path: "tsconfig.json", added: 16, removed: 0 },
    { path: "src/cli.ts", added: 74, removed: 0 },
    { path: "src/config/load.ts", added: 61, removed: 0 },
    { path: "src/config/load.test.ts", added: 58, removed: 0 },
  ],
  commits: 2,
  finalText: "Scaffold complete; see HANDOFF.md.",
};
spawnWorker(scaffold);
integrate(scaffold);
remember(min(9.65), "scaffold-cli-a1", "decision", "Config lives in mdsite.config.json; unknown keys are an error so typos fail loudly", "scaffold-cli", "scaffold-cli");
remember(min(9.65), "scaffold-cli-a1", "fact", "`npm test` runs vitest; `npx tsx src/cli.ts` runs the CLI without building", "scaffold-cli", "scaffold-cli");
remember(min(9.65), "scaffold-cli-a1", "fact", "Commands are registered in src/cli.ts via a `commands` map", "scaffold-cli", "scaffold-cli");
remember(min(9.66), "scaffold-cli-a1", "progress", "Scaffold the CLI and config loader: Scaffolded the TypeScript project and the mdsite CLI", "scaffold-cli", "scaffold-cli");
writePlan(min(9.67), "orchestrator");
emit(min(9.7), { type: "agent_activity", agentId: "orchestrator", activity: "running 3 task(s)" });
for (const id of ["markdown-pipeline", "layout-templates", "dev-server"]) setStatus(min(9.72), id, "queued");

const markdown: WorkerSpec = {
  taskId: "markdown-pipeline",
  start: min(9.9),
  end: min(23.6),
  steps: [
    { at: min(10.1), tool: "Read", input: "src/cli.ts", files: ["src/cli.ts"] },
    { at: min(10.4), tool: "Read", input: ".octoswarm/memory/facts.md", files: [".octoswarm/memory/facts.md"] },
    { at: min(10.8), msg: "Delegating front-matter parser research to a subagent while I set up the render pipeline." },
    { at: min(12.0), tool: "Bash", input: "npm i unified remark-parse remark-rehype rehype-stringify", output: "added 41 packages in 5s", dur: 6000 },
    { at: min(13.2), tool: "Write", input: "src/render/pipeline.ts", files: ["src/render/pipeline.ts"] },
    { at: min(15.6), tool: "Write", input: "src/render/frontmatter.ts", files: ["src/render/frontmatter.ts"] },
    { at: min(16.8), tool: "Write", input: "src/render/collect.ts", files: ["src/render/collect.ts"] },
    { at: min(18.2), tool: "Write", input: "src/render/render.test.ts", files: ["src/render/render.test.ts"] },
    { at: min(19.5), tool: "Bash", input: "npm test -- src/render", output: " Tests  14 passed (14)", dur: 9000 },
    { at: min(20.3), tool: "Edit", input: "src/cli.ts", files: ["src/cli.ts"] },
    { at: min(21.4), tool: "Bash", input: "npx tsx src/cli.ts build tests/sample", output: "Built 3 pages (1 draft skipped) in 41ms" },
    { at: min(22.6), tool: "Bash", input: 'git commit -am "Markdown pipeline with front matter"', output: "[...] Markdown pipeline with front matter" },
    { at: min(23.3), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  subagents: [
    {
      ref: "b7d2e410",
      title: "Research front-matter parsers",
      type: "general-purpose",
      start: min(10.9),
      end: min(14.8),
      prompt: "Compare front-matter options for a zero-config Node CLI: gray-matter, a hand-rolled YAML split, and js-yaml. Consider dependency weight and correctness. Recommend one.",
      tokens: 52_300,
      steps: [
        { at: min(11.2), tool: "WebSearch", input: "gray-matter maintenance 2026 alternatives" },
        { at: min(11.8), msg: "Spawning a benchmark subagent to measure parse speed on 1k files." },
        { at: min(14.2), msg: "Recommend js-yaml with a 20-line delimiter split: one small dependency, handles BOM and CRLF." },
      ],
      summary: "Use js-yaml plus a small delimiter split; gray-matter is heavier with no benefit here.",
      children: [
        {
          ref: "c90e11fa",
          title: "Benchmark YAML front-matter parsing",
          type: "general-purpose",
          start: min(11.9),
          end: min(13.9),
          prompt: "Write a throwaway script that parses front matter from 1,000 generated files with gray-matter and with js-yaml + split. Report median ms.",
          tokens: 27_900,
          steps: [
            { at: min(12.1), tool: "Write", input: "/tmp/bench/fm.mjs", files: ["/tmp/bench/fm.mjs"] },
            { at: min(12.6), tool: "Bash", input: "node /tmp/bench/fm.mjs", output: "gray-matter 38.2ms  js-yaml+split 21.7ms", dur: 12000 },
            { at: min(13.7), msg: "js-yaml + split is ~1.8x faster on 1k files." },
          ],
          summary: "js-yaml + split: 21.7 ms vs gray-matter 38.2 ms for 1k files.",
        },
      ],
    },
  ],
  usage: { input: 1_284_000, output: 38_600, cached: 1_010_000, cost: 2.86 },
  handoff:
    "## Summary\nAdded the render pipeline (remark -> rehype) with YAML front matter, draft skipping and content collection; `mdsite build <dir>` now writes HTML.\n\n## Decisions\n- Front matter parsed with js-yaml plus a small delimiter split (1.8x faster than gray-matter, one dependency)\n- Pages expose `{ title, date, layout, draft, html, url }` to templates\n\n## Facts\n- Files with `draft: true` are skipped unless `--drafts` is passed\n- CRLF and BOM are normalized before parsing front matter\n\n## Open questions\n- Should dates without a timezone be treated as UTC?\n\n## Next steps\n- Syntax highlighting for fenced code blocks\n",
  diff: [
    { path: "src/render/pipeline.ts", added: 88, removed: 0 },
    { path: "src/render/frontmatter.ts", added: 47, removed: 0 },
    { path: "src/render/collect.ts", added: 63, removed: 0 },
    { path: "src/render/render.test.ts", added: 142, removed: 0 },
    { path: "src/cli.ts", added: 12, removed: 3 },
    { path: "package.json", added: 5, removed: 0 },
  ],
  commits: 3,
  finalText: "Render pipeline merged-ready; see HANDOFF.md.",
};

const templates: WorkerSpec = {
  taskId: "layout-templates",
  start: min(10.0),
  end: min(21.2),
  steps: [
    { at: min(10.3), tool: "Read", input: "src/cli.ts", files: ["src/cli.ts"] },
    { at: min(10.9), msg: "Splitting this into theme CSS and template partials with two subagents; I'll own the engine." },
    { at: min(12.5), tool: "Write", input: "src/templates/engine.ts", files: ["src/templates/engine.ts"] },
    { at: min(14.4), tool: "Write", input: "src/templates/engine.test.ts", files: ["src/templates/engine.test.ts"] },
    { at: min(15.1), tool: "Bash", input: "npm test -- src/templates", output: "FAIL partial recursion guard\nRangeError: Maximum call stack size exceeded", ok: false, dur: 7000 },
    { at: min(15.6), tool: "Edit", input: "src/templates/engine.ts", files: ["src/templates/engine.ts"] },
    { at: min(16.1), tool: "Bash", input: "npm test -- src/templates", output: " Tests  11 passed (11)", dur: 7000 },
    { at: min(19.8), tool: "Bash", input: 'git add -A && git commit -m "Template engine and default theme"', output: "[...] Template engine and default theme" },
    { at: min(20.9), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  subagents: [
    {
      ref: "d41a77b0",
      title: "Design default theme CSS",
      type: "general-purpose",
      start: min(11.0),
      end: min(17.5),
      prompt: "Write themes/default/style.css: readable typography, light and dark via prefers-color-scheme, max-width 720px, no external fonts.",
      tokens: 44_100,
      steps: [
        { at: min(11.5), tool: "Write", input: "themes/default/style.css", files: ["themes/default/style.css"] },
        { at: min(15.9), tool: "Edit", input: "themes/default/style.css", files: ["themes/default/style.css"] },
        { at: min(17.3), msg: "Theme CSS done: system font stack, 1.6 line height, dark mode via media query." },
      ],
      summary: "themes/default/style.css with light/dark support and no external assets.",
    },
    {
      ref: "e5b0c3d1",
      title: "Write layout partials",
      type: "general-purpose",
      start: min(11.1),
      end: min(18.9),
      prompt: "Create base.html, post.html, index.html and partials (header, footer) for the default theme using {{ }} placeholders and {{> partial}} includes.",
      tokens: 39_800,
      steps: [
        { at: min(11.6), tool: "Write", input: "themes/default/layouts/base.html", files: ["themes/default/layouts/base.html"] },
        { at: min(13.2), tool: "Write", input: "themes/default/layouts/post.html", files: ["themes/default/layouts/post.html"] },
        { at: min(14.8), tool: "Write", input: "themes/default/partials/header.html", files: ["themes/default/partials/header.html"] },
        { at: min(18.7), msg: "Layouts and partials written; index lists pages sorted by date desc." },
      ],
      summary: "Layouts base/post/index plus header/footer partials.",
    },
  ],
  usage: { input: 1_102_000, output: 41_900, cached: 860_000, cost: 2.51 },
  handoff:
    "## Summary\nImplemented a mustache-style template engine (variables, sections, partials with a recursion guard) and the default theme.\n\n## Decisions\n- Partials resolve from the theme first, then the site's own `partials/` directory\n- HTML is escaped by default; `{{{ html }}}` inserts raw page content\n\n## Facts\n- Partial recursion is capped at depth 8 to avoid stack overflows on cyclic includes\n- Theme assets are copied verbatim from themes/<name>/assets\n\n## Open questions\n- None\n\n## Next steps\n- Allow per-page layout override from front matter (already read by the pipeline)\n",
  diff: [
    { path: "src/templates/engine.ts", added: 121, removed: 0 },
    { path: "src/templates/engine.test.ts", added: 96, removed: 0 },
    { path: "themes/default/style.css", added: 134, removed: 0 },
    { path: "themes/default/layouts/base.html", added: 28, removed: 0 },
    { path: "themes/default/layouts/post.html", added: 19, removed: 0 },
    { path: "themes/default/partials/header.html", added: 12, removed: 0 },
  ],
  commits: 3,
  finalText: "Templates and theme ready; see HANDOFF.md.",
};

const devServer: WorkerSpec = {
  taskId: "dev-server",
  start: min(10.1),
  end: min(16.2),
  steps: [
    { at: min(10.4), tool: "Read", input: "src/cli.ts", files: ["src/cli.ts"] },
    { at: min(11.0), msg: "Plan: chokidar for watching, ws for pushing reload events to the page." },
    { at: min(11.6), tool: "Bash", input: "npm i ws chokidar", output: "npm error code EAI_AGAIN\nnpm error request to https://registry.npmjs.org/ws failed", ok: false, dur: 30000 },
    { at: min(12.5), tool: "Bash", input: "npm i ws chokidar --prefer-offline", output: "npm error code ENOTCACHED", ok: false, dur: 8000 },
    { at: min(13.6), tool: "Bash", input: "node -e \"require('net').createServer().listen(4000)\"", output: "Error: listen EPERM: operation not permitted 0.0.0.0:4000", ok: false },
    { at: min(14.8), msg: "Both the dependency install and binding a port are blocked in this environment. Writing BLOCKED.md instead of guessing." },
    { at: min(15.6), tool: "Write", input: "BLOCKED.md", files: ["BLOCKED.md"] },
  ],
  usage: { input: 402_000, output: 9_800, cached: 300_000, cost: 0.88 },
  blocked:
    "## Summary\nCannot implement live reload as specified: installing `ws`/`chokidar` fails (registry unreachable) and binding 0.0.0.0:4000 is not permitted here.\n\n## What I tried\n- `npm i ws chokidar` (EAI_AGAIN), then `--prefer-offline` (ENOTCACHED)\n- Binding port 4000 (EPERM)\n\n## What I need\n- Either network access for npm, or permission to implement reload without new dependencies\n- A port the sandbox allows, or binding to 127.0.0.1 only\n\n## Open questions\n- Is a dependency-free approach (node:fs.watch + Server-Sent Events on 127.0.0.1) acceptable?\n",
  diff: [],
  commits: 0,
  finalText: "Blocked; see BLOCKED.md.",
};

spawnWorker(markdown);
spawnWorker(templates);
spawnWorker(devServer);
integrate(devServer);
remember(min(16.27), "dev-server-a1", "question", "Is a dependency-free approach (node:fs.watch + Server-Sent Events on 127.0.0.1) acceptable?", "dev-server", "dev-server");
writePlan(min(16.28), "orchestrator");

const p2 = plannerSession(
  2,
  min(16.5),
  min(17.9),
  "Task dev-server is blocked: Cannot implement live reload as specified: installing ws/chokidar fails and binding 0.0.0.0:4000 is not permitted.",
  [
    { at: min(16.6), tool: "shell", input: "cat .octoswarm/memory/handoffs/dev-server.md", output: "## Summary\nCannot implement live reload as specified..." },
    { at: min(17.0), activity: "reasoning: dependency-free reload is viable" },
    { at: min(17.6), msg: "Answering the blocker: Server-Sent Events plus node:fs.watch on 127.0.0.1 needs no new dependencies. Adding a replacement task; the blocked task stays on record." },
  ],
  { input: 38_400, output: 3_100, cached: 30_000, cost: 0.19 },
);
planRevision = 2;
planSummary = "Replace the blocked dev server with a dependency-free SSE implementation bound to 127.0.0.1.";
addTasks(
  min(17.95),
  [
    {
      id: "dev-server-sse",
      title: "Live reload via SSE, no new dependencies",
      objective:
        "Implement `mdsite serve` with node:http bound to 127.0.0.1 (port from --port, default 4173), node:fs.watch for changes, and a Server-Sent Events endpoint plus a tiny injected client script that reloads the page.",
      ownedPaths: ["src/server/**"],
      dependsOn: ["scaffold-cli"],
      definitionOfDone: ["no new runtime dependencies", "editing a page triggers a reload event", "unit test for the SSE endpoint"],
    },
  ],
  2,
);
emit(min(17.96), { type: "plan_revised", revision: 2, trigger: "blocked:dev-server", agentId: p2, summary: planSummary, added: ["dev-server-sse"], cancelled: [], goalComplete: false });
remember(min(17.97), p2, "decision", "Live reload uses Server-Sent Events and node:fs.watch on 127.0.0.1; no ws/chokidar dependency", "plan r2");
remember(min(17.97), p2, "fact", "The sandbox cannot reach the npm registry for new packages and only allows binding to 127.0.0.1", "plan r2");
writePlan(min(17.98), p2);
setStatus(min(18.0), "dev-server-sse", "queued");

const sse: WorkerSpec = {
  taskId: "dev-server-sse",
  start: min(18.1),
  end: min(28.4),
  steps: [
    { at: min(18.3), tool: "Read", input: ".octoswarm/memory/handoffs/dev-server.md", files: [".octoswarm/memory/handoffs/dev-server.md"] },
    { at: min(19.0), tool: "Write", input: "src/server/serve.ts", files: ["src/server/serve.ts"] },
    { at: min(21.2), tool: "Write", input: "src/server/watch.ts", files: ["src/server/watch.ts"] },
    { at: min(23.9), tool: "Write", input: "src/server/serve.test.ts", files: ["src/server/serve.test.ts"] },
    { at: min(24.8), tool: "Bash", input: "npm test -- src/server", output: " Tests  5 passed (5)", dur: 9000 },
    { at: min(25.6), tool: "Edit", input: "package.json", files: ["package.json"] },
    { at: min(26.9), tool: "Bash", input: 'git add -A && git commit -m "Dev server with SSE live reload"', output: "[...] Dev server with SSE live reload" },
    { at: min(28.0), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  subagents: [
    {
      ref: "f2c8a6d9",
      title: "Write the injected reload client",
      type: "general-purpose",
      start: min(19.4),
      end: min(22.6),
      prompt: "Write a <30 line browser snippet that connects to /__mdsite/events with EventSource, reloads on 'reload', and backs off on errors.",
      tokens: 21_700,
      steps: [
        { at: min(19.8), tool: "Write", input: "src/server/client.js", files: ["src/server/client.js"] },
        { at: min(22.4), msg: "Client snippet: 22 lines, exponential backoff capped at 5s." },
      ],
      summary: "src/server/client.js, 22 lines, EventSource with capped backoff.",
    },
  ],
  usage: { input: 840_000, output: 26_100, cached: 655_000, cost: 1.93 },
  handoff:
    "## Summary\n`mdsite serve` now serves the built site on 127.0.0.1 with SSE live reload and no new dependencies.\n\n## Decisions\n- Reload client is injected before </body> only in serve mode\n- Changes are debounced by 80 ms to collapse editor save bursts\n\n## Facts\n- node:fs.watch on macOS reports directory renames twice; the debounce covers it\n- Added an `npm run serve` script in package.json\n\n## Open questions\n- None\n\n## Next steps\n- Incremental rebuilds instead of full rebuilds on change\n",
  diff: [
    { path: "src/server/serve.ts", added: 97, removed: 0 },
    { path: "src/server/watch.ts", added: 44, removed: 0 },
    { path: "src/server/client.js", added: 22, removed: 0 },
    { path: "src/server/serve.test.ts", added: 71, removed: 0 },
    { path: "package.json", added: 2, removed: 0 },
  ],
  commits: 2,
  finalText: "Dev server done; see HANDOFF.md.",
};
spawnWorker(sse);

integrate(templates);
remember(min(21.33), "layout-templates-a1", "decision", "Partials resolve from the theme first, then the site's own partials/ directory", "layout-templates", "layout-templates");
remember(min(21.33), "layout-templates-a1", "fact", "Partial recursion is capped at depth 8 to avoid stack overflows on cyclic includes", "layout-templates", "layout-templates");
remember(min(21.34), "layout-templates-a1", "progress", "Layout templates and default theme: template engine and default theme", "layout-templates", "layout-templates");
writePlan(min(21.35), "orchestrator");

integrate(markdown);
remember(min(23.73), "markdown-pipeline-a1", "decision", "Front matter parsed with js-yaml plus a small delimiter split (1.8x faster than gray-matter)", "markdown-pipeline", "markdown-pipeline");
remember(min(23.73), "markdown-pipeline-a1", "fact", "Files with `draft: true` are skipped unless --drafts is passed", "markdown-pipeline", "markdown-pipeline");
remember(min(23.73), "markdown-pipeline-a1", "question", "Should dates without a timezone be treated as UTC?", "markdown-pipeline", "markdown-pipeline");
remember(min(23.74), "markdown-pipeline-a1", "progress", "Markdown to HTML pipeline with front matter: render pipeline with YAML front matter", "markdown-pipeline", "markdown-pipeline");
writePlan(min(23.75), "orchestrator");
setStatus(min(23.78), "e2e-tests", "queued");
setStatus(min(23.78), "docs-site", "queued");

const e2e: WorkerSpec = {
  taskId: "e2e-tests",
  start: min(23.9),
  end: min(35.5),
  steps: [
    { at: min(24.1), tool: "Read", input: ".octoswarm/memory/handoffs/markdown-pipeline.md", files: [".octoswarm/memory/handoffs/markdown-pipeline.md"] },
    { at: min(24.4), tool: "Read", input: ".octoswarm/memory/handoffs/layout-templates.md", files: [".octoswarm/memory/handoffs/layout-templates.md"] },
    { at: min(24.9), msg: "Fanning out: one subagent builds fixture sites (with its own helper for edge-case content), another writes the snapshot runner." },
    { at: min(31.2), tool: "Bash", input: "npm test -- tests/e2e", output: "FAIL tests/e2e/blog.test.ts > snapshot mismatch: dates rendered in local time", ok: false, dur: 14000 },
    { at: min(31.8), msg: "Dates render in local time and make snapshots machine-dependent. Pinning TZ=UTC in the test script rather than changing renderer semantics (open question in memory)." },
    { at: min(32.2), tool: "Edit", input: "package.json", files: ["package.json"] },
    { at: min(32.9), tool: "Bash", input: "npm test -- tests/e2e", output: " Tests  12 passed (12)", dur: 14000 },
    { at: min(34.1), tool: "Bash", input: 'git add -A && git commit -m "E2E tests with fixture sites"', output: "[...] E2E tests with fixture sites" },
    { at: min(35.2), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  subagents: [
    {
      ref: "a9e4d2c7",
      title: "Generate fixture sites",
      type: "general-purpose",
      start: min(25.0),
      end: min(29.6),
      prompt: "Create three fixture sites under tests/fixtures: blog (dated posts, drafts), docs (nested dirs), and edge (weird markdown). Keep each under 10 files.",
      tokens: 48_600,
      steps: [
        { at: min(25.4), tool: "Write", input: "tests/fixtures/blog/posts/hello.md", files: ["tests/fixtures/blog/posts/hello.md"] },
        { at: min(25.9), tool: "Write", input: "tests/fixtures/docs/guide/install.md", files: ["tests/fixtures/docs/guide/install.md"] },
        { at: min(26.2), msg: "Spawning a helper to produce the edge-case corpus." },
        { at: min(29.4), msg: "Three fixture sites created (blog, docs, edge)." },
      ],
      summary: "tests/fixtures/{blog,docs,edge}, 21 files total.",
      children: [
        {
          ref: "b3f7e8a2",
          title: "Edge-case Markdown corpus",
          type: "general-purpose",
          start: min(26.3),
          end: min(28.8),
          prompt: "Write 6 small Markdown files exercising CRLF, BOM, empty front matter, unicode titles, nested lists and fenced code without a language.",
          tokens: 19_200,
          steps: [
            { at: min(26.6), tool: "Write", input: "tests/fixtures/edge/crlf.md", files: ["tests/fixtures/edge/crlf.md"] },
            { at: min(27.1), tool: "Write", input: "tests/fixtures/edge/bom.md", files: ["tests/fixtures/edge/bom.md"] },
            { at: min(27.7), tool: "Write", input: "tests/fixtures/edge/unicode-title.md", files: ["tests/fixtures/edge/unicode-title.md"] },
            { at: min(28.6), msg: "Six edge-case files written." },
          ],
          summary: "Six edge-case files covering CRLF, BOM, empty front matter, unicode and code fences.",
        },
      ],
    },
    {
      ref: "c6d1f0b4",
      title: "Snapshot test runner",
      type: "general-purpose",
      start: min(25.1),
      end: min(30.4),
      prompt: "Write tests/e2e/run.ts: build each fixture with the CLI into a temp dir and compare the HTML tree against committed snapshots. Provide UPDATE_SNAPSHOTS=1.",
      tokens: 36_900,
      steps: [
        { at: min(25.6), tool: "Write", input: "tests/e2e/run.ts", files: ["tests/e2e/run.ts"] },
        { at: min(27.9), tool: "Write", input: "tests/e2e/blog.test.ts", files: ["tests/e2e/blog.test.ts"] },
        { at: min(30.2), msg: "Runner and per-fixture tests written; UPDATE_SNAPSHOTS=1 regenerates." },
      ],
      summary: "tests/e2e/run.ts plus one test file per fixture.",
    },
  ],
  usage: { input: 1_390_000, output: 44_800, cached: 1_105_000, cost: 3.12 },
  handoff:
    "## Summary\nAdded fixture sites (blog, docs, edge) and snapshot-based end-to-end tests that run the real CLI.\n\n## Decisions\n- Tests pin TZ=UTC so date rendering is deterministic\n\n## Facts\n- `UPDATE_SNAPSHOTS=1 npm test` regenerates snapshots\n- e2e tests take ~14 s; they build into os.tmpdir()\n\n## Open questions\n- None\n\n## Next steps\n- Run e2e tests in CI on Linux and macOS\n",
  diff: [
    { path: "tests/e2e/run.ts", added: 84, removed: 0 },
    { path: "tests/e2e/blog.test.ts", added: 31, removed: 0 },
    { path: "tests/fixtures/blog/posts/hello.md", added: 9, removed: 0 },
    { path: "tests/fixtures/edge/crlf.md", added: 6, removed: 0 },
    { path: "package.json", added: 3, removed: 1 },
  ],
  commits: 3,
  finalText: "E2E suite ready; see HANDOFF.md.",
};

const docs: WorkerSpec = {
  taskId: "docs-site",
  start: min(24.0),
  end: min(31.9),
  steps: [
    { at: min(24.2), tool: "Read", input: ".octoswarm/memory/handoffs/layout-templates.md", files: [".octoswarm/memory/handoffs/layout-templates.md"] },
    { at: min(25.0), tool: "Write", input: "docs/index.md", files: ["docs/index.md"] },
    { at: min(26.4), tool: "Write", input: "docs/guide/config.md", files: ["docs/guide/config.md"] },
    { at: min(27.9), tool: "Write", input: "docs/guide/themes.md", files: ["docs/guide/themes.md"] },
    { at: min(29.6), tool: "Bash", input: "npx tsx src/cli.ts build docs", output: "Built 6 pages in 38ms -> docs/_site" },
    { at: min(30.8), tool: "Bash", input: 'git add docs && git commit -m "Docs site built with mdsite"', output: "[...] Docs site built with mdsite" },
    { at: min(31.6), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  usage: { input: 520_000, output: 30_200, cached: 410_000, cost: 1.21 },
  handoff:
    "## Summary\nWrote the documentation as an mdsite project in docs/ (install, config, themes, CLI reference) and built it with the CLI.\n\n## Decisions\n- docs/_site is git-ignored; only sources are committed\n\n## Facts\n- `npx tsx src/cli.ts build docs` builds the docs in about 40 ms\n\n## Open questions\n- None\n\n## Next steps\n- Publish docs/_site with a static host\n",
  diff: [
    { path: "docs/index.md", added: 42, removed: 0 },
    { path: "docs/guide/config.md", added: 66, removed: 0 },
    { path: "docs/guide/themes.md", added: 51, removed: 0 },
    { path: "docs/mdsite.config.json", added: 6, removed: 0 },
  ],
  commits: 1,
  finalText: "Docs written; see HANDOFF.md.",
};

spawnWorker(e2e);
spawnWorker(docs);

integrate(sse);
remember(min(28.53), "dev-server-sse-a1", "decision", "Reload client is injected before </body> only in serve mode", "dev-server-sse", "dev-server-sse");
remember(min(28.53), "dev-server-sse-a1", "fact", "node:fs.watch on macOS reports directory renames twice; changes are debounced by 80 ms", "dev-server-sse", "dev-server-sse");
remember(min(28.54), "dev-server-sse-a1", "progress", "Live reload via SSE, no new dependencies: serve on 127.0.0.1 with SSE reload", "dev-server-sse", "dev-server-sse");
writePlan(min(28.55), "orchestrator");

integrate(docs);
remember(min(32.03), "docs-site-a1", "fact", "`npx tsx src/cli.ts build docs` builds the docs in about 40 ms", "docs-site", "docs-site");
remember(min(32.04), "docs-site-a1", "progress", "Docs site built with mdsite: documentation for install, config and themes", "docs-site", "docs-site");
writePlan(min(32.05), "orchestrator");

integrate(e2e, { conflict: ["package.json"] });
writePlan(min(35.7), "orchestrator");

const p3 = plannerSession(
  3,
  min(35.9),
  min(37.0),
  "Merging e2e-tests into the integration branch conflicted in: package.json. Branch is intact; add a task that merges it into the current integration branch and resolves the conflict.",
  [
    { at: min(36.0), tool: "shell", input: "git diff integration...e2e-tests -- package.json", output: '-    "serve": "tsx src/cli.ts serve"\n+    "test": "TZ=UTC vitest run"' },
    { at: min(36.7), msg: "Both branches edited the scripts block. A small resolution task keeps both scripts." },
  ],
  { input: 29_800, output: 2_400, cached: 24_000, cost: 0.14 },
);
planRevision = 3;
planSummary = "Resolve the package.json conflict between e2e-tests and dev-server-sse.";
addTasks(
  min(37.05),
  [
    {
      id: "merge-e2e-tests",
      title: "Resolve package.json conflict and merge e2e tests",
      objective: `Merge branch octoswarm/${RUN_ID}/e2e-tests into your worktree, resolve the package.json scripts conflict keeping both \`serve\` and the TZ=UTC \`test\` script, and make sure the full test suite passes.`,
      ownedPaths: ["package.json", "tests/e2e/**", "tests/fixtures/**"],
      dependsOn: [],
      definitionOfDone: ["package.json keeps both scripts", "npm test passes including e2e"],
    },
  ],
  3,
);
emit(min(37.06), { type: "plan_revised", revision: 3, trigger: "merge_conflict:e2e-tests", agentId: p3, summary: planSummary, added: ["merge-e2e-tests"], cancelled: [], goalComplete: false });
writePlan(min(37.07), p3);
setStatus(min(37.1), "merge-e2e-tests", "queued");

const mergeFix: WorkerSpec = {
  taskId: "merge-e2e-tests",
  start: min(37.2),
  end: min(41.6),
  steps: [
    { at: min(37.4), tool: "Bash", input: `git merge octoswarm/${RUN_ID}/e2e-tests`, output: "CONFLICT (content): Merge conflict in package.json", ok: false },
    { at: min(37.9), tool: "Read", input: "package.json", files: ["package.json"] },
    { at: min(38.3), tool: "Edit", input: "package.json", files: ["package.json"] },
    { at: min(38.9), tool: "Bash", input: "npm test", output: " Test Files  9 passed (9)\n      Tests  48 passed (48)", dur: 26000 },
    { at: min(40.6), tool: "Bash", input: 'git commit -am "Merge e2e-tests; keep serve and TZ=UTC test scripts"', output: "[...] Merge e2e-tests" },
    { at: min(41.3), tool: "Write", input: "HANDOFF.md", files: ["HANDOFF.md"] },
  ],
  usage: { input: 310_000, output: 7_900, cached: 250_000, cost: 0.71 },
  handoff:
    "## Summary\nMerged the e2e-tests branch and resolved the package.json scripts conflict; all 48 tests pass.\n\n## Decisions\n- Kept both `serve` and `test` (TZ=UTC) scripts\n\n## Facts\n- Full suite takes ~26 s with e2e\n\n## Open questions\n- None\n\n## Next steps\n- None\n",
  diff: [
    { path: "package.json", added: 4, removed: 1 },
    { path: "tests/e2e/run.ts", added: 84, removed: 0 },
    { path: "tests/e2e/blog.test.ts", added: 31, removed: 0 },
  ],
  commits: 1,
  finalText: "Conflict resolved; see HANDOFF.md.",
};
spawnWorker(mergeFix);
integrate(mergeFix);
remember(min(41.73), "merge-e2e-tests-a1", "decision", "Tests pin TZ=UTC so date rendering is deterministic", "merge-e2e-tests", "merge-e2e-tests");
remember(min(41.73), "merge-e2e-tests-a1", "fact", "`UPDATE_SNAPSHOTS=1 npm test` regenerates e2e snapshots; full suite takes ~26 s", "merge-e2e-tests", "merge-e2e-tests");
remember(min(41.74), "merge-e2e-tests-a1", "progress", "Resolve package.json conflict and merge e2e tests: all 48 tests pass", "merge-e2e-tests", "merge-e2e-tests");
writePlan(min(41.75), "orchestrator");

const p4 = plannerSession(
  4,
  min(42.0),
  min(43.1),
  "All current tasks are settled (done: 6, blocked: 1, failed: 1). Review the merged work on the integration branch against the goal: add the next tasks, or set goalComplete if the goal is met.",
  [
    { at: min(42.2), tool: "shell", input: "npm test && npx tsx src/cli.ts build docs", output: "Tests  48 passed (48)\nBuilt 6 pages in 37ms" },
    { at: min(42.8), msg: "Every part of the goal is merged and tested. dev-server stays blocked on record; dev-server-sse superseded it. Goal complete." },
  ],
  { input: 33_100, output: 1_900, cached: 27_000, cost: 0.15 },
);
planRevision = 4;
planSummary = "Goal complete: CLI, rendering, templates, SSE dev server, e2e tests and docs are merged.";
emit(min(43.15), { type: "plan_revised", revision: 4, trigger: "plan_exhausted", agentId: p4, summary: planSummary, added: [], cancelled: [], goalComplete: true });
writePlan(min(43.2), p4);
emit(min(43.3), { type: "checkpoint", integrationSha: "9c4e1b7a2f60", label: "run completed" });
emit(min(43.35), { type: "agent_finished", agentId: "orchestrator", status: "done", summary: "planner reported the goal complete" });
emit(min(43.4), { type: "run_finished", status: "completed", reason: "planner reported the goal complete", integrationSha: "9c4e1b7a2f60" });

/* ---------- write ---------- */

pending.sort((a, b) => a.at - b.at || a.order - b.order);
const events: RunEvent[] = pending.map((item, index) => ({ ...item.event, seq: index + 1, ts: new Date(item.at).toISOString() }) as RunEvent);
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
writeFileSync(
  join(OUT, "manifest.json"),
  `${JSON.stringify(
    {
      runId: RUN_ID,
      product: "octoswarm 0.1.0",
      goal: GOAL,
      createdAt: new Date(T0).toISOString(),
      repo: "~/code/mdsite",
      baseSha: "4f1c2a9d7e3b",
      integrationBranch: INTEGRATION,
      node: "v24.3.0",
      git: "git version 2.50.1",
      roles: { planner: PLANNER, worker: WORKER },
      promptHashes: {},
      envKeysPresent: ["ANTHROPIC_API_KEY", "CODEX_API_KEY"],
      sessions: [{ startedAt: new Date(T0).toISOString(), version: "0.1.0", backends: { codex: "codex-cli 0.153.4", "claude-code": "2.1.238 (Claude Code)" } }],
      simulated: true,
      note: "Synthetic demo run generated by scripts/make-demo.ts; no API calls were made.",
    },
    null,
    2,
  )}\n`,
);
const memorySlicesCount = events.filter((event) => event.type === "memory_read").reduce((sum, event) => sum + (event as { slices: MemorySlice[] }).slices.length, 0);
process.stdout.write(`Wrote ${events.length} events (${memorySlicesCount} memory slices) to ${OUT}\n`);
