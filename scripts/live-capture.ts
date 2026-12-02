/**
 * Records the agent graph during a synthetic live run: the events of a recorded run are written
 * to a fresh log on a compressed schedule while a live tracker tails it, as during a real run.
 *
 *   pnpm build && tsx scripts/live-capture.ts <sourceRunDir> <outDir> [name]
 *
 * Writes <name>.webm (plus <name>.mp4 and <name>.gif when ffmpeg is on PATH or FFMPEG is set)
 * and a few stills. CAPTURE_SECONDS sets the length (default 30), DIRECTION is LR or TB, THEME is dark
 * or light, MOTION=off turns animations off. OCTOSWARM_ROOT picks the build whose dist/ui is
 * served, to record another version.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { TrackerServer } from "../src/server/server.js";

const root = resolve(process.env.OCTOSWARM_ROOT ?? join(import.meta.dirname, ".."));
const source = resolve(process.argv[2] ?? join(root, "examples", "demo"));
const outDir = resolve(process.argv[3] ?? join(root, "docs", "recordings"));
const name = process.argv[4] ?? "graph-live";
const seconds = Number(process.env.CAPTURE_SECONDS ?? 30);
const direction = process.env.DIRECTION === "TB" ? "TB" : "LR";
const theme = process.env.THEME === "light" ? "light" : "dark";
const motion = process.env.MOTION === "off" ? "off" : "on";
const ffmpeg = process.env.FFMPEG ?? "ffmpeg";

/** Real gaps longer than this play as if they were this long, so idle stretches stay short. */
const GAP_CAP_MS = 4 * 60_000;
const STILLS = 4;

const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

async function main(): Promise<void> {
  const lines = readFileSync(join(source, "events.jsonl"), "utf8").split("\n").filter((line) => line.trim());
  const events = lines.map((line) => JSON.parse(line) as { ts: string; [key: string]: unknown });
  const { simulated: _simulated, note: _note, ...manifest } = JSON.parse(readFileSync(join(source, "manifest.json"), "utf8")) as { runId: string; createdAt: string; simulated?: boolean; note?: string };

  const runDir = join(outDir, `${name}-run`);
  rmSync(runDir, { recursive: true, force: true });
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "manifest.json"), JSON.stringify({ ...manifest, createdAt: new Date().toISOString() }, null, 2));
  writeFileSync(join(runDir, "run.lock"), String(process.pid));
  const log = join(runDir, "events.jsonl");
  const write = (event: (typeof events)[number]): void => appendFileSync(log, `${JSON.stringify({ ...event, ts: new Date().toISOString() })}\n`);
  write(events[0]!);

  const gaps = events.map((event, index) => (index === 0 ? 0 : Math.min(GAP_CAP_MS, Math.max(0, Date.parse(event.ts) - Date.parse(events[index - 1]!.ts)))));
  const total = gaps.reduce((sum, gap) => sum + gap, 0) || 1;
  const scale = (seconds * 1000) / total;

  const server = new TrackerServer({ port: 0, uiDir: join(root, "dist", "ui"), runDirs: [runDir], mode: "live" });
  const origin = await server.listen();
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH || undefined });
  const size = { width: 1440, height: 900 };
  const context = await browser.newContext({ viewport: size, recordVideo: { dir: outDir, size } });
  await context.addInitScript(
    ([dir, on]) => {
      window.localStorage.setItem("octoswarm.graph.direction", dir);
      window.localStorage.setItem("octoswarm.motion", on);
    },
    [direction, motion] as const,
  );
  const page = await context.newPage();
  const written: string[] = [];
  try {
    await page.goto(`${origin}/?run=${encodeURIComponent(manifest.runId)}&view=graph&theme=${theme}`);
    await page.waitForSelector(".react-flow", { timeout: 15_000 });
    await sleep(800);
    let elapsed = 0;
    let nextStill = 1;
    for (let index = 1; index < events.length; index++) {
      const delay = gaps[index]! * scale;
      if (delay >= 1) await sleep(delay);
      elapsed += delay;
      write(events[index]!);
      if (nextStill < STILLS && elapsed >= (seconds * 1000 * nextStill) / STILLS) {
        const still = join(outDir, `${name}-still-${nextStill}.png`);
        await page.screenshot({ path: still });
        written.push(still);
        nextStill++;
      }
    }
    await sleep(2500);
    rmSync(join(runDir, "run.lock"), { force: true });
    const still = join(outDir, `${name}-still-${STILLS}.png`);
    await page.screenshot({ path: still });
    written.push(still);
  } finally {
    const video = page.video();
    await context.close();
    await browser.close();
    await server.close();
    if (video) {
      const webm = join(outDir, `${name}.webm`);
      renameSync(await video.path(), webm);
      written.push(webm);
      const mp4 = join(outDir, `${name}.mp4`);
      const gif = join(outDir, `${name}.gif`);
      const toMp4 = spawnSync(ffmpeg, ["-loglevel", "error", "-y", "-i", webm, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-crf", "23", "-movflags", "+faststart", mp4]);
      if (toMp4.status === 0) written.push(mp4);
      const toGif = spawnSync(ffmpeg, ["-loglevel", "error", "-y", "-i", webm, "-vf", "fps=15,scale=960:-1:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", gif]);
      if (toGif.status === 0) written.push(gif);
    }
  }
  process.stdout.write(`${written.join("\n")}\n`);
}

await main();
