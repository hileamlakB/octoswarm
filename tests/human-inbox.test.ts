import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { inboxDir, readInbox } from "../src/answers/inbox.js";
import { DEFAULT_CONFIG, ConfigError, loadConfig } from "../src/config/config.js";
import { startCoordinationService, type CoordinationService } from "../src/coordination/index.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEventInput } from "../src/events/types.js";
import { createHumanApi, pendingHumanAcks, readHumanAcks, recordHumanAcks, submitHumanAck } from "../src/human/inbox.js";
import { HumanMessageError, currentHumanMessages, formatHumanInbox, unreadHumanMessages, validateHumanPost } from "../src/human/messages.js";
import { applyEvent, createRunState, foldEvents } from "../src/state/run-state.js";
import { liteSnapshotOf, snapshotOf } from "../src/state/snapshot.js";
import { tempDir } from "./helpers.js";

const post = (messageId: string, extra: Partial<Extract<RunEventInput, { type: "human_message_posted" }>> = {}): RunEventInput => ({
  type: "human_message_posted",
  messageId,
  agentId: "research-a1",
  taskId: "research",
  kind: "finding",
  title: `Claim ${messageId}`,
  body: "Why it matters.",
  importance: "normal",
  links: ["book/src/03-results.md"],
  ...extra,
});

/** A run directory whose log holds `inputs`, with the run state folded live as the orchestrator does. */
function run(inputs: RunEventInput[] = []) {
  const dir = tempDir("human-inbox-");
  const log = new EventLog(join(dir, "events.jsonl"));
  const state = createRunState();
  log.subscribe((event) => applyEvent(state, event));
  log.append({ type: "run_started", runId: "r1", goal: "Find things", repo: dir, integrationBranch: "octoswarm/r1/integration", baseSha: "abc", budget: {} });
  for (const input of inputs) log.append(input);
  return { dir, log, state };
}

describe("human messages: fold", () => {
  it("folds posts and acks, ignores repeats and unknown ids, and replays to the same state", () => {
    const { dir, log, state } = run([post("h1"), post("h2", { kind: "handoff", importance: "urgent" }), post("h1")]);
    log.append({ type: "human_message_acked", ackId: "a1", messageIds: ["h1", "h9"], source: "cli" });
    expect(state.humanMessages.map((message) => [message.id, message.kind, message.importance, Boolean(message.readAt)])).toEqual([
      ["h1", "finding", "normal", true],
      ["h2", "handoff", "urgent", false],
    ]);
    expect(state.humanMessages[0]).toMatchObject({ agentId: "research-a1", taskId: "research", readVia: "cli", links: ["book/src/03-results.md"] });
    expect(foldEvents(readEvents(join(dir, "events.jsonl"))).humanMessages).toEqual(state.humanMessages);
    expect(unreadHumanMessages(state.humanMessages).map((message) => message.id)).toEqual(["h2"]);
    expect(unreadHumanMessages(state.humanMessages, new Set(["h2"]))).toEqual([]);
  });

  it("keeps messages whole in the dashboard's first-screen snapshot", () => {
    const { state } = run([post("h1")]);
    const lite = liteSnapshotOf(snapshotOf(state, { events: 2 }));
    expect(lite.state.humanMessages).toEqual(state.humanMessages);
  });
});

describe("human messages: updates replace earlier versions", () => {
  it("a later message with the same kind and title replaces the earlier one, from any agent; history stays in the log", () => {
    const { log, state } = run([
      post("h1", { agentId: "planner-1", taskId: undefined, kind: "direction", title: "Run started: plan and first sweeps", body: "v1" }),
      post("h2", { title: "A finding" }),
      post("h3", { agentId: "planner-2", taskId: undefined, kind: "direction", title: "Run started:  plan and first sweeps!", body: "v2" }),
      post("h4", { kind: "alert", title: "A finding" }),
    ]);
    expect(state.humanMessages.map((message) => [message.id, message.supersededBy, message.supersedes])).toEqual([
      ["h1", "h3", undefined],
      ["h2", undefined, undefined],
      ["h3", undefined, ["h1"]],
      ["h4", undefined, undefined],
    ]);
    expect(currentHumanMessages(state.humanMessages).map((message) => message.id)).toEqual(["h2", "h3", "h4"]);
    expect(unreadHumanMessages(state.humanMessages).map((message) => message.id)).toEqual(["h2", "h3", "h4"]);
    expect(foldEvents(readEvents(log.path)).humanMessages).toEqual(state.humanMessages);
  });

  it("replaces a message named in supersedes, whatever its title, and refuses an unknown id", () => {
    const { log, state } = run([post("h1", { title: "Preliminary: effect size 0.4" })]);
    const api = createHumanApi({ state, log, config: { maxPerHour: 0 } });
    expect(api.post("research-a1", { kind: "finding", title: "Verified: effect size 0.31", body: "After the re-extraction.", supersedes: "h1" })).toEqual({ messageId: "h2" });
    expect(state.humanMessages.find((message) => message.id === "h1")?.supersededBy).toBe("h2");
    expect(readEvents(log.path).find((event) => event.type === "human_message_posted" && event.messageId === "h2")).toMatchObject({ supersedes: "h1" });
    expect(() => api.post("research-a1", { kind: "finding", title: "T", body: "B", supersedes: "h9" })).toThrow(/No message h9/);
    expect(() => validateHumanPost({ kind: "finding", title: "T", body: "B", supersedes: "first" })).toThrow(HumanMessageError);
  });

  it("lists only current versions in the CLI unless --history", () => {
    const { state } = run([post("h1", { title: "Same" }), post("h2", { title: "Same", body: "Newer body." })]);
    const text = formatHumanInbox(state.humanMessages, { runId: "r1" });
    expect(text).toContain("1 message from agents in run r1, 1 unread (1 replaced by later versions; --history shows them)");
    expect(text).toContain("(replaces h1)");
    expect(text).not.toMatch(/ h1  finding/);
    const history = formatHumanInbox(state.humanMessages, { runId: "r1", history: true });
    expect(history).toMatch(/  old h1  finding  Same/);
    expect(history).toContain("replaced by h2");
  });
});

