import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { brotliDecompressSync, createBrotliDecompress } from "node:zlib";
import { describe, expect, it } from "vitest";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { eventStream } from "../src/server/compression.js";
import { TrackerServer } from "../src/server/server.js";
import { agentCounts, foldEvents } from "../src/state/run-state.js";
import { liteSnapshotOf, restoreSnapshot, snapshotOf, type RunSnapshot } from "../src/state/snapshot.js";
import { GROUP_OPTIONS, groupAgents } from "../ui/src/lib/grouping.js";
import { withDetail } from "../ui/src/lib/withDetail.js";
import { queueView } from "../ui/src/lib/queue.js";
import { groupRows, sortRows, taskRows, DEFAULT_TASK_SORT } from "../ui/src/lib/tasksTable.js";
import { tempDir } from "./helpers.js";

const RUN = "20261020-000000-lite";
const T0 = Date.parse("2026-10-20T10:00:00.000Z");

/** A run with `tasks` tasks of two attempts each (the first interrupted), merges and integration checks. */
function bigRun(tasks: number): RunEvent[] {
  const events: Record<string, unknown>[] = [];
  const push = (event: Record<string, unknown>): void => void events.push(event);
  push({ type: "run_started", runId: RUN, goal: "g", repo: "/repo", baseSha: "base", integrationBranch: `octoswarm/${RUN}/integration`, budget: {} });
  push({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
  push({ type: "agent_spawned", agentId: "planner-1", parentId: "orchestrator", role: "planner", backend: "claude-code", model: "opus", title: "Planner", brief: "plan ".repeat(400) });
  const ids = Array.from({ length: tasks }, (_, n) => `${["ui", "net", "art"][n % 3]}-task-${n}`);
  const specs = ids.map((id) => ({ id, title: `Title ${id}`, objective: `objective ${"x".repeat(300)}`, ownedPaths: [`src/${id}`], dependsOn: [], definitionOfDone: ["done"], budget: {}, profile: "worker", revision: 1 }) as TaskSpec);
  push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: ids, cancelled: [], goalComplete: false, tasks: specs });
  let merged = 0;
  ids.forEach((id, n) => {
    for (const attempt of [1, 2]) {
      const agentId = `${id}-a${attempt}`;
      push({ type: "task_status", taskId: id, status: "running", agentId, attempt });
      push({ type: "agent_spawned", agentId, parentId: "orchestrator", role: "worker", backend: n % 2 ? "codex" : "claude-code", model: n % 2 ? "gpt-5" : "sonnet", title: id, taskId: id, worktree: `/wt/${id}`, branch: `b/${id}`, brief: `do ${id} `.repeat(100) });
      push({ type: "message", agentId, text: `working on ${id} `.repeat(30) });
      if (attempt === 1) push({ type: "agent_finished", agentId, status: "interrupted" });
    }
    if (n % 4 === 3) return;
    const agentId = `${id}-a2`;
    push({ type: "agent_finished", agentId, status: n % 5 === 0 ? "failed" : "done" });
    if (n % 5 === 0) return;
    push({ type: "merge_started", taskId: id, agentId, branch: `b/${id}`, branchSha: "b", baseSha: "a", files: [`src/${id}/a.ts`] });
    push({ type: "merge_succeeded", taskId: id, agentId, branch: `b/${id}`, branchSha: "b", baseSha: "a", sha: `sha${n}`, files: [`src/${id}/a.ts`], commits: 1 });
    merged++;
    if (merged % 10 === 0) {
      push({ type: "integration_gate_started", sha: `sha${n}`, merges: merged, reason: "merges", gates: ["test"] });
      push({ type: "integration_gate_result", sha: `sha${n}`, merges: merged, reason: "merges", passed: merged % 20 === 0, durationMs: 5, tree: "t", ...(merged % 20 === 0 ? {} : { gate: "test", detail: "FAIL a.test.ts" }) });
    }
  });
  return events.map((event, index) => ({ seq: index + 1, ts: new Date(T0 + index * 1000).toISOString(), ...event }) as RunEvent);
}

const canon = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(canon) : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canon((value as Record<string, unknown>)[key])])) : value;
const normal = (json: string): string => JSON.stringify(canon(JSON.parse(json)));

