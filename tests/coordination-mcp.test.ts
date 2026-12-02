import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { MESSAGING_TOOLS, CoordinationService, startCoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { tempDir } from "./helpers.js";

let service: CoordinationService | undefined;
const clients: Client[] = [];

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => {});
  await service?.close();
  service = undefined;
});

async function start() {
  const dir = tempDir("coord-mcp-");
  const path = join(dir, "events.jsonl");
  service = await startCoordinationService({ log: new EventLog(path), isTask: (id) => id === "task-a", credentialDir: join(dir, "credentials") });
  return { service, path };
}

async function httpClient(url: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  clients.push(client);
  return client;
}

async function bridgeClient(launch: { stdio?: { command: string; args: string[]; env: Record<string, string> } }): Promise<Client> {
  const stdio = launch.stdio!;
  const client = new Client({ name: "test-bridge", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: stdio.command, args: stdio.args, env: { ...(process.env as Record<string, string>), ...stdio.env }, stderr: "pipe" }),
  );
  clients.push(client);
  return client;
}

function text(result: unknown): string {
  const content = (result as CallToolResult).content[0];
  return content?.type === "text" ? content.text : "";
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  return { isError: result.isError === true, text: text(result), json: () => JSON.parse(text(result)) as Record<string, any> };
}

describe("coordination MCP", () => {
  it("round-trips all six tools through the stdio bridge", async () => {
    const { service, path } = await start();
    const a = service.registerAgent("agent-a");
    const b = service.registerAgent("agent-b");
    expect(statSync(a.tokenFile!).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(a.stdio)).not.toContain(a.token);

    const bridge = await bridgeClient(a);
    expect(bridge.getServerVersion()?.name).toBe("octoswarm-coordination");
    const tools = await bridge.listTools();
    expect(tools.tools.map((tool) => tool.name).sort()).toEqual([...MESSAGING_TOOLS].sort());
    const claimTool = tools.tools.find((tool) => tool.name === "claim")!;
    expect(claimTool.inputSchema.required?.sort()).toEqual(["exclusive", "target", "ttlSeconds"]);

    const sent = await call(bridge, "send", { to: "agent-b", subject: "hello", body: "world" });
    expect(sent.isError).toBe(false);
    expect(sent.json().recipients).toEqual(["agent-b"]);

    const claimed = await call(bridge, "claim", { target: "src/coordination/**", ttlSeconds: 60, exclusive: true });
    const leaseId = claimed.json().leaseId as string;
    expect(claimed.json()).toMatchObject({ agentId: "agent-a", kind: "path", exclusive: true, ttlSeconds: 60 });

    const who = await call(bridge, "who_has", { pathOrTask: "src/coordination/new-file.ts" });
    expect(who.json().claims.map((c: { leaseId: string }) => c.leaseId)).toEqual([leaseId]);
    expect((await call(bridge, "renew", { claimId: leaseId })).json().leaseId).toBe(leaseId);
    expect((await call(bridge, "inbox")).json().messages).toEqual([]);

    const other = await httpClient(b.url, b.token);
    const inbox = (await call(other, "inbox")).json().messages;
    expect(inbox).toMatchObject([{ from: "agent-a", subject: "hello", body: "world", delivery: "direct" }]);
    expect((await call(other, "inbox")).json().messages).toEqual([]);

    // Cross-owner mutation fails clearly.
    const stolen = await call(other, "release", { claimId: leaseId });
    expect(stolen.isError).toBe(true);
    expect(stolen.text).toMatch(/denied: release denied: claim .* is owned by agent-a/);

    expect((await call(bridge, "release", { claimId: leaseId })).json()).toEqual({ leaseId, released: true });
    expect((await call(bridge, "renew", { claimId: leaseId })).isError).toBe(true);

    const types = readEvents(path).map((event) => event.type);
    expect(types).toEqual(["message_sent", "lease_claimed", "lease_renewed", "message_read", "lease_denied", "lease_released", "lease_denied"]);
    expect(readFileSync(path, "utf8")).not.toContain(a.token);
  });

  it("fails malformed calls and unauthenticated requests clearly", async () => {
    const { service } = await start();
    const a = service.registerAgent("agent-a");
    const client = await httpClient(a.url, a.token);
    const badTtl = await call(client, "claim", { target: "src", ttlSeconds: "soon", exclusive: true });
    expect(badTtl.isError).toBe(true);
    expect(badTtl.text).toMatch(/ttlSeconds/);
    const missing = await call(client, "send", { to: "agent-a" });
    expect(missing.isError).toBe(true);
    const traversal = await call(client, "claim", { target: "../outside", ttlSeconds: 10, exclusive: true });
    expect(traversal.text).toMatch(/invalid target/);
    await expect(client.callTool({ name: "delete_everything", arguments: {} })).resolves.toMatchObject({ isError: true });

    await expect(httpClient(a.url, "wrong-token")).rejects.toThrow();
    const response = await fetch(a.url, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(response.status).toBe(401);

    service.unregisterAgent("agent-a");
    await expect(httpClient(a.url, a.token)).rejects.toThrow();
  });

  it("concurrent independent clients get at most one exclusive winner per resource", async () => {
    const { service, path } = await start();
    const launches = Array.from({ length: 6 }, (_, i) => service.registerAgent(`agent-${i}`));
    const agents = await Promise.all(launches.map((launch) => httpClient(launch.url, launch.token)));
    const taskResults = await Promise.all(agents.map((client) => call(client, "claim", { target: "task-a", ttlSeconds: 60, exclusive: true })));
    expect(taskResults.filter((r) => !r.isError)).toHaveLength(1);
    const targets = ["lib/**", "lib/a.ts", "lib/*.ts", "lib", "**/a.ts", "lib/?.ts"];
    const pathResults = await Promise.all(agents.map((client, i) => call(client, "claim", { target: targets[i], ttlSeconds: 60, exclusive: true })));
    expect(pathResults.filter((r) => !r.isError)).toHaveLength(1);
    const sharedResults = await Promise.all(agents.map((client) => call(client, "claim", { target: "shared/**", ttlSeconds: 60, exclusive: false })));
    expect(sharedResults.every((r) => !r.isError)).toBe(true);
    const claimed = readEvents(path).filter((e) => e.type === "lease_claimed");
    expect(claimed).toHaveLength(8);
  });
});
