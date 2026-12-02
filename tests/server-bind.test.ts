import { mkdirSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TrackerServer, displayUrl, isLoopbackBind } from "../src/server/server.js";
import { tempDir } from "./helpers.js";

function runDir(): { dir: string; runId: string } {
  const runId = "20261018-100000-bind";
  const dir = join(tempDir("octo-bind-"), runId);
  mkdirSync(dir, { recursive: true });
  const events = [
    { seq: 1, ts: "2026-10-18T10:00:00.000Z", type: "run_started", runId, goal: "Bind test", repo: "/tmp/repo", baseSha: "abc", integrationBranch: `octoswarm/${runId}/integration`, concurrency: 1, budget: {} },
  ];
  writeFileSync(join(dir, "events.jsonl"), `${events.map((event) => JSON.stringify(event)).join("\n")}\n`);
  return { dir, runId };
}

function post(port: number, path: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolvePost, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
      res.resume();
      res.on("end", () => resolvePost(res.statusCode ?? 0));
    });
    req.on("error", reject);
    req.end(JSON.stringify({ target: "x", text: "y", action: "note" }));
  });
}

describe("tracker bind address", () => {
  it("prints a reachable URL for loopback, wildcard and IPv6 binds", () => {
    expect(displayUrl("127.0.0.1", 4317)).toBe("http://127.0.0.1:4317");
    expect(displayUrl("0.0.0.0", 4317)).toBe("http://localhost:4317");
    expect(displayUrl("::", 4317)).toBe("http://localhost:4317");
    expect(displayUrl("::1", 4317)).toBe("http://[::1]:4317");
    expect(isLoopbackBind("127.0.0.1")).toBe(true);
    expect(isLoopbackBind("localhost")).toBe(true);
    expect(isLoopbackBind("0.0.0.0")).toBe(false);
    expect(isLoopbackBind("10.0.0.5")).toBe(false);
  });

  it("binds a wildcard host and keeps the loopback answer checks", async () => {
    const { dir, runId } = runDir();
    const server = new TrackerServer({ port: 0, host: "0.0.0.0", uiDir: tmpdir(), runDirs: [dir], mode: "live" });
    const url = await server.listen();
    const port = Number(new URL(url).port);
    try {
      expect(url).toBe(`http://localhost:${port}`);
      const info = (await (await fetch(`http://127.0.0.1:${port}/api/info`)).json()) as { token?: string; readOnly: boolean };
      expect(info).toMatchObject({ token: server.token, readOnly: false });
      const path = `/api/runs/${runId}/answers`;
      expect(await post(port, path, { origin: "http://example.com", "x-octoswarm-token": server.token })).toBe(403);
      expect(await post(port, path, { origin: `http://127.0.0.1:${port}`, "x-octoswarm-token": server.token })).toBe(400);
    } finally {
      await server.close();
    }
  });

  it("read-only mode hands out no token and refuses answers", async () => {
    const { dir, runId } = runDir();
    const server = new TrackerServer({ port: 0, uiDir: tmpdir(), runDirs: [dir], mode: "live", readOnly: true });
    const url = await server.listen();
    const port = Number(new URL(url).port);
    try {
      const info = (await (await fetch(`${url}/api/info`)).json()) as { token?: string; readOnly: boolean };
      expect(info.token).toBeUndefined();
      expect(info.readOnly).toBe(true);
      const status = await post(port, `/api/runs/${runId}/answers`, { origin: `http://127.0.0.1:${port}`, "x-octoswarm-token": server.token });
      expect(status).toBe(403);
      const runs = (await (await fetch(`${url}/api/runs`)).json()) as Array<{ runId: string }>;
      expect(runs.map((run) => run.runId)).toEqual([runId]);
    } finally {
      await server.close();
    }
  });
});
