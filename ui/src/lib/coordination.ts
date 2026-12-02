import {
  createCoordinationState,
  type CommitRejection,
  type CoordinationMessage,
  type CoordinationState,
  type LeaseDenial,
  type LeaseRecord,
  type RunState,
} from "../../../src/state/run-state.js";

/**
 * Read-only view models over `state.coordination`. Nothing here talks to the coordinator, so
 * opening a view never consumes inbox messages; read state comes only from message_read events.
 */

const EMPTY = createCoordinationState();

/** The run's coordination state; runs recorded before coordination existed get an empty one. */
export function coordinationOf(state: RunState): CoordinationState {
  return state.coordination ?? EMPTY;
}

/** Identities a message was delivered to: the recorded recipient snapshot, else the direct address. */
export function recipientsOf(message: CoordinationMessage): string[] {
  if (message.recipients.length > 0) return message.recipients;
  return message.to === "all" || message.to === message.from ? [] : [message.to];
}

/** All messages sent from one identity to another, broadcasts expanded to their recorded recipients. */
export interface MessageLink {
  source: string;
  target: string;
  messages: CoordinationMessage[];
  /** Messages on this link the target has not read yet. */
  unread: number;
  lastSeq: number;
}

export function messageLinks(coord: CoordinationState): MessageLink[] {
  const links = new Map<string, MessageLink>();
  for (const message of coord.messages) {
    for (const target of recipientsOf(message)) {
      if (target === message.from) continue;
      const key = `${message.from}->${target}`;
      let link = links.get(key);
      if (!link) {
        link = { source: message.from, target, messages: [], unread: 0, lastSeq: message.seq };
        links.set(key, link);
      }
      link.messages.push(message);
      link.lastSeq = Math.max(link.lastSeq, message.seq);
      if (!message.readBy[target]) link.unread++;
    }
  }
  return [...links.values()];
}

export function messageLinkInfo(link: MessageLink): string {
  const latest = link.messages.at(-1);
  const count = link.messages.length === 1 ? "1 message" : `${link.messages.length} messages`;
  const unread = link.unread > 0 ? `, ${link.unread} unread` : "";
  return `${count}${unread}${latest ? `: ${latest.subject}` : ""}`;
}

/** Time left on a lease at `nowMs` (the live clock or the replay cursor's time); never negative. */
export function ttlRemainingMs(lease: LeaseRecord, nowMs: number): number {
  if (lease.status !== "active") return 0;
  const left = Date.parse(lease.expiresAt) - nowMs;
  return Number.isFinite(left) ? Math.max(0, left) : 0;
}

export interface ActiveLeaseRow {
  lease: LeaseRecord;
  remainingMs: number;
  /** Past its expiry at `nowMs` but the coordinator has not logged lease_expired yet. */
  overdue: boolean;
}

export interface LocksView {
  active: ActiveLeaseRow[];
  /** Released and expired leases, most recently ended first. */
  ended: LeaseRecord[];
  denials: LeaseDenial[];
  commitRejections: CommitRejection[];
}

export function locksView(coord: CoordinationState, nowMs: number): LocksView {
  const leases = coord.leaseOrder.map((id) => coord.leases[id]).filter((lease): lease is LeaseRecord => lease !== undefined);
  return {
    active: leases
      .filter((lease) => lease.status === "active")
      .map((lease) => {
        const remainingMs = ttlRemainingMs(lease, nowMs);
        return { lease, remainingMs, overdue: remainingMs === 0 };
      }),
    ended: leases.filter((lease) => lease.status !== "active").sort((a, b) => (b.endedSeq ?? 0) - (a.endedSeq ?? 0)),
    denials: [...coord.denials].reverse(),
    commitRejections: [...coord.commitRejections].reverse(),
  };
}

export function leaseEndLabel(lease: LeaseRecord): string {
  if (lease.status === "expired") return "expired";
  switch (lease.releaseReason) {
    case "agent_exited":
      return "released: agent exited";
    case "session_interrupted":
      return "released: session interrupted";
    case "service_closed":
      return "released: run closed";
    case "handed_over":
      return "handed to next attempt";
    default:
      return "released";
  }
}
