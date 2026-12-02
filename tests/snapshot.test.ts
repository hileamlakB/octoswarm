import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { request as httpRequest } from "node:http";
import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { TrackerServer } from "../src/server/server.js";
import { applyEvent, foldEvents, type AgentNode } from "../src/state/run-state.js";
import { RunFold, RunFolds } from "../src/state/run-fold.js";
import { CLIP_MARK, SNAPSHOT_BRIEF_CHARS, SNAPSHOT_TEXT_CHARS, SNAPSHOT_TRANSCRIPT_ITEMS, clipText, restoreSnapshot, slimEvent, snapshotOf, trimState, type RunSnapshot } from "../src/state/snapshot.js";
import { withDetail } from "../ui/src/lib/withDetail.js";
import { tempDir } from "./helpers.js";

const DEMO = join(import.meta.dirname, "..", "examples", "demo", "events.jsonl");
const demoEvents = (): RunEvent[] => readFileSync(DEMO, "utf8").trim().split("\n").map((line) => JSON.parse(line) as RunEvent);

/** The demo run with each tool call, result and message repeated `times` with long text, and long briefs: enough events for checkpoints, and fields to clip. */
function bigEvents(times: number): RunEvent[] {
  const out: RunEvent[] = [];
  const pad = (text: string, n: number): string => `${text} ${"lorem ipsum dolor sit amet ".repeat(n)}`;
  for (const event of demoEvents()) {
    if (event.type === "agent_spawned" && "brief" in event && typeof event.brief === "string") out.push({ ...event, brief: pad(event.brief, 200) });
    else out.push(event);
    if (event.type === "tool_call" || event.type === "tool_result" || event.type === "message") {
      for (let copy = 1; copy <= times; copy++) {
        const extra = { ...event } as Record<string, unknown>;
        if ("callId" in event) extra.callId = `${String(event.callId)}-${copy}`;
        if (event.type === "tool_call") extra.input = pad(String(event.input), 40);
        if (event.type === "tool_result") extra.output = pad(String(event.output ?? ""), 60);
        if (event.type === "message") extra.text = pad(event.text, 50);
        out.push(extra as unknown as RunEvent);
      }
    }
  }
  return out.map((event, index) => ({ ...event, seq: index + 1 }));
}

const canon = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(canon) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canon((value as Record<string, unknown>)[key])])) : value;
const normal = (json: string): string => JSON.stringify(canon(JSON.parse(json)));

/** What the server sends for the first `n` events: the full fold, trimmed. */
function expectedAt(events: RunEvent[], n: number): string {
  return normal(JSON.stringify(snapshotOf(foldEvents(events.slice(0, n)), { events: n, firstTs: events[0]?.ts })));
}

