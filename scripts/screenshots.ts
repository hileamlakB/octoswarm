/// <reference lib="dom" />
/**
 * Captures README screenshots of the tracker UI replaying a run, using headless Chromium.
 *
 *   pnpm build && pnpm screenshots [runDir] [outDir] [filePrefix]
 *
 * Defaults: runDir examples/demo, outDir docs/screenshots. SHOTS=graph,timeline limits which
 * shots are taken. Set PLAYWRIGHT_CHROMIUM_PATH to use an already-installed Chromium instead of
 * the one Playwright expects.
 *
 * The "busy" moment is the latest event at which nearly the peak number of agents were running,
 * so the graph shows live work well into the run rather than a finished run.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium, type Page } from "playwright";
import { readEvents } from "../src/events/log.js";
import { applyEvent, createRunState, type RunState } from "../src/state/run-state.js";
import { runPaths, summarizeRun } from "../src/state/run-store.js";
import { TrackerServer } from "../src/server/server.js";

const root = resolve(import.meta.dirname, "..");
const runDir = resolve(process.argv[2] ?? join(root, "examples", "demo"));
const outDir = resolve(process.argv[3] ?? join(root, "docs", "screenshots"));
/** Optional file prefix (e.g. "real-") so several runs can share one screenshot directory. */
const prefix = process.argv[4] ?? "";
const VIEWPORT = { width: 1680, height: 1000 };

interface Shot {
  file: string;
  query: string;
  ready: string;
  tab?: string;
  /** Click the first button with this text before capturing. */
  click?: string;
  /** Only taken when named in SHOTS. */
  optional?: boolean;
  /** Hover the middle of the last edge matching this selector before capturing. */
  hoverEdge?: string;
  /** Press the graph's zoom-out control this many times before capturing. */
  zoomOut?: number;
}

interface Moment {
  /** Replay position; absent when the finished run is the better picture. */
  seq?: number;
  focusAgentId?: string;
}

function busiestMoment(state: RunState, events: ReturnType<typeof readEvents>): Moment {
  const activeAt: number[] = [];
  for (const event of events) {
    applyEvent(state, event);
    activeAt.push(Object.values(state.agents).filter((agent) => agent.role !== "orchestrator" && agent.status === "running").length);
  }
  const peak = Math.max(0, ...activeAt);
  const workers = (snapshot: RunState) => Object.values(snapshot.agents).filter((agent) => agent.role === "worker");
  // With at most one agent ever working, a mid-run frame shows nothing extra; show the finished run.
  if (peak < 2) {
    const focus = workers(state).sort((a, b) => b.children.length - a.children.length || b.toolCalls - a.toolCalls)[0];
    return { focusAgentId: focus?.id };
  }
  let index = activeAt.length - 1;
  while (index > 0 && (activeAt[index] ?? 0) < peak - 1) index--;
  const seq = events[index]?.seq ?? 0;

  const snapshot = createRunState();
  for (const event of events.slice(0, index + 1)) applyEvent(snapshot, event);
  const running = workers(snapshot).filter((agent) => agent.status === "running");
  const focus = (running.length > 0 ? running : workers(snapshot)).sort((a, b) => b.children.length - a.children.length || b.toolCalls - a.toolCalls)[0];
  return { seq, focusAgentId: focus?.id };
}

async function settle(page: Page, selector: string): Promise<void> {
  await page.waitForSelector(selector, { timeout: 15_000 });
  await page.waitForTimeout(1_800);
}

/** Moves the mouse onto the middle of the last matching edge path so its hover card shows. */
async function hoverEdgeMidpoint(page: Page, selector: string): Promise<void> {
  const point = await page.evaluate((edgeSelector) => {
    const paths = [...document.querySelectorAll<SVGPathElement>(`${edgeSelector} path.react-flow__edge-path`)];
    const path = paths.at(-1);
    const matrix = path?.getScreenCTM();
    if (!path || !matrix) return undefined;
    const middle = path.getPointAtLength(path.getTotalLength() / 2);
    return { x: middle.x * matrix.a + matrix.e, y: middle.y * matrix.d + matrix.f };
  }, selector);
  if (!point) throw new Error(`No edge matches ${selector}`);
  await page.mouse.move(point.x, point.y);
  await page.waitForTimeout(500);
}

