/**
 * Browser smoke check of the coordination tracker views against the fixture run, in light and
 * dark themes. Not part of `pnpm test`: it needs a built UI and a Chromium.
 *
 *   pnpm build && PLAYWRIGHT_CHROMIUM_PATH=... npx tsx tests/fixtures/coordination/smoke.ts
 */
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { TrackerServer } from "../../../src/server/server.js";
const root = resolve(import.meta.dirname, "..", "..", "..");
const runDir = join(root, "tests/fixtures/coordination/run");
const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), runDirs: [runDir], mode: "replay" });
const origin = await server.listen();
const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH });
const out: string[] = [];
const errors: string[] = [];
for (const theme of ["light", "dark"]) {
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.addInitScript((t) => localStorage.setItem("octoswarm.theme", t), theme);
  await page.goto(`${origin}/?view=graph`);
  await page.waitForSelector(".react-flow__edge.flow-message", { timeout: 10000 });
  const edges = await page.$$eval(".react-flow__edge.flow-message", (els) => els.map((e) => e.getAttribute("data-id") ?? e.getAttribute("aria-label") ?? e.className.toString()));
  out.push(`${theme} theme attr=${await page.evaluate(() => document.documentElement.dataset.theme)} message edges=${edges.length} ${JSON.stringify(edges)}`);
  await page.screenshot({ path: `${process.env.SMOKE_OUT ?? "/tmp"}/smoke-${theme}-graph.png` });
  await page.goto(`${origin}/?view=messages`);
  await page.waitForSelector(".message-item");
  out.push(`${theme} threads=${await page.$$eval(".thread-item", (e) => e.length)} items=${await page.$$eval(".message-item", (e) => e.length)} chips=${JSON.stringify(await page.$$eval(".read-chip", (e) => e.map((x) => x.textContent)))}`);
  await page.screenshot({ path: `${process.env.SMOKE_OUT ?? "/tmp"}/smoke-${theme}-messages.png` });
  await page.goto(`${origin}/?view=locks`);
  await page.waitForSelector(".locks-active");
  out.push(`${theme} active=${JSON.stringify(await page.$$eval(".locks-active tbody tr", (e) => e.map((x) => x.textContent)))} ended=${await page.$$eval(".locks-ended tbody tr", (e) => e.length)} denied=${await page.$$eval(".locks-denied tbody tr", (e) => e.length)} commits=${await page.$$eval(".locks-commits tbody tr", (e) => e.length)}`);
  await page.screenshot({ path: `${process.env.SMOKE_OUT ?? "/tmp"}/smoke-${theme}-locks.png` });
  // Scrub to before the renewal: TTL follows the replay cursor.
  await page.goto(`${origin}/?view=locks&at=12`);
  await page.waitForSelector(".locks-active");
  out.push(`${theme} at=12 active=${JSON.stringify(await page.$$eval(".locks-active tbody tr td.ttl", (e) => e.map((x) => x.textContent)))}`);
  await page.close();
}
console.log(out.join("\n"));
console.log("errors:", errors);
if (errors.length > 0) process.exitCode = 1;
await browser.close();
await server.close();
