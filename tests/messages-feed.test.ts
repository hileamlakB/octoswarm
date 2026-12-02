import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { foldEvents } from "../src/state/run-state.js";
import { buildMessageEdges } from "../ui/src/lib/flows.js";
import { buildMessageFeed, conversationKey, conversationsOf, filterFeed, FAMILIES, messageSentence, messageSteps, messagesBetween, type MessageItem } from "../ui/src/lib/messages.js";
import { messagingFixtureEvents, scaledMessagingEvents } from "./fixtures/messaging/events.js";

const events = messagingFixtureEvents();
const state = foldEvents(events);
const feed = buildMessageFeed(state);
const item = (id: string): MessageItem => {
  const found = feed.byId.get(id);
  if (!found) throw new Error(`no message ${id}`);
  return found;
};
const steps = (id: string): string[] => messageSteps(state, item(id)).map((step) => step.text);
const allFamilies = new Set(FAMILIES.map((family) => family.id));

describe("message fold", () => {
  it("records refused sends, who read later attempts' mail, and which planner pass read the orchestrator's mail", () => {
    expect(state.coordination?.rejected).toEqual([expect.objectContaining({ from: "ui-a1", to: "api", subject: "GET /items response shape?" })]);
    const byId = new Map(state.coordination?.messages.map((message) => [message.id, message]));
    expect(byId.get("m3")?.handled).toEqual({ revision: 2, agentId: "planner-2" });
    expect(byId.get("m4")?.handled).toEqual({ revision: 2, agentId: "planner-2" });
    expect(byId.get("m1")?.handled).toBeUndefined();
    expect(state.plans[1]?.mail).toEqual(["m3", "m4"]);
    expect(state.continuations).toEqual([expect.objectContaining({ agentId: "ui-a1", reason: "unfinished" })]);
  });

  it("attributes orchestrator reads to the latest plan revision in logs that predate `mail`", () => {
    const old = events.map((event) => {
      if (event.type !== "plan_revised") return event;
      const { mail: _mail, ...rest } = event;
      return rest as RunEvent;
    });
    const replayed = foldEvents(old);
    expect(replayed.coordination?.messages.find((message) => message.id === "m4")?.handled).toEqual({ revision: 2, agentId: "planner-2" });
    expect(replayed.plans[1]?.mail).toBeUndefined();
  });

  it("keeps the reader of a later attempt", () => {
    const withReader = foldEvents([
      ...events.slice(0, 10),
      { seq: 9001, ts: events[9]!.ts, type: "message_sent", messageId: "z1", from: "ui-a1", to: "api-a1", delivery: "direct", recipients: ["api-a1"], subject: "s", body: "b", threadKey: "k" },
      { seq: 9002, ts: events[9]!.ts, type: "message_read", messageId: "z1", agentId: "api-a1", reader: "api-a2", from: "ui-a1", threadKey: "k" },
    ] as RunEvent[]);
    expect(withReader.coordination?.messages.find((message) => message.id === "z1")?.readBy["api-a1"]).toMatchObject({ reader: "api-a2" });
  });
});

