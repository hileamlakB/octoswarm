import { describe, expect, it } from "vitest";
import type { HumanMessage } from "../src/human/messages.js";
import { freshUnread, inboxList, kindCounts, messageAuthor, notificationText } from "../ui/src/lib/humanMessages.js";

const message = (id: string, extra: Partial<HumanMessage> = {}): HumanMessage => ({
  id,
  seq: Number(id.slice(1)),
  ts: `2026-11-01T10:0${id.slice(1)}:00Z`,
  agentId: "lit-a1",
  taskId: "lit",
  kind: "finding",
  title: `Claim ${id}`,
  body: "**Strong** evidence: 3 RCTs.",
  importance: "normal",
  links: [],
  ...extra,
});

const messages = [message("h1", { readAt: "2026-11-01T11:00:00Z", readVia: "ui" }), message("h2", { kind: "handoff", importance: "urgent" }), message("h3", { kind: "alert" })];

describe("inbox list", () => {
  it("shows newest first, by kind, and only unread ones on request", () => {
    expect(inboxList(messages, { filter: "all", unreadOnly: false, pending: new Set() }).map((item) => item.id)).toEqual(["h3", "h2", "h1"]);
    expect(inboxList(messages, { filter: "handoff", unreadOnly: false, pending: new Set() }).map((item) => item.id)).toEqual(["h2"]);
    expect(inboxList(messages, { filter: "all", unreadOnly: true, pending: new Set(["h3"]) }).map((item) => item.id)).toEqual(["h2"]);
    expect(kindCounts(messages)).toEqual([
      { kind: "finding", count: 1 },
      { kind: "handoff", count: 1 },
      { kind: "alert", count: 1 },
    ]);
  });
});

describe("replaced messages and authors", () => {
  it("leaves replaced versions out of the list and the counts", () => {
    const list = [message("h1", { supersededBy: "h3" }), message("h2", { kind: "alert" }), message("h3", { supersedes: ["h1"] })];
    expect(inboxList(list, { filter: "all", unreadOnly: false, pending: new Set() }).map((item) => item.id)).toEqual(["h3", "h2"]);
    expect(inboxList(list, { filter: "all", unreadOnly: true, pending: new Set() }).map((item) => item.id)).toEqual(["h3", "h2"]);
    expect(kindCounts(list)).toEqual([
      { kind: "finding", count: 1 },
      { kind: "alert", count: 1 },
    ]);
    expect(freshUnread(list, new Set(), new Set()).map((item) => item.id)).toEqual(["h2", "h3"]);
  });

  it("names a worker's task once, with its attempt, and keeps other agents as they are", () => {
    expect(messageAuthor({ agentId: "plan-review--safety-a1", taskId: "plan-review--safety" })).toEqual({ agentId: "plan-review--safety-a1", taskId: "plan-review--safety", attempt: "a1" });
    expect(messageAuthor({ agentId: "planner-4" })).toEqual({ agentId: "planner-4" });
    expect(messageAuthor({ agentId: "helper-3", taskId: "lit" })).toEqual({ agentId: "helper-3", taskId: "lit" });
  });
});

describe("desktop notifications", () => {
  it("notifies once per new unread message, never for read or already-acked ones", () => {
    const seen = new Set(["h1"]);
    expect(freshUnread(messages, seen, new Set(["h3"])).map((item) => item.id)).toEqual(["h2"]);
    expect(freshUnread(messages, seen, new Set()).map((item) => item.id)).toEqual([]);
  });

  it("names the kind and importance for one message and counts several", () => {
    expect(notificationText([messages[1]!], "brain run")).toMatchObject({ title: "Handoff (urgent): Claim h2", tag: "h2" });
    expect(notificationText(messages.slice(1), "brain run").title).toBe("2 new messages from agents");
  });
});
