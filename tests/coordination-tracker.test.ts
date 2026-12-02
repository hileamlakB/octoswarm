import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { applyEvent, createRunState, foldEvents, type RunState } from "../src/state/run-state.js";
import { buildFlowEdges, buildMessageEdges } from "../ui/src/lib/flows.js";
import { coordinationOf, locksView, messageLinks, ttlRemainingMs } from "../ui/src/lib/coordination.js";
import { buildMessageFeed, conversationsOf, type MessageFeed } from "../ui/src/lib/messages.js";
import { at, coordinationFixtureEvents, coordinationFixtureJsonl } from "./fixtures/coordination/events.js";

const events = coordinationFixtureEvents();
const all = foldEvents(events);
const ids = (state: RunState): string[] => state.agentOrder;

/** State as the replay scrubber sees it: events before the first one at or after `seconds`. */
function scrubTo(seconds: number): RunState {
  const cutoff = Date.parse(at(seconds));
  return foldEvents(events.filter((event) => Date.parse(event.ts) <= cutoff));
}

/** The feed's coordination messages, without references into the state. */
const mail = (feed: MessageFeed) => feed.items.filter((item) => item.ref.type === "coordination").map((item) => ({ id: item.id, kind: item.kind, from: item.from, to: item.to, status: item.status, conversation: item.conversation }));

/** The replay clock used by useRun when not live: the time of the last folded event. */
const replayNow = (state: RunState): number => Date.parse(state.lastTs ?? "");

