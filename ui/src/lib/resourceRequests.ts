import { describeCheck, openRequests, type ResourceRequest, type ResourceRequestStatus, type ResourceRequestType } from "../../../src/requests/requests.js";

/** What the Requests view shows, without React or the server. */
export type RequestFilter = "open" | "all";

export const TYPE_LABELS: Record<ResourceRequestType, string> = {
  credential: "Credential",
  dataset_access: "Dataset access",
  compute: "Compute",
  budget: "Budget",
  tool_install: "Tool install",
  api_quota: "API quota",
  human_action: "Action",
  other: "Other",
};

export const STATUS_LABELS: Record<ResourceRequestStatus, string> = { open: "Open", satisfied: "Satisfied", fulfilled: "Fulfilled", declined: "Declined", withdrawn: "Withdrawn" };

/** Open requests first (blocking, then high, then oldest), then settled ones newest first. */
export function requestList(requests: readonly ResourceRequest[], filter: RequestFilter): ResourceRequest[] {
  const rank = { blocking: 0, high: 1, normal: 2, low: 3 } as const;
  const open = openRequests(requests).sort((a, b) => rank[a.urgency] - rank[b.urgency] || a.seq - b.seq);
  if (filter === "open") return open;
  return [...open, ...requests.filter((request) => request.status !== "open").reverse()];
}

/** Open requests with no fulfil or decline waiting to be recorded. */
export function openCount(requests: readonly ResourceRequest[], pending: ReadonlyMap<string, string> = new Map()): number {
  return openRequests(requests).filter((request) => !pending.has(request.id)).length;
}

export { describeCheck };