function writeLog(events: RunEvent[]): string {
  const file = join(tempDir("octo-snapshot-"), "events.jsonl");
  writeFileSync(file, events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  return file;
}

describe("run snapshots", () => {
  it("snapshot then the remaining events equals the full fold, at every split", () => {
    for (const events of [demoEvents(), bigEvents(2)]) {
      const step = Math.max(1, Math.floor(events.length / 40));
      for (let split = 0; split <= events.length; split += step) {
        const restored = restoreSnapshot(JSON.parse(JSON.stringify(snapshotOf(foldEvents(events.slice(0, split)), { events: split, firstTs: events[0]?.ts }))) as RunSnapshot);
        for (const event of events.slice(split)) applyEvent(restored, event);
        expect(normal(JSON.stringify(snapshotOf(restored, { events: events.length, firstTs: events[0]?.ts }))), `split at ${split}`).toBe(expectedAt(events, events.length));
      }
    }
  });

  it("folding slimmed events gives the same snapshot as folding the originals", () => {
    const events = bigEvents(3);
    for (const n of [50, Math.floor(events.length / 2), events.length]) {
      const slim = foldEvents(events.slice(0, n).map(slimEvent));
      expect(normal(JSON.stringify(snapshotOf(slim, { events: n, firstTs: events[0]?.ts })))).toBe(expectedAt(events, n));
    }
  });

  it("trims transcripts, text and briefs, and clipping is idempotent", () => {
    const state = foldEvents(bigEvents(4));
    const snapshot = snapshotOf(state, { events: 1 });
    const agents = Object.values(snapshot.state.agents);
    expect(agents.some((agent) => agent.transcript.length === SNAPSHOT_TRANSCRIPT_ITEMS)).toBe(true);
    for (const agent of agents) {
      expect(agent.transcript.length).toBeLessThanOrEqual(SNAPSHOT_TRANSCRIPT_ITEMS);
      expect((agent.brief ?? "").length).toBeLessThanOrEqual(SNAPSHOT_BRIEF_CHARS);
      for (const item of agent.transcript) {
        if (item.kind === "message") expect(item.text.length).toBeLessThanOrEqual(SNAPSHOT_TEXT_CHARS);
        if (item.kind === "tool") expect((item.output ?? "").length).toBeLessThanOrEqual(SNAPSHOT_TEXT_CHARS);
      }
    }
    expect(Object.values(state.agents).some((agent) => agent.transcript.length > SNAPSHOT_TRANSCRIPT_ITEMS)).toBe(true);
    const long = "x".repeat(5000);
    const once = clipText(long, 100);
    expect(once).toHaveLength(100);
    expect(once.endsWith(CLIP_MARK)).toBe(true);
    expect(clipText(once, 100)).toBe(once);
    expect(clipText("short", 100)).toBe("short");
    const again = foldEvents(bigEvents(4));
    trimState(again);
    const before = JSON.stringify(again);
    trimState(again);
    expect(JSON.stringify(again)).toBe(before);
  });

  it("re-links memory entries agents added to the run's memory", () => {
    const state = foldEvents(demoEvents());
    const writer = Object.values(state.agents).find((agent) => agent.memoryAdded.length > 0);
    expect(writer).toBeDefined();
    const restored = restoreSnapshot(JSON.parse(JSON.stringify(snapshotOf(state, { events: 1 }))) as RunSnapshot);
    const added = restored.agents[writer!.id]!.memoryAdded;
    expect(added).toHaveLength(writer!.memoryAdded.length);
    for (const entry of added) expect(restored.memory).toContain(entry);
  });
});

describe("RunFold", () => {
  it("seeks to any position, forwards and back, through checkpoints", async () => {
    const events = bigEvents(24);
    expect(events.length).toBeGreaterThan(5000);
    const fold = new RunFold(writeLog(events));
    fold.refresh();
    expect(fold.count).toBe(events.length);
    expect(normal(fold.snapshot())).toBe(expectedAt(events, events.length));
    const positions = [events.length - 1, 0, 1, 2000, 2001, 4321, 3999, Math.floor(events.length / 2), events.length, 17, events.length - 2];
    for (const at of positions) expect(normal(await fold.snapshotAt(at)), `seek to ${at}`).toBe(expectedAt(events, at));
    expect(fold.checkpointEvents().length).toBeGreaterThan(0);
    const concurrent = await Promise.all([fold.snapshotAt(3000), fold.snapshotAt(1200), fold.snapshotAt(5000)]);
    expect(concurrent.map(normal)).toEqual([expectedAt(events, 3000), expectedAt(events, 1200), expectedAt(events, 5000)]);
  });

  it("folds appended events, ignores a partial last line, and starts over when the log is cut", () => {
    const events = demoEvents();
    const file = writeLog(events.slice(0, 200));
    const fold = new RunFold(file);
    fold.refresh();
    expect(fold.count).toBe(200);
    const line = JSON.stringify(events[200]);
    appendFileSync(file, line.slice(0, 20));
    fold.refresh();
    expect(fold.count).toBe(200);
    appendFileSync(file, `${line.slice(20)}\n${events.slice(201).map((event) => JSON.stringify(event)).join("\n")}\n`);
    fold.refresh();
    expect(fold.count).toBe(events.length);
    expect(normal(fold.snapshot())).toBe(expectedAt(events, events.length));
    writeFileSync(file, events.slice(0, 50).map((event) => JSON.stringify(event)).join("\n") + "\n");
    fold.refresh();
    expect(fold.count).toBe(50);
    expect(normal(fold.snapshot())).toBe(expectedAt(events, 50));
  });

  it("finds events by seq and reads ranges back", () => {
    const events = demoEvents();
    const fold = new RunFold(writeLog(events));
    fold.refresh();
    expect(fold.indexAfterSeq(0)).toBe(0);
    expect(fold.indexAfterSeq(events[99]!.seq)).toBe(100);
    expect(fold.indexAfterSeq(Number.MAX_SAFE_INTEGER)).toBe(events.length);
    expect(fold.events(100, 140)).toEqual(events.slice(100, 140));
    expect(fold.events(events.length - 3, events.length + 10)).toEqual(events.slice(-3));
  });

  it("shares folds by file and drops idle ones", () => {
    const file = writeLog(demoEvents());
    const folds = new RunFolds(1000);
    const fold = folds.get(file, 0);
    expect(folds.get(file, 10)).toBe(fold);
    expect(folds.read(file, false).count).toBe(fold.count);
    folds.sweep(Date.now() + 5000);
    expect(folds.size).toBe(0);
    expect(folds.read(writeLog(demoEvents()), false).count).toBe(demoEvents().length);
    expect(folds.size).toBe(0);
  });
});

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

/** SSE `data:` payloads until the server has sent `count` events or the history is done. */
function sse(url: string, count: number): Promise<{ events: RunEvent[]; ids: string[] }> {
  return new Promise((resolve, reject) => {
    const events: RunEvent[] = [];
    const ids: string[] = [];
    const req = httpRequest(url, (res) => {
      let buffer = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          let name = "message";
          for (const line of block.split("\n")) {
            if (line.startsWith("event: ")) name = line.slice(7);
            if (line.startsWith("id: ")) ids.push(line.slice(4));
            if (line.startsWith("data: ") && (name === "message" || name === "history")) {
              const data = JSON.parse(line.slice(6)) as RunEvent | RunEvent[];
              events.push(...(Array.isArray(data) ? data : [data]));
            }
          }
          if (name === "ready" || events.length >= count) {
            req.destroy();
            resolve({ events, ids });
            return;
          }
        }
      });
      res.on("end", () => resolve({ events, ids }));
    });
    req.on("error", (error) => (events.length > 0 ? resolve({ events, ids }) : reject(error)));
    req.end();
  });
}