describe("human messages: posting", () => {
  it("validates kind, importance, title, body and links", () => {
    expect(validateHumanPost({ kind: "finding", title: "  A \n claim ", body: " body ", links: ["a", "a", " "] })).toEqual({ kind: "finding", title: "A claim", body: "body", importance: "normal", links: ["a"] });
    expect(() => validateHumanPost({ kind: "news", title: "t", body: "b" })).toThrow(HumanMessageError);
    expect(() => validateHumanPost({ kind: "alert", title: "t", body: "b", importance: "critical" })).toThrow(/importance/);
    expect(() => validateHumanPost({ kind: "alert", title: " ", body: "b" })).toThrow(/title/);
    expect(() => validateHumanPost({ kind: "alert", title: "t", body: "x".repeat(4_001) })).toThrow(/body/);
  });

  it("records a message with the caller's task, numbers them, and does not record a repeat", () => {
    const { log, state } = run();
    log.append({ type: "agent_spawned", agentId: "lit-a1", role: "worker", parentId: "orchestrator", taskId: "lit", title: "Literature", backend: "claude-code", model: "m" });
    const api = createHumanApi({ state, log, config: { maxPerHour: 0 } });
    expect(api.post("lit-a1", { kind: "finding", title: "X improves Y", body: "Meta-analysis, n=12 trials.", links: ["https://doi.org/10.1/x"] })).toEqual({ messageId: "h1" });
    expect(api.post("planner-2", { kind: "direction", title: "Try Z", body: "Because." })).toEqual({ messageId: "h2" });
    expect(api.post("lit-a1", { kind: "finding", title: "X improves Y", body: "Meta-analysis, n=12 trials." })).toEqual({ messageId: "h1", duplicate: true });
    expect(state.humanMessages.map((message) => [message.id, message.agentId, message.taskId])).toEqual([
      ["h1", "lit-a1", "lit"],
      ["h2", "planner-2", undefined],
    ]);
  });

  it("caps the run's messages per hour when maxPerHour is set", () => {
    const { log, state } = run();
    let now = Date.parse("2026-11-01T10:00:00Z");
    const api = createHumanApi({ state, log, config: { maxPerHour: 2 }, now: () => now });
    const send = (title: string) => api.post("a1", { kind: "finding", title, body: "b" });
    // Event timestamps come from the log's clock; place them inside the window being checked.
    now = Date.now();
    send("one");
    send("two");
    expect(() => send("three")).toThrow(/maxPerHour/);
    now += 3_601_000;
    expect(send("three").messageId).toBe("h3");
  });

  it("runs the notify command with the message on stdin and in OCTOSWARM_MESSAGE_* variables", async () => {
    const { dir, log, state } = run();
    const out = join(dir, "notified.json");
    const api = createHumanApi({ state, log, config: { maxPerHour: 0, command: `cat > ${JSON.stringify(out)}; printf '%s' "$OCTOSWARM_MESSAGE_ID $OCTOSWARM_MESSAGE_KIND" > ${JSON.stringify(`${out}.env`)}` } });
    api.post("a1", { kind: "alert", title: "Disk filling", body: "90% used", importance: "high" });
    for (let i = 0; i < 50 && !(existsSync(out) && existsSync(`${out}.env`)); i++) await new Promise((resolve) => setTimeout(resolve, 50));
    expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ runId: "r1", messageId: "h1", kind: "alert", title: "Disk filling", importance: "high", agentId: "a1" });
    expect(readFileSync(`${out}.env`, "utf8")).toBe("h1 alert");
  });
});