describe("lite snapshots", () => {
  it("group, count and total exactly like the whole snapshot, at a fraction of the size", () => {
    const events = bigRun(120);
    const state = foldEvents(events);
    const snapshot = snapshotOf(state, { events: events.length, firstTs: events[0]?.ts });
    const fullJson = JSON.stringify(snapshot);
    const liteJson = JSON.stringify(liteSnapshotOf(snapshot));
    expect(liteJson.length).toBeLessThan(fullJson.length / 2);
    const full = restoreSnapshot(JSON.parse(fullJson) as RunSnapshot);
    const lite = restoreSnapshot(JSON.parse(liteJson) as RunSnapshot);
    expect((JSON.parse(liteJson) as RunSnapshot).lite).toBe(true);
    for (const option of GROUP_OPTIONS) {
      if (option.id === "none") continue;
      expect(groupAgents(lite, option.id), option.id).toEqual(groupAgents(full, option.id));
      expect(groupAgents(lite, option.id, { runningOnly: true })).toEqual(groupAgents(full, option.id, { runningOnly: true }));
    }
    expect(agentCounts(lite)).toEqual(agentCounts(full));
    expect(lite.totals).toEqual(full.totals);
    expect(lite.integrationGates).toEqual(full.integrationGates);
    const now = T0 + events.length * 1000;
    expect(queueView(lite, now)).toEqual(queueView(full, now));
    expect(queueView(lite, now).history.some((check) => check.summary === "FAIL a.test.ts")).toBe(true);
    const tasks = (from: typeof full) => groupRows(from, sortRows(taskRows(from, now), DEFAULT_TASK_SORT, now), "landed");
    expect(tasks(lite)).toEqual(tasks(full));
    expect(lite.agentOrder).toEqual(full.agentOrder);
    expect(Object.fromEntries(Object.entries(lite.tasks).map(([id, task]) => [id, [task.status, task.spec.title, task.agentIds]]))).toEqual(
      Object.fromEntries(Object.entries(full.tasks).map(([id, task]) => [id, [task.status, task.spec.title, task.agentIds]])),
    );
    for (const id of full.agentOrder) {
      const a = full.agents[id]!;
      const b = lite.agents[id]!;
      expect([b.status, b.role, b.parentId, b.taskId, b.spawnedAt, b.finishedAt, b.costUsd, b.usage, b.children]).toEqual([a.status, a.role, a.parentId, a.taskId, a.spawnedAt, a.finishedAt, a.costUsd, a.usage, a.children]);
    }
  });

  it("gets back what it leaves out from the agent detail", () => {
    const events = bigRun(4);
    const state = foldEvents(events);
    const lite = liteSnapshotOf(snapshotOf(state, { events: events.length }));
    const agent = state.agents["ui-task-0-a2"]!;
    const merged = withDetail(lite.state.agents[agent.id]!, agent);
    for (const key of ["brief", "files", "worktree", "branch", "handoff", "diffStat", "summary", "memoryGiven"] as const) expect(merged[key], key).toEqual(agent[key]);
    expect(merged.transcript.map((item) => item.seq)).toEqual(agent.transcript.map((item) => item.seq));
  });
});