describe("message feed", () => {
  it("gives every message a kind, a sender and recipients, and a plain status", () => {
    const summary = (id: string): string => {
      const found = item(id);
      return `${found.kind} ${found.from}>${found.to.join(",")} [${found.status.text}]`;
    };
    expect(summary("m1")).toBe("direct ui-a1>api-a1 [Replied]");
    expect(summary("m2")).toBe("reply api-a1>ui-a1 [Replied]");
    expect(summary("m3")).toBe("broadcast api-a1>ui-a1,docs-a1,orchestrator [Read by 2 of 3]");
    expect(summary("m4")).toBe("report api-a1>orchestrator [Planner read it after 1m 00s]");
    expect(summary("m5")).toBe("system orchestrator>fix-fixture-a1 [Read after 2s]");
    expect(summary("m6")).toBe("reply ui-a1>api-a1 [Never read]");
    expect(summary("s1")).toBe("steer user>ui-a1 [Acknowledged]");
    expect(summary("s2")).toBe("feedback user>planner [Forwarded to 1 agent]");
    expect(summary("s3")).toBe("steer user>docs-a1 [Not delivered]");
    expect(summary("s4")).toBe("steer user>api-a1 [Delivered]");
    expect(summary("s5")).toBe("request user>planner [Added as a task]");
    expect(summary("f1")).toBe("forward planner-2>api-a1 [Acknowledged]");
    expect(summary("rejected:13")).toBe("direct ui-a1>api [Not sent]");
    expect(item("brief:api-a1")).toMatchObject({ kind: "brief", from: "orchestrator", to: ["api-a1"], family: "work" });
    expect(item("handoff:docs-a1")).toMatchObject({ kind: "handoff", from: "docs-a1", to: ["orchestrator"] });
    expect(item("plan:2")).toMatchObject({ kind: "plan", status: { text: "1 task added" } });
    expect(feed.items.find((entry) => entry.kind === "system" && entry.subject === "Session resumed")?.to).toEqual(["ui-a1"]);
    expect(feed.items.find((entry) => entry.kind === "decision")).toMatchObject({ from: "api-a1", family: "memory", body: "Use cursor pagination for every list endpoint." });
    expect(feed.items.map((entry) => entry.seq)).toEqual([...feed.items.map((entry) => entry.seq)].sort((a, b) => a - b));
  });

  it("says who sent what to whom in a sentence", () => {
    expect(messageSentence(state, item("m4"))).toBe("Build the items API wrote to the orchestrator");
    expect(messageSentence(state, item("f1"))).toBe("Plan revision 2 forwarded your feedback to Build the items API");
    expect(messageSentence(state, item("m3"))).toBe("Build the items API broadcast to everyone (3)");
    expect(messageSentence(state, item("rejected:13"))).toBe("Build the web UI tried to message api");
    expect(messageSentence(state, item("s2"))).toBe("You sent feedback to the planner");
  });

  it("explains what happened after a message was sent", () => {
    expect(steps("m3")).toEqual([
      "Sent",
      "Build the web UI read it after 5s",
      "Write the docs never read it; it finished first",
      "Read by Plan revision 2 after 1m 20s",
      "Plan revision 2: added 1 task, messaged 1 agent",
    ]);
    expect(steps("m2")).toEqual(["In reply to \u201cGET /items response shape?\u201d", "Sent", "Build the web UI read it after 5s", "Build the web UI replied: \u201cCan you add ?limit=\u201d"]);
    expect(steps("s2")).toEqual(["Sent", "Read by Plan revision 2", "Forwarded to Build the items API"]);
    expect(steps("f1")).toEqual(["In reply to your feedback: \u201cDrop the CSV export; users want JSON only.\u201d", "Sent", "Delivered after its next tool call", "Build the items API responded"]);
    expect(steps("s4")).toEqual(["Sent", "Delivered by interrupting its turn"]);
    expect(steps("s5")).toEqual(["Sent", "Read by Plan revision 3", "Task created: Add JSON export tests"]);
    expect(steps("rejected:13")).toEqual(['Not sent: unknown recipient "api" (use an agent id, "orchestrator" or "all")']);
    const reply = messageSteps(state, item("m1")).find((step) => step.messageId);
    expect(reply?.messageId).toBe("m2");
  });

  it("finds refused sends in transcripts of logs without message_rejected, even with cut-off input", () => {
    const old = events.filter((event) => event.type !== "message_rejected");
    const cut = old.map((event) => (event.type === "tool_call" && event.callId === "c1" ? { ...event, input: `${event.input.slice(0, 50)}...` } : event));
    const replayed = foldEvents(cut);
    const rejected = buildMessageFeed(replayed).items.filter((entry) => entry.status.state === "failed");
    expect(rejected).toEqual([expect.objectContaining({ from: "ui-a1", to: ["api"], subject: "GET /items response shape?" })]);
  });

  it("groups messages into conversations, counting every planner pass as the planner", () => {
    expect(item("s2").conversation).toBe("planner|user");
    expect(item("f1").conversation).toBe(conversationKey(state, "planner-3", "api-a1"));
    expect(item("m1").conversation).toBe(item("m2").conversation);
    expect(item("m3").conversation).toBe("broadcast|api-a1");
    const conversations = conversationsOf(feed.items);
    expect(conversations[0]?.lastSeq).toBe(Math.max(...feed.items.map((entry) => entry.seq)));
    const pair = conversations.find((entry) => entry.key === item("m1").conversation);
    expect(pair).toMatchObject({ participants: ["api-a1", "ui-a1"], count: 3, broadcast: false });
  });

  it("filters by family, agent, conversation and text", () => {
    const youOnly = filterFeed(state, feed, { families: new Set(["you"]) });
    expect(new Set(youOnly.map((entry) => entry.kind))).toEqual(new Set(["steer", "feedback", "request"]));
    const docs = filterFeed(state, feed, { families: allFamilies, agentId: "docs-a1" }).map((entry) => entry.id);
    expect(docs).toEqual(["brief:docs-a1", "m3", "handoff:docs-a1", "s3"]);
    expect(filterFeed(state, feed, { families: allFamilies, text: "cursor pagination" }).map((entry) => entry.kind).sort()).toEqual(["decision", "handoff"]);
    expect(filterFeed(state, feed, { families: allFamilies, conversation: "planner|user" }).map((entry) => entry.id)).toEqual(["s2", "s5"]);
  });

  it("lists the messages behind a graph edge, either way and including broadcasts", () => {
    expect(messagesBetween(state, feed, "ui-a1", "api-a1").map((entry) => entry.id)).toEqual(["m1", "m2", "m3", "m6"]);
    expect(messagesBetween(state, feed, "planner-2", "api-a1").map((entry) => entry.id)).toEqual(["f1"]);
  });

  it("colours graph message edges by who sent them and counts their messages", () => {
    const edges = buildMessageEdges(state, state.agentOrder);
    expect(edges.find((edge) => edge.id === "message:ui-a1->api-a1")?.data).toMatchObject({ family: "agents", count: 2 });
    expect(edges.find((edge) => edge.id === "message:orchestrator->fix-fixture-a1")?.data).toMatchObject({ family: "system", count: 1 });
    expect(edges.find((edge) => edge.id === "forward:planner-2->api-a1")?.data).toMatchObject({ family: "planner", count: 1 });
  });

  it("builds the feed for hundreds of agents and thousands of messages", () => {
    const big = foldEvents(scaledMessagingEvents(300, 3000));
    const large = buildMessageFeed(big);
    expect(large.items.filter((entry) => entry.id.startsWith("x"))).toHaveLength(3000);
    expect(large.byAgent.get("lane-0-a1")?.length).toBeGreaterThan(0);
    const unread = large.items.filter((entry) => entry.id.startsWith("x") && entry.status.state === "missed");
    expect(unread.length).toBeGreaterThan(0);
  });
});
