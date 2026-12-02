import { describe, expect, it } from "vitest";
import type { ResourceRequest } from "../src/requests/requests.js";
import { KIND_LABELS, kindCounts } from "../ui/src/lib/humanMessages.js";
import { openCount, requestList } from "../ui/src/lib/resourceRequests.js";

const request = (id: string, extra: Partial<ResourceRequest> = {}): ResourceRequest => ({
  id,
  seq: Number(id.slice(1)),
  ts: `2026-11-01T10:0${id.slice(1)}:00Z`,
  updatedAt: `2026-11-01T10:0${id.slice(1)}:00Z`,
  agentId: "hcp-a1",
  filers: ["hcp-a1"],
  key: id,
  type: "credential",
  title: `Need ${id}`,
  why: "w",
  provide: "p",
  workaround: "w",
  urgency: "normal",
  unblocks: [],
  satisfiedWhen: [],
  commands: [],
  refiles: 0,
  status: "open",
  ...extra,
});

describe("Requests view helpers", () => {
  const requests = [request("r1"), request("r2", { urgency: "blocking" }), request("r3", { status: "declined" }), request("r4", { status: "satisfied" }), request("r5", { urgency: "high" })];

  it("lists open requests by urgency then age, then settled ones newest first", () => {
    expect(requestList(requests, "open").map((item) => item.id)).toEqual(["r2", "r5", "r1"]);
    expect(requestList(requests, "all").map((item) => item.id)).toEqual(["r2", "r5", "r1", "r4", "r3"]);
  });

  it("counts open requests without a fulfil or decline waiting", () => {
    expect(openCount(requests)).toBe(3);
    expect(openCount(requests, new Map([["r2", "fulfill"]]))).toBe(2);
  });

  it("labels request notices in the Inbox", () => {
    expect(KIND_LABELS.request).toEqual({ one: "Request", many: "Requests" });
    expect(kindCounts([{ id: "h1", seq: 1, ts: "t", agentId: "a", kind: "request", title: "t", body: "b", importance: "high", links: [], requestId: "r1" }])).toEqual([{ kind: "request", count: 1 }]);
  });
});
