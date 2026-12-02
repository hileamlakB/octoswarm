import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { applyArtifactEvent, createArtifactState, globsMatcher, milestoneOf, reportLinks, DEFAULT_IGNORE, DEFAULT_WATCH } from "../src/artifacts/kinds.js";
import { ArtifactError, ArtifactStore } from "../src/artifacts/store.js";
import { ArtifactWatcher } from "../src/artifacts/watch.js";
import { DEFAULT_CONFIG, ConfigError, mergeConfig } from "../src/config/config.js";
import { startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { ArtifactEvent, RunEvent } from "../src/events/types.js";
import { TrackerServer } from "../src/server/server.js";
import { applyEvent, createRunState } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

/** A valid 1x1 PNG, plus a byte that makes each copy distinct. */
function png(tag = 0): Buffer {
  const base = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082", "hex");
  return Buffer.concat([base, Buffer.from([tag])]);
}

function setup() {
  const dir = tempDir("artifacts-");
  const runDir = join(dir, "run");
  const work = join(dir, "work");
  mkdirSync(runDir, { recursive: true });
  mkdirSync(work, { recursive: true });
  const log = new EventLog(join(runDir, "events.jsonl"));
  log.append({ type: "run_started", runId: "run-1", goal: "g", repo: work, baseSha: "abc", integrationBranch: "i", budget: {} });
  const store = new ArtifactStore(runDir, log, { ...DEFAULT_CONFIG.artifacts });
  const events = () => readEvents(join(runDir, "events.jsonl")).filter((event): event is ArtifactEvent => event.type === "artifact");
  const write = (path: string, data: string | Buffer) => {
    mkdirSync(join(work, path, ".."), { recursive: true });
    writeFileSync(join(work, path), data);
  };
  return { dir, runDir, work, log, store, events, write };
}

describe("artifact kinds", () => {
  it("matches watch and ignore globs", () => {
    const watch = globsMatcher(DEFAULT_WATCH);
    const ignore = globsMatcher(DEFAULT_IGNORE);
    expect(watch("reports/playtest/m2-opus.md")).toBe(true);
    expect(watch("captures/m2/run.avi")).toBe(true);
    expect(watch("deep/dir/shot.PNG")).toBe(true);
    expect(watch("src/main.gd")).toBe(false);
    expect(ignore("assets/sprites/ghost.png")).toBe(true);
    expect(ignore(".godot/imported/x.png")).toBe(true);
    expect(ignore("icon.png.import")).toBe(true);
    expect(ignore("captures/m2/shot.png")).toBe(false);
    expect(globsMatcher(["*.png"])("a/b/c.png")).toBe(true);
    expect(globsMatcher(["a/?.txt"])("a/bb.txt")).toBe(false);
  });

  it("reads milestones from report and capture paths", () => {
    expect(milestoneOf("reports/playtest/m2-opus.md")).toBe("m2");
    expect(milestoneOf("reports/visual/milestone-3-gpt-6.json")).toBe("milestone-3-gpt");
    expect(milestoneOf("captures/m4/shot.png")).toBe("m4");
    expect(milestoneOf("screenshots/title.png")).toBeUndefined();
  });

  it("finds images, links and bare media paths in reports", () => {
    const links = reportLinks('![Fight](../../captures/a.png "t")\nSee [video](captures/run.mp4) and screenshots/b.webp.\n[site](https://x.dev/c.png) ![x](data:image/png;base64,AA)');
    expect(links.map((link) => link.path)).toEqual(["../../captures/a.png", "captures/run.mp4", "screenshots/b.webp"]);
    expect(links[0]?.alt).toBe("Fight");
  });

  it("folds artifact events, patching processed media without losing fields", () => {
    const state = createArtifactState();
    const base = { type: "artifact" as const, artifactId: "a1", agentId: "w", kind: "video", caption: "first", sourcePath: "v.avi", sha256: "s", size: 1, original: { path: "artifacts/s/original.avi", mime: "video/x-msvideo" }, source: "watch" as const, processing: true };
    applyArtifactEvent(state, { ...base, seq: 3, ts: "t" } as ArtifactEvent);
    applyArtifactEvent(state, { type: "artifact_processed", artifactId: "a1", playable: { path: "p.mp4", mime: "video/mp4" }, durationMs: 3000, seq: 5, ts: "t" });
    applyArtifactEvent(state, { ...base, caption: "better", source: "tool", processing: undefined, seq: 9, ts: "t2" } as ArtifactEvent);
    expect(state.order).toEqual(["a1"]);
    expect(state.byAgent.w).toEqual(["a1"]);
    expect(state.items.a1).toMatchObject({ caption: "better", source: "tool", processing: false, durationMs: 3000, seq: 3, playable: { path: "p.mp4" } });
  });

  it("keeps artifacts in run state and ignores them in older readers' shapes", () => {
    const state = createRunState();
    const events: RunEvent[] = [
      { type: "agent_spawned", agentId: "w", role: "worker", backend: "b", model: "m", seq: 1, ts: "t" } as RunEvent,
      { type: "artifact", artifactId: "a1", agentId: "w", kind: "image", sourcePath: "x.png", sha256: "s", size: 1, original: { path: "p", mime: "image/png" }, source: "tool", seq: 2, ts: "t" },
    ];
    for (const event of events) applyEvent(state, event);
    expect(state.artifacts.order).toEqual(["a1"]);
  });
});

describe("artifacts config", () => {
  it("defaults on and accepts a boolean or an object", () => {
    expect(DEFAULT_CONFIG.artifacts).toMatchObject({ enabled: true, transcode: "auto" });
    expect(mergeConfig(DEFAULT_CONFIG, { artifacts: false }).artifacts.enabled).toBe(false);
    const custom = mergeConfig(DEFAULT_CONFIG, { artifacts: { watch: ["out/**"], transcode: "off" } }).artifacts;
    expect(custom).toMatchObject({ enabled: true, watch: ["out/**"], transcode: "off" });
    expect(custom.ignore).toEqual(DEFAULT_IGNORE);
    expect(() => mergeConfig(DEFAULT_CONFIG, { artifacts: { transcode: "always" } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { artifacts: { nope: 1 } })).toThrow(ConfigError);
  });
});

describe("artifact store", () => {
  it("copies by content, records the event and dedupes automatic captures", async () => {
    const { runDir, store, events, write } = setup();
    write("captures/m2/shot.png", png(1));
    const first = await store.attach({ agentId: "w", taskId: "t", root: join(runDir, "..", "work"), path: "captures/m2/shot.png", source: "read" });
    expect(first.duplicate).toBe(false);
    const again = await store.attach({ agentId: "w", root: join(runDir, "..", "work"), path: "captures/m2/shot.png", source: "watch" });
    expect(again).toMatchObject({ artifactId: first.artifactId, duplicate: true });
    await store.attach({ agentId: "w", root: join(runDir, "..", "work"), path: "captures/m2/shot.png", caption: "Title", source: "tool" });

    const recorded = events();
    expect(recorded).toHaveLength(2);
    expect(recorded[0]).toMatchObject({ agentId: "w", taskId: "t", kind: "image", sourcePath: "captures/m2/shot.png", milestone: "m2", width: 1, height: 1, source: "read" });
    expect(recorded[1]).toMatchObject({ artifactId: first.artifactId, caption: "Title", source: "tool" });
    const original = join(runDir, recorded[0]!.original.path);
    expect(readFileSync(original)).toEqual(png(1));
    expect(recorded[0]!.original.path).toMatch(/^artifacts\/[0-9a-f]{2}\/[0-9a-f]{64}\/original\.png$/);
  });

  it("attaches screenshots a report links to", async () => {
    const { work, store, events, write } = setup();
    write("captures/m2/a.png", png(2));
    write("captures/m2/b.png", png(3));
    write("reports/playtest/m2-opus.md", "# Playtest\n\n![Fight](../../captures/m2/a.png)\n\nAlso captures/m2/b.png and ![gone](missing.png)\n");
    const result = await store.attach({ agentId: "w", root: work, path: "reports/playtest/m2-opus.md", caption: "Report", source: "tool" });
    expect(result.linked).toHaveLength(2);
    const recorded = events();
    const report = recorded.find((event) => event.kind === "report")!;
    expect(report).toMatchObject({ milestone: "m2", caption: "Report", links: result.linked });
    expect(recorded.filter((event) => event.source === "report").map((event) => [event.sourcePath, event.caption])).toEqual([
      ["captures/m2/a.png", "Fight"],
      ["captures/m2/b.png", undefined],
    ]);
  });

  it("refuses missing files, secrets, and non-media outside the worktree", async () => {
    const { dir, work, store, write } = setup();
    write(".env.local", "KEY=1");
    write("notes.txt", "x");
    writeFileSync(join(dir, "outside.txt"), "x");
    writeFileSync(join(dir, "outside.png"), png(4));
    const attach = (path: string) => store.attach({ agentId: "w", root: work, path, source: "tool" });
    await expect(attach("nope.png")).rejects.toThrow(/does not exist/);
    await expect(attach(".env.local")).rejects.toBeInstanceOf(ArtifactError);
    await expect(attach("../outside.txt")).rejects.toBeInstanceOf(ArtifactError);
    await expect(attach("notes.txt")).resolves.toMatchObject({ kind: "report" });
    await expect(attach(join(dir, "outside.png"))).resolves.toMatchObject({ kind: "image" });
  });

  it.skipIf(!hasFfmpeg())("transcodes an MJPEG AVI to a playable copy with a poster", async () => {
    const { runDir, work, store, events, log } = setup();
    mkdirSync(join(work, "captures"), { recursive: true });
    const avi = join(work, "captures", "run.avi");
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc=size=320x180:rate=12:duration=1", "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "mjpeg", "-c:a", "pcm_s16le", "-shortest", avi]);
    const result = await store.attach({ agentId: "w", root: work, path: "captures/run.avi", caption: "Run", source: "tool" });
    expect(result.processing).toBe(true);
    await store.idle();
    expect(events()[0]).toMatchObject({ kind: "video", processing: true });
    const processed = readEvents(log.path).find((event) => event.type === "artifact_processed");
    expect(processed).toMatchObject({ artifactId: result.artifactId, width: 320, height: 180 });
    if (processed?.type !== "artifact_processed") throw new Error("no processed event");
    expect(processed.durationMs).toBeGreaterThan(900);
    expect(processed.playable?.mime).toMatch(/^video\/(mp4|webm)$/);
    expect(statSync(join(runDir, processed.playable!.path)).size).toBeGreaterThan(0);
    expect(existsSync(join(runDir, processed.thumb!.path))).toBe(true);
  }, 60_000);

  it("keeps the original only when transcoding is off", async () => {
    const { work, runDir, write } = setup();
    const log = new EventLog(join(runDir, "events.jsonl"));
    const store = new ArtifactStore(runDir, log, { ...DEFAULT_CONFIG.artifacts, transcode: "off" });
    write("captures/clip.webm", "not really a video");
    await store.attach({ agentId: "w", root: work, path: "captures/clip.webm", source: "tool" });
    await store.idle();
    const event = readEvents(log.path).find((item): item is ArtifactEvent => item.type === "artifact")!;
    expect(event.playable?.path).toBe(event.original.path);
  });
});