async function main(): Promise<void> {
  const summary = summarizeRun(runDir);
  if (!summary) throw new Error(`No run found in ${runDir}`);
  const events = readEvents(runPaths(runDir).events);
  const moment = busiestMoment(createRunState(), events);
  const at = moment.seq === undefined ? "" : `&at=${moment.seq}`;
  const finalState = createRunState();
  for (const event of events) applyEvent(finalState, event);
  const showcaseWorker = Object.values(finalState.agents)
    .filter((agent) => agent.role === "worker" && agent.memoryAdded.some((entry) => entry.kind !== "plan" && entry.kind !== "handoff"))
    .sort((a, b) => b.children.length - a.children.length || b.memoryGiven.length - a.memoryGiven.length)[0] ??
    Object.values(finalState.agents).find((agent) => agent.role === "worker");

  const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), runDirs: [runDir], mode: "replay" });
  const origin = await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  try {
    const page = await browser.newPage({ viewport: VIEWPORT, deviceScaleFactor: 2 });
    const base = `${origin}/?run=${encodeURIComponent(summary.runId)}&replay=1`;
    mkdirSync(outDir, { recursive: true });
    const agentParam = (id: string | undefined): string => (id ? `&agent=${encodeURIComponent(id)}` : "");
    const allShots: Shot[] = [
      { file: "graph.png", query: `view=graph&theme=dark${at}`, ready: ".react-flow__node" },
      { file: "graph-light.png", query: `view=graph&theme=light${at}`, ready: ".react-flow__node" },
      { file: "flows.png", query: "view=graph&theme=dark&deps=1&memory=1", ready: ".react-flow__node" },
      { file: "edge-hover.png", query: "view=graph&theme=light", ready: ".react-flow__edge", hoverEdge: ".react-flow__edge.flow-return" },
      { file: "side-panel.png", query: `view=graph&theme=dark${at}${agentParam(moment.focusAgentId)}`, ready: ".side-panel" },
      { file: "side-panel-light.png", query: `view=graph&theme=light${at}${agentParam(moment.focusAgentId)}`, ready: ".side-panel" },
      { file: "agent-memory.png", query: `view=graph&theme=light${agentParam(showcaseWorker?.id)}`, ready: ".side-panel", tab: "Memory" },
      { file: "agent-brief.png", query: `view=graph&theme=light${agentParam(showcaseWorker?.id)}`, ready: ".side-panel", tab: "Brief" },
      { file: "timeline.png", query: "view=timeline&theme=dark", ready: ".timeline" },
      { file: "timeline-light.png", query: "view=timeline&theme=light", ready: ".timeline" },
      { file: "task-dag.png", query: "view=tasks&theme=light", ready: ".react-flow__node" },
      { file: "memory.png", query: "view=memory&theme=light", ready: ".memory-view" },
      { file: "memory-dark.png", query: "view=memory&theme=dark", ready: ".memory-view" },
      { file: "result.png", query: "view=result&theme=light", ready: ".result-view" },
      { file: "overview.png", query: `view=graph&theme=light${agentParam(moment.focusAgentId)}`, ready: ".side-panel", optional: true },
      { file: "agent-details.png", query: `view=graph&theme=light${agentParam(showcaseWorker?.id)}`, ready: ".side-panel", click: "Details", optional: true },
      { file: "zoomed-out.png", query: "view=graph&theme=light", ready: ".react-flow__node", zoomOut: 4, optional: true },
      { file: "legend.png", query: "view=graph&theme=light", ready: ".react-flow__node", click: "Legend", optional: true },
    ];
    const wanted = process.env.SHOTS?.split(",").map((name) => `${name.trim()}.png`);
    const shots = wanted ? allShots.filter((shot) => wanted.includes(shot.file)) : allShots.filter((shot) => !shot.optional);
    for (const shot of shots) {
      await page.goto(`${base}&${shot.query}`);
      await settle(page, shot.ready);
      if (shot.tab) {
        await page.locator('[role="tab"]', { hasText: shot.tab }).click();
        await page.waitForTimeout(400);
      }
      if (shot.click) {
        await page.locator("button", { hasText: shot.click }).first().click();
        await page.waitForTimeout(400);
      }
      for (let step = 0; step < (shot.zoomOut ?? 0); step++) {
        await page.locator(".react-flow__controls-zoomout").click();
        await page.waitForTimeout(250);
      }
      if (shot.hoverEdge) await hoverEdgeMidpoint(page, shot.hoverEdge);
      await page.screenshot({ path: join(outDir, `${prefix}${shot.file}`) });
    }
  } finally {
    await browser.close();
    await server.close();
  }
  process.stdout.write(`Screenshots written to ${outDir} (${moment.seq === undefined ? "finished state" : `busy moment at event ${moment.seq}`})\n`);
}

await main();
