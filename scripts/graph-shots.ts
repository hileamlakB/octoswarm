/**
 * Screenshots of the agent graph for one run, in both layout directions and both themes.
 *
 *   pnpm build && tsx scripts/graph-shots.ts <runDir> <outDir> [prefix] [at]
 *
 * `at` replays to that event index first (default: the end). Set PLAYWRIGHT_CHROMIUM_PATH to use
 * an installed Chromium.
 */
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { summarizeRun } from "../src/state/run-store.js";
import { TrackerServer } from "../src/server/server.js";

const root = resolve(import.meta.dirname, "..");
const runDir = resolve(process.argv[2] ?? join(root, "examples", "demo"));
const outDir = resolve(process.argv[3] ?? join(root, "docs", "screenshots"));
const prefix = process.argv[4] ?? "graph";
const at = process.argv[5];

async function main(): Promise<void> {
  const summary = summarizeRun(runDir);
  if (!summary) throw new Error(`No run in ${runDir}`);
  mkdirSync(outDir, { recursive: true });
  const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), runDirs: [runDir], mode: "replay" });
  const origin = await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  const written: string[] = [];
  try {
    for (const direction of ["LR", "TB"] as const) {
      for (const theme of ["dark", "light"] as const) {
        const context = await browser.newContext({ viewport: { width: 1680, height: 1000 }, deviceScaleFactor: 2 });
        await context.addInitScript((value) => window.localStorage.setItem("octoswarm.graph.direction", value), direction);
        const page = await context.newPage();
        const cursor = at === undefined ? "" : `&at=${at}`;
        await page.goto(`${origin}/?run=${encodeURIComponent(summary.runId)}&replay=1&view=graph&theme=${theme}${cursor}`);
        await page.waitForSelector(".react-flow__node", { timeout: 15_000 });
        await page.waitForTimeout(2500);
        const file = join(outDir, `${prefix}-${direction.toLowerCase()}-${theme}.png`);
        await page.screenshot({ path: file });
        written.push(file);
        await context.close();
      }
    }
  } finally {
    await browser.close();
    await server.close();
  }
  process.stdout.write(`${written.join("\n")}\n`);
}

await main();