function get(url: string, headers: Record<string, string> = {}): Promise<{ status: number; headers: IncomingHttpHeaders; body: Buffer }> {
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

function runServer(events: RunEvent[], uiDir: string): TrackerServer {
  const runDir = join(tempDir("octo-lite-"), ".octoswarm", "runs", RUN);
  mkdirSync(runDir, { recursive: true });
  writeFileSync(join(runDir, "events.jsonl"), events.map((event) => JSON.stringify(event)).join("\n") + "\n");
  return new TrackerServer({ port: 0, uiDir, runDirs: [runDir], mode: "replay" });
}

describe("snapshot responses", () => {
  it("serve the first screen and the whole state in brotli, with ETags", async () => {
    const events = bigRun(120);
    const expected = snapshotOf(foldEvents(events), { events: events.length, firstTs: events[0]?.ts });
    const server = runServer(events, tempDir("octo-lite-ui-"));
    const base = `${await server.listen()}/api/runs/${RUN}/state`;
    try {
      const lite = await get(`${base}?lite=1`, { "accept-encoding": "gzip, deflate, br" });
      expect(lite.status).toBe(200);
      expect(lite.headers["content-encoding"]).toBe("br");
      expect(normal(brotliDecompressSync(lite.body).toString("utf8"))).toBe(normal(JSON.stringify(liteSnapshotOf(expected))));
      const etag = lite.headers.etag!;
      expect(etag).toMatch(/^"lite-/);
      expect((await get(`${base}?lite=1`, { "if-none-match": etag })).status).toBe(304);

      const full = await get(base, { "accept-encoding": "br" });
      expect(full.headers["content-encoding"]).toBe("br");
      expect(full.headers["cache-control"]).toBe("no-cache");
      expect(normal(brotliDecompressSync(full.body).toString("utf8"))).toBe(normal(JSON.stringify(expected)));
      expect(full.headers.etag).not.toBe(etag);
      expect((await get(base, { "if-none-match": full.headers.etag! })).status).toBe(304);

      const plain = await get(base, { "accept-encoding": "br;q=0, identity" });
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(normal(plain.body.toString("utf8"))).toBe(normal(JSON.stringify(expected)));
    } finally {
      await server.close();
    }
  });

  it("send small runs whole when asked for the first screen", async () => {
    const events = bigRun(10);
    const server = runServer(events, tempDir("octo-lite-ui-"));
    const base = `${await server.listen()}/api/runs/${RUN}/state`;
    try {
      const snapshot = JSON.parse((await get(`${base}?lite=1`)).body.toString("utf8")) as RunSnapshot;
      expect(snapshot.lite).toBeUndefined();
      expect(normal(JSON.stringify(snapshot))).toBe(normal(JSON.stringify(snapshotOf(foldEvents(events), { events: events.length, firstTs: events[0]?.ts }))));
    } finally {
      await server.close();
    }
  });

  it("compress built UI files, and let hashed assets be cached", async () => {
    const ui = tempDir("octo-lite-ui-");
    mkdirSync(join(ui, "assets"));
    writeFileSync(join(ui, "index.html"), `<!doctype html><title>t</title>${"<p>x</p>".repeat(100)}`);
    writeFileSync(join(ui, "assets", "index-abc.js"), "console.log('x');".repeat(500));
    const server = runServer(bigRun(1), ui);
    const url = await server.listen();
    try {
      const page = await get(`${url}/`, { "accept-encoding": "br" });
      expect(page.headers["content-encoding"]).toBe("br");
      expect(page.headers["cache-control"]).toBe("no-cache");
      expect(brotliDecompressSync(page.body).toString("utf8")).toBe(readFileSync(join(ui, "index.html"), "utf8"));
      const script = await get(`${url}/assets/index-abc.js`, { "accept-encoding": "gzip" });
      expect(script.headers["content-encoding"]).toBe("gzip");
      expect(script.headers["cache-control"]).toContain("immutable");
      expect((await get(`${url}/assets/index-abc.js`)).body.toString("utf8")).toBe(readFileSync(join(ui, "assets", "index-abc.js"), "utf8"));
    } finally {
      await server.close();
    }
  });
});

describe("compressed event streams", () => {
  it("deliver each message as it is written", async () => {
    let writer: ReturnType<typeof eventStream> | undefined;
    const server = createServer((req, res) => {
      writer = eventStream(req, res, { "content-type": "text/event-stream" });
      writer.write(`event: overview\ndata: ${"a".repeat(5000)}\n\n`);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    try {
      const received = await new Promise<string[]>((resolve, reject) => {
        const messages: string[] = [];
        const req = httpRequest(`http://127.0.0.1:${port}/`, { headers: { "accept-encoding": "br" } }, (res) => {
          expect(res.headers["content-encoding"]).toBe("br");
          let buffer = "";
          const body = res.pipe(createBrotliDecompress());
          body.setEncoding("utf8");
          body.on("data", (chunk: string) => {
            buffer += chunk;
            let end: number;
            while ((end = buffer.indexOf("\n\n")) >= 0) {
              messages.push(buffer.slice(0, end));
              buffer = buffer.slice(end + 2);
              if (messages.length === 1) writer?.write(`event: overview\ndata: ${"a".repeat(4999)}b\n\n`);
              if (messages.length === 2) {
                req.destroy();
                resolve(messages);
              }
            }
          });
        });
        req.on("error", reject);
        req.end();
      });
      expect(received.map((message) => message.length)).toEqual([5022, 5022]);
      expect(received[1]!.endsWith("b")).toBe(true);
    } finally {
      writer?.end();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
