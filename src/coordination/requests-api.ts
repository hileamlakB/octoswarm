import type { RequestInput } from "../requests/requests.js";

export interface RequestResult {
  requestId?: string;
  /** `filed`: new; `updated`: an open request already asked for this; `declined`: the human said no; `already_satisfied`: a check passes now. */
  status: "filed" | "updated" | "declined" | "already_satisfied" | "withdrawn";
  /** What the human runs to fulfill it. */
  commands?: string[];
  /** What to do now. */
  message: string;
}

/** What the coordination endpoint needs to serve `request_resource` and `withdraw_request`. The run's request service implements it. */
export interface RequestsApi {
  /** Files (or refiles) the caller's request. Throws `RequestError` with a message for the agent. */
  file(callerId: string, request: RequestInput): RequestResult;
  /** Withdraws an open request the caller filed (or any, for the planner). */
  withdraw(callerId: string, requestId: string, reason: string): RequestResult;
}