describe("human messages: acks through the run's inbox", () => {
  it("drops an ack file that readers count as read, records it once and removes it", () => {
    const { dir, log, state } = run([post("h1"), post("h2"), post("h3")]);
    expect(() => submitHumanAck(dir, ["h7"], "cli")).toThrow(/No message h7/);
    const first = submitHumanAck(dir, ["h1"], "ui");
    expect(first.request?.messageIds).toEqual(["h1"]);
    expect([...pendingHumanAcks(dir)]).toEqual(["h1"]);
    expect(submitHumanAck(dir, ["h1"], "cli").request).toBeUndefined();
    expect(submitHumanAck(dir, "all", "cli").request?.messageIds).toEqual(["h2", "h3"]);
    // Answers share the inbox directory but never read acks.
    expect(readInbox(dir)).toEqual([]);

    expect(recordHumanAcks(dir, state, log)).toBe(2);
    expect(readdirSync(inboxDir(dir))).toEqual([]);
    expect(state.humanMessages.map((message) => message.readVia)).toEqual(["ui", "cli", "cli"]);
    expect(readEvents(join(dir, "events.jsonl")).filter((event) => event.type === "human_message_acked")).toHaveLength(2);
  });

  it("removes an ack whose messages were already recorded read without appending again", () => {
    const { dir, log, state } = run([post("h1")]);
    submitHumanAck(dir, ["h1"], "cli");
    const [request] = readHumanAcks(dir);
    writeFileSync(join(inboxDir(dir), "human-ack-copy.json"), JSON.stringify({ ...request, ackId: "copy" }));
    expect(recordHumanAcks(dir, state, log)).toBe(1);
    expect(readdirSync(inboxDir(dir))).toEqual([]);
  });

  it("formats the inbox newest first, marking unread and pending acks", () => {
    const { dir, state } = run([post("h1"), post("h2", { kind: "question", importance: "urgent", title: "Need data access?", links: [] })]);
    submitHumanAck(dir, ["h1"], "cli");
    const text = formatHumanInbox(state.humanMessages, { pendingAcks: pendingHumanAcks(dir), runId: "r1" });
    expect(text).toContain("2 messages from agents in run r1, 1 unread");
    expect(text.indexOf("h2")).toBeLessThan(text.indexOf("h1  finding"));
    expect(text).toContain("* new h2  question [URGENT]  Need data access?");
    expect(text).toContain("      h1  finding  Claim h1");
    expect(text).toContain("-> book/src/03-results.md");
    expect(formatHumanInbox(state.humanMessages, { pendingAcks: pendingHumanAcks(dir), runId: "r1", unreadOnly: true })).not.toContain("Claim h1");
  });
});

describe("message_human over MCP", () => {
  let service: CoordinationService | undefined;
  afterEach(async () => {
    await service?.close();
    service = undefined;
  });

  it("is listed once the run serves it, and records the caller's message", async () => {
    const { dir, log, state } = run();
    service = await startCoordinationService({ log, credentialDir: join(dir, "credentials") });
    service.human = createHumanApi({ state, log, config: { maxPerHour: 1 } });
    const launch = service.registerAgent("worker-a1");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(launch.url), { requestInit: { headers: { authorization: `Bearer ${launch.token}` } } }));
    try {
      const tools = await client.listTools();
      const tool = tools.tools.find((item) => item.name === "message_human");
      expect(tool?.inputSchema.required?.sort()).toEqual(["body", "kind", "title"]);
      const call = async (args: Record<string, unknown>) => (await client.callTool({ name: "message_human", arguments: args })) as CallToolResult;
      const ok = await call({ kind: "handoff", title: "Needs a lab", body: "Only a wet lab can test this.", links: ["book/src/06.md"] });
      expect(ok.isError).toBeFalsy();
      expect(JSON.parse((ok.content[0] as { text: string }).text)).toEqual({ messageId: "h1" });
      const limited = await call({ kind: "finding", title: "Another", body: "b" });
      expect(limited.isError).toBe(true);
      expect((limited.content[0] as { text: string }).text).toMatch(/^denied: .*maxPerHour/);
      expect(readEvents(join(dir, "events.jsonl")).find((event) => event.type === "human_message_posted")).toMatchObject({ agentId: "worker-a1", kind: "handoff", links: ["book/src/06.md"] });
    } finally {
      await client.close();
    }
  });
});

describe("notify.human config", () => {
  const load = (raw: unknown) => {
    const dir = tempDir("human-config-");
    writeFileSync(join(dir, "config.json"), JSON.stringify(raw));
    return loadConfig(dir, join(dir, "config.json")).config;
  };

  it("defaults to a generous cap with no hook, and takes 0 for no cap", () => {
    expect(DEFAULT_CONFIG.notify.human).toEqual({ maxPerHour: 30 });
    expect(load({ notify: { human: { maxPerHour: 0, webhook: "https://hooks.example/x" } } }).notify.human).toEqual({ maxPerHour: 0, webhook: "https://hooks.example/x" });
  });

  it("rejects unknown settings and non-http webhooks", () => {
    expect(() => load({ notify: { human: { webhook: "file:///etc/passwd" } } })).toThrow(ConfigError);
    expect(() => load({ notify: { email: {} } })).toThrow(/notify.email is not a setting/);
    expect(() => load({ notify: { human: { maxPerHour: 1.5 } } })).toThrow(/whole number/);
  });
});
