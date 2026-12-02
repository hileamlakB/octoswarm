import type { HumanPostRequest } from "../human/messages.js";

export interface HumanPostResult {
  messageId: string;
  /** The same message from this agent was posted before; nothing new was recorded. */
  duplicate?: true;
}

/** What the coordination endpoint needs to serve `message_human`. The run context implements it. */
export interface HumanApi {
  /** Records the caller's message to the human. Throws `HumanMessageError` with a message for the agent. */
  post(callerId: string, request: HumanPostRequest): HumanPostResult;
}