describe("artifact watcher", () => {
  it("attaches new files under the watch globs and images the agent opened", async () => {
    const { dir, work, store, events, write } = setup();
    write("assets/old.png", png(5));
    const watcher = new ArtifactWatcher(store, { agentId: "w", taskId: "t", root: work, watch: DEFAULT_WATCH, ignore: DEFAULT_IGNORE });
    write("captures/new.png", png(6));
    write("assets/sprite.png", png(7));
    write("src/main.gd", "extends Node");
    const old = Date.now() / 1000 - 10;
    utimesSync(join(work, "captures/new.png"), old, old);
    const outside = join(dir, "gpu.png");
    writeFileSync(outside, png(8));
    watcher.toolCall("w", "c1", "Read", [outside]);
    watcher.toolResult("c1", true);
    watcher.toolCall("w", "c2", "Write", [join(work, "captures/x.png")]);
    await watcher.settle();
    expect(events().map((event) => [event.sourcePath, event.source])).toEqual(
      expect.arrayContaining([
        ["captures/new.png", "watch"],
        [realpathSync(outside), "read"],
      ]),
    );
    expect(events()).toHaveLength(2);
  });
});

function hasFfmpeg(): boolean {
  try {
    execFileSync("ffmpeg", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

describe("artifact route", () => {
  it("serves registered files only, with ranges", async () => {
    const { runDir, work, store, events, write } = setup();
    write("captures/m2/shot.png", png(9));
    const { artifactId } = await store.attach({ agentId: "w", root: work, path: "captures/m2/shot.png", source: "tool" });
    const server = new TrackerServer({ port: 0, uiDir: tempDir("ui-"), runDirs: [runDir], mode: "replay" });
    const url = await server.listen();
    try {
      const base = `${url}/api/runs/run-1/artifacts`;
      const ok = await fetch(`${base}/${artifactId}/original`);
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
      expect(Buffer.from(await ok.arrayBuffer())).toEqual(png(9));

      const partial = await fetch(`${base}/${artifactId}/original`, { headers: { range: "bytes=0-7" } });
      expect(partial.status).toBe(206);
      expect(partial.headers.get("content-range")).toBe(`bytes 0-7/${png(9).length}`);
      expect((await partial.arrayBuffer()).byteLength).toBe(8);
      expect((await fetch(`${base}/${artifactId}/original`, { headers: { range: "bytes=999-" } })).status).toBe(416);

      const download = await fetch(`${base}/${artifactId}/download`);
      expect(download.headers.get("content-disposition")).toContain('filename="shot.png"');
      expect((await fetch(`${base}/${artifactId}/original`, { headers: { "sec-fetch-site": "cross-site" } })).status).toBe(403);

      // A small image is its own thumbnail.
      expect((await fetch(`${base}/${artifactId}/thumb`)).status).toBe(200);
      for (const path of [`${artifactId}/playable`, `${artifactId}/source`, "art-unknown/original"]) {
        expect((await fetch(`${base}/${path}`)).status, path).toBe(404);
      }
      for (const path of ["..%2F..%2Fevents.jsonl/original", `${artifactId}%2F..%2F..%2Fevents.jsonl/original`, `${artifactId}/..%2F..%2Fevents.jsonl`]) {
        const response = await fetch(`${base}/${path}`);
        expect(await response.text(), path).not.toContain("run_started");
      }
      expect((await fetch(`${base}/${artifactId}/original`, { method: "POST" })).status).not.toBe(200);
      expect(events()).toHaveLength(1);
    } finally {
      await server.close();
    }
  });
});

describe("attach_artifact tool", () => {
  let service: CoordinationService | undefined;
  afterEach(async () => {
    await service?.close();
    service = undefined;
  });

  it("is listed when artifacts are on and reports invalid paths as tool errors", async () => {
    const dir = tempDir("artifact-mcp-");
    service = await startCoordinationService({ log: new EventLog(join(dir, "events.jsonl")), isTask: () => false, credentialDir: join(dir, "credentials") });
    const calls: unknown[] = [];
    service.artifacts = {
      attach: async (callerId, request) => {
        calls.push({ callerId, ...request });
        if (request.path === "bad.png") throw new ArtifactError("bad.png does not exist");
        return { artifactId: "art-1", kind: "image" };
      },
    };
    const launch = service.registerAgent("agent-a");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { authorization: `Bearer ${launch.token}` } } }));
    try {
      const tools = (await client.listTools()).tools.map((tool) => tool.name);
      expect(tools).toContain("attach_artifact");
      const ok = (await client.callTool({ name: "attach_artifact", arguments: { path: "captures/a.png", caption: "Title" } })) as CallToolResult;
      expect(ok.isError).toBeFalsy();
      expect(JSON.parse((ok.content[0] as { text: string }).text)).toEqual({ artifactId: "art-1", kind: "image" });
      const bad = (await client.callTool({ name: "attach_artifact", arguments: { path: "bad.png" } })) as CallToolResult;
      expect(bad.isError).toBe(true);
      expect((bad.content[0] as { text: string }).text).toContain("does not exist");
      expect(calls[0]).toEqual({ callerId: "agent-a", path: "captures/a.png", caption: "Title" });
    } finally {
      await client.close();
    }
  });
});