describe("tracker run endpoints", () => {
  it("serves the folded state, seeks, ranges, agent detail and event streams", async () => {
    const events = demoEvents();
    const runId = (events[0] as { runId: string }).runId;
    const runDir = join(tempDir("octo-endpoints-"), ".octoswarm", "runs", runId);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(join(runDir, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [runDir], mode: "replay" });
    const url = await server.listen();
    const base = `${url}/api/runs/${runId}`;
    try {
      const latest = await get(`${base}/state`, { "accept-encoding": "gzip" });
      expect(latest.status).toBe(200);
      expect(latest.headers["content-encoding"]).toBe("gzip");
      const snapshot = JSON.parse(gunzipSync(latest.body).toString("utf8")) as RunSnapshot;
      expect(snapshot.events).toBe(events.length);
      expect(snapshot.seq).toBe(events.at(-1)!.seq);
      expect(normal(JSON.stringify(snapshot))).toBe(expectedAt(events, events.length));

      const at = JSON.parse((await get(`${base}/state?at=120`)).body.toString("utf8")) as RunSnapshot;
      expect(normal(JSON.stringify(at))).toBe(expectedAt(events, 120));
      const bySeq = JSON.parse((await get(`${base}/state?seq=${events[59]!.seq}`)).body.toString("utf8")) as RunSnapshot;
      expect(bySeq.events).toBe(60);

      const range = JSON.parse((await get(`${base}/range?from=10&to=30`)).body.toString("utf8")) as { from: number; total: number; events: RunEvent[] };
      expect(range).toMatchObject({ from: 10, total: events.length });
      expect(range.events).toEqual(events.slice(10, 30).map(slimEvent));

      const agentId = Object.keys(snapshot.state.agents).find((id) => id !== "orchestrator")!;
      const agent = JSON.parse((await get(`${base}/agents/${agentId}`)).body.toString("utf8")) as AgentNode;
      expect(agent.id).toBe(agentId);
      expect(agent.transcript.length).toBeGreaterThanOrEqual(snapshot.state.agents[agentId]!.transcript.length);
      expect((await get(`${base}/agents/nobody`)).status).toBe(404);

      const after = events[399]!.seq;
      const tail = await sse(`${base}/events?after=${after}`, events.length);
      expect(tail.events.map((event) => event.seq)).toEqual(events.slice(400).map((event) => event.seq));
      const last = await sse(`${base}/events?tail=25`, events.length);
      expect(last.events.map((event) => event.seq)).toEqual(events.slice(-25).map((event) => event.seq));
      const own = await sse(`${base}/events?agent=${agentId}`, events.length);
      expect(own.events.length).toBeGreaterThan(0);
      expect(own.events.every((event) => JSON.stringify(event).includes(`"${agentId}"`))).toBe(true);
    } finally {
      await server.close();
    }
  });
});

describe("agent detail", () => {
  it("keeps the fetched steps, adds newer ones and fills in later results", () => {
    const events = bigEvents(1);
    const full = foldEvents(events);
    const agent = Object.values(full.agents).filter((item) => item.role !== "orchestrator").sort((a, b) => b.transcript.length - a.transcript.length)[0]!;
    const cut = agent.transcript.at(-SNAPSHOT_TRANSCRIPT_ITEMS + 2)!.seq;
    const detail = foldEvents(events.filter((event) => event.seq <= cut)).agents[agent.id]!;
    const trimmed = snapshotOf(full, { events: events.length }).state.agents[agent.id]!;
    const merged = withDetail(trimmed, detail);
    expect(merged.transcript.map((item) => item.seq)).toEqual(agent.transcript.map((item) => item.seq));
    const pending = detail.transcript.find((item) => item.kind === "tool" && item.output === undefined);
    if (pending) expect(merged.transcript.find((item) => item.seq === pending.seq)).toMatchObject({ output: expect.any(String) });
    expect(merged.brief).toBe(detail.brief);
    expect(withDetail(trimmed, undefined)).toBe(trimmed);
  });
});
