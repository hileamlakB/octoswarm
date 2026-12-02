/// <reference lib="dom" />
/**
 * Replays a run in headless Chromium with play, scrub and speed changes, and counts what a
 * viewer would see flicker: graph nodes re-created, enter animations replayed on nodes that
 * were already there, the loading state flashing, and viewport jumps.
 *
 *   pnpm build && tsx scripts/replay-flicker.ts [runDir] [videoDir]
 *
 * Prints one JSON line. With `videoDir`, also records the session as a webm.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { summarizeRun } from "../src/state/run-store.js";
import { TrackerServer } from "../src/server/server.js";

const root = resolve(process.env.OCTOSWARM_ROOT ?? join(import.meta.dirname, ".."));
const runDir = resolve(process.argv[2] ?? join(root, "examples", "demo"));
const videoDir = process.argv[3] ? resolve(process.argv[3]) : undefined;

interface Probe {
  remounts: number;
  replayedEnters: number;
  loadingFlashes: number;
  emptyFrames: number;
  viewportMoves: number;
  maxNodes: number;
  frames: number;
  longFrames: number;
  worstFrameMs: number;
}

/** Runs in the page: watches node elements, enter animations, the loading state and the viewport. */
const PROBE = `(() => {
  const probe = { remounts: 0, replayedEnters: 0, loadingFlashes: 0, emptyFrames: 0, viewportMoves: 0, maxNodes: 0, frames: 0, longFrames: 0, worstFrameMs: 0 };
  let lastFrame = performance.now();
  const seen = new Map();
  const everSeen = new Set();
  window.__probe = probe;
  const scan = () => {
    const nodes = [...document.querySelectorAll(".react-flow__node")];
    probe.maxNodes = Math.max(probe.maxNodes, nodes.length);
    for (const node of nodes) {
      const id = node.getAttribute("data-id") || "";
      const before = seen.get(id);
      if ((before && before !== node) || (!before && everSeen.has(id))) probe.remounts++;
      seen.set(id, node);
      everSeen.add(id);
    }
    for (const [id, node] of seen) if (!node.isConnected) seen.delete(id);
  };
  scan();
  new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
  const entered = new Set();
  document.addEventListener("animationstart", (event) => {
    if (!/enter/.test(event.animationName)) return;
    const id = event.target.closest(".react-flow__node")?.getAttribute("data-id");
    if (!id) return;
    if (entered.has(id)) probe.replayedEnters++;
    entered.add(id);
  });
  let lastTransform = "";
  const frame = (now) => {
    const delta = now - lastFrame;
    lastFrame = now;
    probe.frames++;
    if (delta > 34) probe.longFrames++;
    probe.worstFrameMs = Math.max(probe.worstFrameMs, Math.round(delta));
    const viewport = document.querySelector(".react-flow__viewport");
    const transform = viewport ? viewport.style.transform : "";
    if (transform !== lastTransform) probe.viewportMoves++;
    lastTransform = transform;
    if ((document.querySelector(".empty-title")?.textContent || "").startsWith("Loading")) probe.loadingFlashes++;
    if (!document.querySelector(".react-flow")) probe.emptyFrames++;
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
})()`;

async function main(): Promise<void> {
  const summary = summarizeRun(runDir);
  if (!summary) throw new Error(`No run in ${runDir}`);
  const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), runDirs: [runDir], mode: "replay" });
  const origin = await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  if (videoDir) mkdirSync(videoDir, { recursive: true });
  const context = await browser.newContext({ viewport: { width: 1440, height: 860 }, ...(videoDir ? { recordVideo: { dir: videoDir, size: { width: 1440, height: 860 } } } : {}) });
  const page = await context.newPage();
  try {
    await page.goto(`${origin}/?run=${encodeURIComponent(summary.runId)}&replay=1&view=graph&theme=dark`);
    await page.waitForSelector(".react-flow__node", { timeout: 15_000 });
    await page.waitForTimeout(1200);
    // A string, so the bundler's helpers never leak into the page.
    await page.evaluate(PROBE);
    const scrub = async (fraction: number): Promise<void> => {
      await page.evaluate((value) => {
        const input = document.querySelector<HTMLInputElement>(".scrubber");
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
        setter?.call(input, String(Math.round(Number(input.max) * value)));
        input.dispatchEvent(new Event("input", { bubbles: true }));
      }, fraction);
    };
    // Play from the start at 100x, change speed mid-run, then scrub around.
    await page.selectOption(".speed-select", "100");
    await scrub(0);
    await page.click(".play-button");
    await page.waitForTimeout(5000);
    await page.selectOption(".speed-select", "300");
    await page.waitForTimeout(4000);
    await page.click(".play-button");
    for (const fraction of [0.35, 0.36, 0.5, 0.52, 0.8, 0.79, 0.95, 0.6]) {
      await scrub(fraction);
      await page.waitForTimeout(350);
    }
    await page.click(".play-button");
    await page.waitForTimeout(3000);
    const probe = await page.evaluate(() => (window as unknown as { __probe: Probe }).__probe);
    process.stdout.write(`${JSON.stringify(probe)}\n`);
  } finally {
    await context.close();
    await browser.close();
    await server.close();
  }
}

await main();
