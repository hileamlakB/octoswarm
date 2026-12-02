/**
 * The link between a running agent and the orchestrator's steering service, so neither module
 * depends on the other.
 */
import type { SteerMailbox, SteerMail } from "./mailbox.js";

/** What the steering service needs from a running worker or managed agent. */
export interface LiveSteerTarget {
  agentId: string;
  /** Stops the agent's current turn; its runner resumes the session with the pending messages. */
  interrupt(): void;
  /** The harness's id for a running subagent, when the stream reported it. */
  subagentNativeId(childId: string): string | undefined;
  /** Still running inside the agent's process. */
  subagentRunning(childId: string): boolean;
}

/** Given to the runner of one worker or managed agent. */
export interface SteerChannel {
  readonly token: string;
  readonly mailbox: SteerMailbox;
  /** Messages reach the model mid-turn through the CLI's hooks; otherwise only by resuming its session. */
  readonly hooks: boolean;
  /**
   * The backend can continue the session, so an interrupted turn picks up where it stopped.
   * Otherwise messages wait for the turn to end and start a new session with the brief.
   */
  readonly resumes: boolean;
  attach(target: LiveSteerTarget): () => void;
  /** The runner took these messages to resume the session with them. */
  claimed(mails: SteerMail[], method: "resume" | "interrupt", agentId: string): void;
  subagentFinished(childId: string): void;
}

/** Managed agents an agent spawned: it may not finish while any is open. */
export interface ManagedChildren {
  /** Ids of the agent's managed children that have not settled. */
  open(): string[];
  /** Waits until every open child settled (or the signal fires) and describes how each ended. */
  settle(signal: AbortSignal): Promise<string>;
}