describe("coordination tracker", () => {
  it("keeps the browser fixture in sync with the event builder", () => {
    expect(readFileSync(new URL("./fixtures/coordination/run/events.jsonl", import.meta.url), "utf8")).toBe(coordinationFixtureJsonl());
  });

  it("draws one directed edge per sender and recipient, with broadcasts fanned out to recorded recipients", () => {
    const edges = buildMessageEdges(all, ids(all));
    const pairs = edges.map((edge) => `${edge.source}->${edge.target}`).sort();
    expect(pairs).toEqual(["orchestrator->w-ui", "w-api->orchestrator", "w-api->w-ui", "w-ui->orchestrator", "w-ui->w-api"]);
    expect(edges.every((edge) => edge.data.kind === "message")).toBe(true);

    const apiToUi = edges.find((edge) => edge.id === "message:w-api->w-ui");
    expect(apiToUi?.data.info).toBe("2 messages, 2 unread: Schema frozen");
    expect(edges.find((edge) => edge.id === "message:w-ui->w-api")?.data.info).toBe("1 message: API types");

    // Messages to an ancestor leave from the result side; others go out like spawns.
    const up = edges.find((edge) => edge.id === "message:w-ui->orchestrator");
    expect([up?.sourceHandle, up?.targetHandle]).toEqual(["return-out", "return-in"]);
    const down = edges.find((edge) => edge.id === "message:orchestrator->w-ui");
    expect([down?.sourceHandle, down?.targetHandle]).toEqual(["spawn-out", "spawn-in"]);
  });

  it("leaves existing flows intact and ignores transcript message events", () => {
    const edges = buildFlowEdges(all, ids(all), { dependencies: false, memory: false });
    expect(edges.filter((edge) => edge.data.kind === "spawn").map((edge) => edge.id).sort()).toEqual(["spawn:w-api", "spawn:w-api.1", "spawn:w-ui"]);
    expect(edges.filter((edge) => edge.data.kind === "message")).toHaveLength(5);
    expect(buildFlowEdges(all, ids(all), { dependencies: false, memory: false, messages: false }).some((edge) => edge.data.kind === "message")).toBe(false);

    // Only the transcript message has happened at 4s: no coordination edges yet.
    expect(buildMessageEdges(scrubTo(4), ids(scrubTo(4)))).toEqual([]);
    // Edges whose ends are hidden (e.g. collapsed) are skipped.
    expect(buildMessageEdges(all, ["orchestrator", "w-api"]).map((edge) => edge.id).sort()).toEqual(["message:w-api->orchestrator"]);
  });

  it("groups messages into conversations per pair of agents, with per-recipient read state", () => {
    const feed = buildMessageFeed(all);
    const byId = new Map(mail(feed).map((item) => [item.id, item]));
    expect(byId.get("m1")?.conversation).toBe(byId.get("m2")?.conversation);
    expect(byId.get("m1")?.conversation).toBe("w-api|w-ui");
    expect(feed.byId.get("m1")?.status.text).toMatch(/^Read after|^Replied$/);

    const broadcast = mail(feed).find((item) => item.kind === "broadcast");
    expect(broadcast?.from).toBe("w-api");
    expect(broadcast?.to.slice().sort()).toEqual(["orchestrator", "w-ui"]);
    expect(broadcast?.status.text).toBe("Read by 1 of 2");
    expect(broadcast?.conversation).toBe("broadcast|w-api");

    const scope = mail(feed).filter((item) => item.conversation === "orchestrator|w-ui");
    expect(scope.map((item) => [item.from, item.to[0]])).toEqual([["w-ui", "orchestrator"], ["orchestrator", "w-ui"]]);
    expect(conversationsOf(feed.items).find((item) => item.key === "w-api|w-ui")?.participants).toEqual(["w-api", "w-ui"]);
  });

  it("never marks messages read by viewing them", () => {
    const coord = coordinationOf(all);
    const before = JSON.stringify(coord);
    buildMessageFeed(all);
    messageLinks(coord);
    buildFlowEdges(all, ids(all), { dependencies: true, memory: true });
    expect(JSON.stringify(coord)).toBe(before);
    expect(coord.unread["w-ui"]).toEqual(["m2", "m3", "m5"]);
  });

  it("computes nonnegative TTL remaining from the replay clock across claim, renewal, expiry and release", () => {
    const afterClaim = scrubTo(14);
    const view = locksView(coordinationOf(afterClaim), replayNow(afterClaim));
    expect(view.active.map((row) => [row.lease.id, row.remainingMs])).toEqual([["L1", 116_000], ["L2", 58_000]]);
    expect(view.denials[0]).toMatchObject({ agentId: "w-ui", target: "src/api/types.ts", conflicts: [{ leaseId: "L1" }] });

    const beforeRenewal = scrubTo(40);
    const l1 = coordinationOf(beforeRenewal).leases.L1;
    expect(l1 && ttlRemainingMs(l1, replayNow(beforeRenewal))).toBe(90_000);
    // Past expiry but before lease_expired was logged: clamp to zero and flag it.
    const overdue = locksView(coordinationOf(beforeRenewal), Date.parse(at(500)));
    expect(overdue.active.every((row) => row.remainingMs === 0 && row.overdue)).toBe(true);

    const renewed = scrubTo(70);
    expect(locksView(coordinationOf(renewed), replayNow(renewed)).active.find((row) => row.lease.id === "L1")?.remainingMs).toBe(120_000);

    const expired = scrubTo(72);
    const expiredView = locksView(coordinationOf(expired), replayNow(expired));
    expect(expiredView.active.map((row) => row.lease.id)).toEqual(["L1", "L3"]);
    expect(expiredView.ended.map((lease) => [lease.id, lease.status])).toEqual([["L2", "expired"]]);

    const end = locksView(coordinationOf(all), replayNow(all));
    expect(end.active.map((row) => [row.lease.id, row.remainingMs, row.lease.exclusive])).toEqual([["L3", 245_000, false]]);
    expect(end.ended.map((lease) => [lease.id, lease.status, lease.releaseReason])).toEqual([["L1", "released", "released"], ["L2", "expired", undefined]]);
    expect(end.ended[0]?.renewals).toHaveLength(1);
    expect(end.denials).toHaveLength(1);
    expect(end.commitRejections[0]?.conflicts[0]).toMatchObject({ path: "src/api/types.ts", agentId: "w-api" });
    expect(ttlRemainingMs(end.ended[0]!, 0)).toBe(0);
  });

  it("agrees between the live fold and scrubbed replay at every cursor", () => {
    const live = createRunState();
    events.forEach((event, index) => {
      applyEvent(live, event);
      const scrubbed = foldEvents(events.slice(0, index + 1));
      const now = replayNow(scrubbed);
      expect(locksView(coordinationOf(live), now)).toEqual(locksView(coordinationOf(scrubbed), now));
      expect(mail(buildMessageFeed(live))).toEqual(mail(buildMessageFeed(scrubbed)));
      expect(buildMessageEdges(live, ids(live)).map((edge) => edge.id)).toEqual(buildMessageEdges(scrubbed, ids(scrubbed)).map((edge) => edge.id));
    });
  });

  it("gives legacy runs empty views without errors", () => {
    const legacy: RunEvent[] = events.filter((event) => !["message_sent", "message_read", "lease_claimed", "lease_renewed", "lease_released", "lease_expired", "lease_denied", "commit_rejected"].includes(event.type));
    const state = foldEvents(legacy);
    expect(mail(buildMessageFeed(state))).toEqual([]);
    expect(locksView(coordinationOf(state), Date.now())).toEqual({ active: [], ended: [], denials: [], commitRejections: [] });
    const missing = { ...state, coordination: undefined } as unknown as RunState;
    expect(buildMessageEdges(missing, ids(missing))).toEqual([]);
    expect(buildFlowEdges(missing, ids(missing), { dependencies: true, memory: true }).length).toBeGreaterThan(0);
  });
});
