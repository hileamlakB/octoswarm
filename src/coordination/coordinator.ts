/**
 * The authoritative per-run coordinator: message box, leases and commit checks.
 *
 * Every mutation is synchronous (Node runs it to completion), so concurrent MCP requests are
 * serialized and claims are atomic. State changes happen only by appending an event to the
 * run's EventLog and folding it with the same reducer RunState replay uses.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type {
  CoordinationDelivery,
  CoordinationEvent,
  CoordinationResolution,
  LeaseConflict,
  LeaseReleaseReason,
  RunEvent,
  RunEventInput,
} from "../events/types.js";
import { ORCHESTRATOR_ID } from "../events/types.js";
import {
  activeLeases,
  applyCoordinationEvent,
  createCoordinationState,
  type CoordinationMessage,
  type CoordinationState,
  type LeaseRecord,
} from "../state/run-state.js";
import { BROADCAST, RecipientError, resolveRecipient, type DirectoryEntry, type Resolved } from "./recipients.js";
import { globMatches, normalizeRepoPath, resolveTarget, targetsOverlap, TargetError, type ResolvedTarget } from "./targets.js";

export { BROADCAST };
export const MIN_TTL_SECONDS = 1;
export const MAX_TTL_SECONDS = 3600;
export const MAX_SUBJECT_CHARS = 200;
export const MAX_BODY_CHARS = 20_000;

/** The subset of EventLog the coordinator needs; pass the run's EventLog. */
export interface EventSink {
  append(input: RunEventInput): RunEvent;
}

export interface CoordinatorOptions {
  log: EventSink;
  /**
   * Events already in the log (resume). Unread mail survives. Leases from earlier sessions are
   * parked: they keep their expiry, cannot be renewed, and pass to the owner's successor.
   */
  events?: readonly RunEvent[];
  /** Earlier attempts this agent continues (oldest first); it inherits their parked leases and unread mail. */
  predecessors?: (agentId: string) => readonly string[];
  /** Known task ids; claim targets equal to one of these are task leases. */
  isTask?: (id: string) => boolean;
  /** Agents with their tasks, oldest first (`live` is filled in here); lets a send address a task or title. */
  directory?: () => readonly Omit<DirectoryEntry, "live">[];
  /** Clock in epoch ms (tests). */
  now?: () => number;
}

/** A failed tool operation; `message` is shown to the calling agent. */
export class CoordinationError extends Error {
  constructor(
    message: string,
    readonly code: "invalid" | "denied" | "not_found" | "unauthorized" | "closed",
    /** Recipients offered instead of a refused address. */
    readonly candidates: string[] = [],
  ) {
    super(message);
  }
}

export interface SendResult {
  messageId: string;
  /** The identity it went to: an agent id, "orchestrator" or "all". */
  to: string;
  recipients: string[];
  threadKey: string;
  addressedAs?: string;
  resolvedVia?: CoordinationResolution;
}

export interface AgentRegistration {
  agentId: string;
  sessionId: string;
  /** Bearer credential for the MCP endpoint/bridge. Never log it or write it to tracked files. */
  token: string;
  /** Leases taken over from earlier attempts, as `[previous lease id, new lease]`. */
  inherited: [string, LeaseView][];
}

export interface InboxMessage {
  id: string;
  from: string;
  to: string;
  delivery: CoordinationDelivery;
  subject: string;
  body: string;
  ts: string;
  threadKey: string;
}

export interface LeaseView {
  leaseId: string;
  agentId: string;
  target: string;
  kind: "task" | "path";
  exclusive: boolean;
  ttlSeconds: number;
  expiresAt: string;
  remainingSeconds: number;
}

export interface CommitCheckResult {
  ok: boolean;
  conflicts: (LeaseConflict & { path: string })[];
  /** Human-readable rejection text for the pre-commit hook; empty when ok. */
  message: string;
}

interface AgentSession {
  agentId: string;
  sessionId: string;
  token: string;
}

/** Lowercases, strips reply/forward prefixes and collapses whitespace. */
export function normalizeSubject(subject: string): string {
  let text = subject.trim().toLowerCase().replace(/\s+/g, " ");
  for (;;) {
    const stripped = text.replace(/^(re|fw|fwd)\s*:\s*/, "");
    if (stripped === text) return text;
    text = stripped;
  }
}

/** Groups reciprocal messages: `a,b|subject` for direct mail, `all,sender|subject` for broadcasts. */
export function threadKey(from: string, to: string, subject: string): string {
  return `${[from, to].sort().join(",")}|${normalizeSubject(subject)}`;
}

export class Coordinator {
  readonly state: CoordinationState = createCoordinationState();
  private readonly log: EventSink;
  private readonly isTask: (id: string) => boolean;
  private readonly now: () => number;
  private readonly predecessors: (agentId: string) => readonly string[];
  private readonly directory: () => readonly Omit<DirectoryEntry, "live">[];
  private readonly sessions = new Map<string, AgentSession>();
  private readonly tokens = new Map<string, AgentSession>();
  /** Every identity that has been registered or appears in replayed mail/leases (valid recipients). */
  private readonly knownAgents = new Set<string>([ORCHESTRATOR_ID]);
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private closed = false;
  /** Set while the run is stopping: agents that exit leave their leases parked for the resume. */
  private parking = false;

  constructor(options: CoordinatorOptions) {
    this.log = options.log;
    this.isTask = options.isTask ?? (() => false);
    this.now = options.now ?? Date.now;
    this.predecessors = options.predecessors ?? (() => []);
    this.directory = options.directory ?? (() => []);
    for (const event of options.events ?? []) {
      if (isCoordinationEvent(event)) applyCoordinationEvent(this.state, event);
    }
    for (const message of this.state.messages) {
      this.knownAgents.add(message.from);
      for (const recipient of message.recipients) this.knownAgents.add(recipient);
    }
    // No process session survives a restart: replayed leases are parked until they expire or pass on.
    for (const lease of activeLeases(this.state)) {
      this.knownAgents.add(lease.agentId);
      this.schedule(lease);
    }
    this.sweep();
  }

  // ----- harness lifecycle -------------------------------------------------------------------

  /** Registers a launched parent agent (subagents share it) and issues its credential. */
  registerAgent(agentId: string): AgentRegistration {
    this.assertOpen();
    if (!agentId || agentId === BROADCAST) throw new CoordinationError(`invalid agent id "${agentId}"`, "invalid");
    const existing = this.sessions.get(agentId);
    if (existing) this.unregisterAgent(agentId, "session_interrupted");
    const session: AgentSession = { agentId, sessionId: randomUUID(), token: randomBytes(32).toString("base64url") };
    this.sessions.set(agentId, session);
    this.tokens.set(session.token, session);
    this.knownAgents.add(agentId);
    const inherited = this.inherit(session);
    if (inherited.length > 0) {
      const lines = inherited.map(([previous, lease]) => `- ${lease.leaseId} (was ${previous}): ${lease.exclusive ? "exclusive" : "shared"} ${lease.kind} "${lease.target}", ${lease.ttlSeconds}s TTL`);
      this.send(ORCHESTRATOR_ID, agentId, "Claims carried over from your earlier attempt", `You now hold these claims; renew or release them by the new id.\n${lines.join("\n")}`);
    }
    return { ...session, inherited };
  }

  /** Releases leases parked by interrupted agents that nothing will continue. */
  releaseParked(agentIds: readonly string[], reason: LeaseReleaseReason = "session_interrupted"): string[] {
    return agentIds.filter((id) => !this.sessions.has(id)).flatMap((id) => this.releaseAgentLeases(id, reason));
  }

  /** Revokes the credential and releases the agent's leases (process exit or death); parks them while stopping. */
  unregisterAgent(agentId: string, reason: LeaseReleaseReason = "agent_exited"): void {
    const session = this.sessions.get(agentId);
    if (session) {
      this.tokens.delete(session.token);
      this.sessions.delete(agentId);
    }
    if (!this.parking) this.releaseAgentLeases(agentId, reason);
  }

  /** The run is stopping and may resume: from now on, exiting agents keep their leases until they expire or pass on. */
  park(): void {
    this.parking = true;
  }

  /** Releases every active lease the agent holds. Returns the released lease ids. */
  releaseAgentLeases(agentId: string, reason: LeaseReleaseReason = "agent_exited"): string[] {
    const released: string[] = [];
    for (const lease of activeLeases(this.state)) {
      if (lease.agentId !== agentId) continue;
      this.endLease(lease, reason);
      released.push(lease.id);
    }
    return released;
  }

  /**
   * Called by the harness while the agent's process is alive. Renews (with the original TTL)
   * each of the agent's leases that has used at least half its TTL; returns renewed ids.
   */
  heartbeat(agentId: string): string[] {
    this.assertOpen();
    this.sweep();
    const session = this.sessions.get(agentId);
    if (!session) return [];
    const now = this.now();
    const renewed: string[] = [];
    for (const lease of activeLeases(this.state)) {
      if (lease.agentId !== agentId || lease.sessionId !== session.sessionId) continue;
      const remainingMs = Date.parse(lease.expiresAt) - now;
      if (remainingMs > (lease.ttlSeconds * 1000) / 2) continue;
      this.renewLease(lease, "heartbeat");
      renewed.push(lease.id);
    }
    return renewed;
  }

  /** Resolves a bearer token to its live agent session. */
  authenticate(token: string | undefined): AgentSession | undefined {
    if (!token || this.closed) return undefined;
    return this.tokens.get(token);
  }

  isRegistered(agentId: string): boolean {
    return this.sessions.has(agentId);
  }

  /**
   * Checks staged paths against exclusive path leases held by other agents. Emits
   * commit_rejected when any path conflicts.
   */
  checkCommit(agentId: string, paths: readonly string[], taskId?: string): CommitCheckResult {
    this.sweep();
    const normalized = [...new Set(paths.map(normalizeRepoPath).filter(Boolean))];
    const conflicts: CommitCheckResult["conflicts"] = [];
    const leases = activeLeases(this.state).filter((lease) => lease.kind === "path" && lease.exclusive && lease.agentId !== agentId);
    for (const path of normalized) {
      for (const lease of leases) if (globMatches(lease.target, path)) conflicts.push({ path, ...conflictOf(lease) });
    }
    if (conflicts.length === 0) return { ok: true, conflicts, message: "" };
    this.emit({ type: "commit_rejected", agentId, taskId, paths: normalized, conflicts });
    const lines = conflicts.map((c) => `  ${c.path}  is exclusively leased by ${c.agentId} (claim ${c.leaseId} on "${c.target}", expires ${c.expiresAt})`);
    return {
      ok: false,
      conflicts,
      message: `Commit rejected: staged paths are exclusively claimed by another live agent.\n${lines.join("\n")}\nMessage the holder, wait for the claim to be released or expire, or unstage these paths.`,
    };
  }

  /** Stops expiry timers; releases all active leases unless parking (or told otherwise). Further tool calls fail. */
  close(options: { releaseLeases?: boolean } = {}): void {
    if (this.closed) return;
    if (options.releaseLeases ?? !this.parking) for (const lease of activeLeases(this.state)) this.endLease(lease, "service_closed");
    this.closed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.sessions.clear();
    this.tokens.clear();
  }

  // ----- the six tools (agentId comes from the authenticated credential) ---------------------

  send(from: string, to: string, subject: string, body: string): SendResult {
    this.assertOpen();
    try {
      return this.deliver(from, to.trim(), subject.trim(), body);
    } catch (error) {
      if (error instanceof CoordinationError) {
        this.emit({
          type: "message_rejected",
          from,
          to: to.trim(),
          subject: subject.trim().slice(0, MAX_SUBJECT_CHARS),
          reason: error.message,
          ...(error.candidates.length > 0 ? { candidates: error.candidates } : {}),
        });
      }
      throw error;
    }
  }

  /** Who `to` reaches, without sending: the same matching send uses. */
  resolve(from: string, to: string): Resolved {
    try {
      return resolveRecipient(to, from, this.recipientDirectory(), this.knownAgents);
    } catch (error) {
      if (error instanceof RecipientError) throw new CoordinationError(error.message, error.code, error.candidates);
      throw error;
    }
  }

  private recipientDirectory(): DirectoryEntry[] {
    return this.directory().map((entry) => ({ ...entry, live: this.sessions.has(entry.agentId) }));
  }

  private deliver(from: string, rawTo: string, subject: string, body: string): SendResult {
    if (!subject) throw new CoordinationError("subject is required", "invalid");
    if (subject.length > MAX_SUBJECT_CHARS) throw new CoordinationError(`subject exceeds ${MAX_SUBJECT_CHARS} characters`, "invalid");
    if (!body.trim()) throw new CoordinationError("body is required", "invalid");
    if (body.length > MAX_BODY_CHARS) throw new CoordinationError(`body exceeds ${MAX_BODY_CHARS} characters`, "invalid");
    const resolved = this.resolve(from, rawTo);
    let delivery: CoordinationDelivery;
    let recipients: string[];
    let to: string;
    if (resolved.kind === "broadcast") {
      to = BROADCAST;
      delivery = "broadcast";
      recipients = [...new Set([...this.sessions.keys(), ORCHESTRATOR_ID])].filter((id) => id !== from);
    } else if (resolved.kind === "orchestrator") {
      to = ORCHESTRATOR_ID;
      delivery = "orchestrator";
      recipients = [ORCHESTRATOR_ID];
    } else {
      to = resolved.agentId;
      delivery = "direct";
      recipients = [to];
    }
    if (to === from) {
      const self = resolved.kind === "direct" && resolved.taskId ? ` ("${rawTo}" is your own task)` : "";
      throw new CoordinationError(`cannot send a message to yourself${self}`, "invalid");
    }
    const messageId = `msg-${randomUUID()}`;
    const key = threadKey(from, to, subject);
    const addressed = resolved.kind !== "broadcast" && rawTo !== to ? { addressedAs: rawTo, resolvedVia: resolved.via ?? "alias" } : {};
    this.emit({ type: "message_sent", messageId, from, to, delivery, recipients, subject, body, threadKey: key, ...addressed });
    return { messageId, to, recipients, threadKey: key, ...addressed };
  }

  /** Returns unread messages once, marking each read for this recipient only. */
  inbox(agentId: string): InboxMessage[] {
    this.assertOpen();
    const messages = this.unreadMessages(agentId);
    this.markRead(agentId, messages.map((message) => message.id));
    return messages;
  }

  /** Unread mail for the agent and the earlier attempts it continues, without marking it read. */
  unreadMessages(agentId: string): InboxMessage[] {
    const messages: InboxMessage[] = [];
    for (const id of this.mailboxes(agentId).flatMap((owner) => this.state.unread[owner] ?? [])) {
      const message = this.message(id);
      if (!message) continue;
      messages.push({
        id,
        from: message.from,
        to: message.to,
        delivery: message.delivery,
        subject: message.subject,
        body: message.body,
        ts: message.ts,
        threadKey: message.threadKey,
      });
    }
    return messages;
  }

  /** Marks messages read in whichever of the agent's mailboxes holds them. */
  markRead(agentId: string, messageIds: readonly string[]): void {
    const wanted = new Set(messageIds);
    for (const owner of this.mailboxes(agentId)) {
      for (const id of [...(this.state.unread[owner] ?? [])]) {
        const message = this.message(id);
        if (!wanted.has(id) || !message) continue;
        this.emit({ type: "message_read", messageId: id, agentId: owner, from: message.from, threadKey: message.threadKey, ...(owner !== agentId ? { reader: agentId } : {}) });
      }
    }
  }

  claim(agentId: string, rawTarget: string, ttlSeconds: number, exclusive: boolean): LeaseView {
    this.assertOpen();
    const session = this.requireSession(agentId);
    let resolved: ResolvedTarget;
    try {
      resolved = resolveTarget(rawTarget, this.isTask);
    } catch (error) {
      if (error instanceof TargetError) throw new CoordinationError(`invalid target: ${error.message}`, "invalid");
      throw error;
    }
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < MIN_TTL_SECONDS || ttlSeconds > MAX_TTL_SECONDS) {
      throw new CoordinationError(`ttlSeconds must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS}`, "invalid");
    }
    this.sweep();
    const conflicts = activeLeases(this.state)
      .filter((lease) => lease.agentId !== agentId && (exclusive || lease.exclusive) && targetsOverlap(resolved, lease))
      .map(conflictOf);
    if (conflicts.length > 0) {
      const reason = `${resolved.kind} "${resolved.target}" conflicts with ${conflicts.map((c) => `${c.exclusive ? "exclusive" : "shared"} claim ${c.leaseId} by ${c.agentId} on "${c.target}"`).join("; ")}`;
      this.emit({ type: "lease_denied", agentId, operation: "claim", target: resolved.target, kind: resolved.kind, exclusive, reason, conflicts });
      throw new CoordinationError(`claim denied: ${reason}`, "denied");
    }
    const leaseId = `lease-${randomUUID()}`;
    const expiresAt = new Date(this.now() + ttlSeconds * 1000).toISOString();
    this.emit({
      type: "lease_claimed",
      leaseId,
      agentId,
      sessionId: session.sessionId,
      target: resolved.target,
      kind: resolved.kind,
      exclusive,
      ttlSeconds,
      expiresAt,
    });
    const lease = this.state.leases[leaseId]!;
    this.schedule(lease);
    return this.view(lease);
  }

  renew(agentId: string, leaseId: string): LeaseView {
    this.assertOpen();
    this.sweep();
    const lease = this.ownedActiveLease(agentId, leaseId, "renew");
    this.renewLease(lease, "agent");
    return this.view(lease);
  }

  release(agentId: string, leaseId: string): { leaseId: string; released: true } {
    this.assertOpen();
    this.sweep();
    const lease = this.ownedActiveLease(agentId, leaseId, "release");
    this.endLease(lease, "released");
    return { leaseId, released: true };
  }

  /** Active leases contending with a task id or path (glob). */
  whoHas(rawTarget: string): LeaseView[] {
    this.assertOpen();
    let resolved: ResolvedTarget;
    try {
      resolved = resolveTarget(rawTarget, this.isTask);
    } catch (error) {
      if (error instanceof TargetError) throw new CoordinationError(`invalid target: ${error.message}`, "invalid");
      throw error;
    }
    this.sweep();
    return activeLeases(this.state)
      .filter((lease) => targetsOverlap(resolved, lease))
      .map((lease) => this.view(lease));
  }

  // ----- internals ---------------------------------------------------------------------------

  /** The agent's own mailbox, then those of earlier attempts that no longer run. */
  private mailboxes(agentId: string): string[] {
    return [agentId, ...this.predecessors(agentId).filter((id) => id !== agentId && !this.sessions.has(id))];
  }

  /** Moves leases parked by earlier attempts to the new session, with a fresh TTL. */
  private inherit(session: AgentSession): [string, LeaseView][] {
    this.sweep();
    const inherited: [string, LeaseView][] = [];
    for (const previous of this.predecessors(session.agentId)) {
      if (previous === session.agentId || this.sessions.has(previous)) continue;
      for (const lease of activeLeases(this.state)) {
        if (lease.agentId !== previous) continue;
        this.endLease(lease, "handed_over");
        const leaseId = `lease-${randomUUID()}`;
        this.emit({
          type: "lease_claimed",
          leaseId,
          agentId: session.agentId,
          sessionId: session.sessionId,
          target: lease.target,
          kind: lease.kind,
          exclusive: lease.exclusive,
          ttlSeconds: lease.ttlSeconds,
          expiresAt: new Date(this.now() + lease.ttlSeconds * 1000).toISOString(),
        });
        const next = this.state.leases[leaseId]!;
        this.schedule(next);
        inherited.push([lease.id, this.view(next)]);
      }
    }
    return inherited;
  }

  private emit(input: RunEventInput & { type: CoordinationEvent["type"] }): CoordinationEvent {
    const event = this.log.append(input) as CoordinationEvent;
    applyCoordinationEvent(this.state, event);
    return event;
  }

  private message(id: string): CoordinationMessage | undefined {
    const index = this.state.messageIndex[id];
    return index === undefined ? undefined : this.state.messages[index];
  }

  private requireSession(agentId: string): AgentSession {
    const session = this.sessions.get(agentId);
    if (!session) throw new CoordinationError(`agent "${agentId}" is not registered with the coordinator`, "unauthorized");
    return session;
  }

  private ownedActiveLease(agentId: string, leaseId: string, operation: "renew" | "release"): LeaseRecord {
    const lease = this.state.leases[leaseId];
    if (!lease) throw new CoordinationError(`unknown claim "${leaseId}"`, "not_found");
    const deny = (reason: string, code: CoordinationError["code"]): never => {
      this.emit({ type: "lease_denied", agentId, operation, target: lease.target, kind: lease.kind, exclusive: lease.exclusive, leaseId, reason, conflicts: [] });
      throw new CoordinationError(`${operation} denied: ${reason}`, code);
    };
    if (lease.agentId !== agentId) return deny(`claim ${leaseId} is owned by ${lease.agentId}`, "denied");
    if (lease.status !== "active") return deny(`claim ${leaseId} is ${lease.status} and cannot be ${operation === "renew" ? "renewed" : "released again"}`, "denied");
    const session = this.sessions.get(agentId);
    if (!session || session.sessionId !== lease.sessionId) return deny(`claim ${leaseId} belongs to an earlier process session`, "denied");
    return lease;
  }

  private renewLease(lease: LeaseRecord, by: "agent" | "heartbeat"): void {
    const expiresAt = new Date(this.now() + lease.ttlSeconds * 1000).toISOString();
    this.emit({ type: "lease_renewed", leaseId: lease.id, agentId: lease.agentId, target: lease.target, expiresAt, by });
    this.schedule(lease);
  }

  private endLease(lease: LeaseRecord, reason: LeaseReleaseReason | "expired"): void {
    const timer = this.timers.get(lease.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(lease.id);
    if (lease.status !== "active") return;
    if (reason === "expired") {
      this.emit({ type: "lease_expired", leaseId: lease.id, agentId: lease.agentId, target: lease.target, expiredAt: lease.expiresAt });
    } else {
      this.emit({ type: "lease_released", leaseId: lease.id, agentId: lease.agentId, target: lease.target, reason });
    }
  }

  private schedule(lease: LeaseRecord): void {
    const previous = this.timers.get(lease.id);
    if (previous) clearTimeout(previous);
    const delay = Math.max(0, Date.parse(lease.expiresAt) - this.now());
    const timer = setTimeout(() => {
      this.timers.delete(lease.id);
      if (this.closed || lease.status !== "active") return;
      if (Date.parse(lease.expiresAt) > this.now()) this.schedule(lease);
      else this.endLease(lease, "expired");
    }, delay + 5);
    timer.unref();
    this.timers.set(lease.id, timer);
  }

  /** Expires overdue leases synchronously so decisions never rely on timer punctuality. */
  private sweep(): void {
    const now = this.now();
    for (const lease of activeLeases(this.state)) if (Date.parse(lease.expiresAt) <= now) this.endLease(lease, "expired");
  }

  private view(lease: LeaseRecord): LeaseView {
    return {
      leaseId: lease.id,
      agentId: lease.agentId,
      target: lease.target,
      kind: lease.kind,
      exclusive: lease.exclusive,
      ttlSeconds: lease.ttlSeconds,
      expiresAt: lease.expiresAt,
      remainingSeconds: Math.max(0, Math.round((Date.parse(lease.expiresAt) - this.now()) / 1000)),
    };
  }

  private assertOpen(): void {
    if (this.closed) throw new CoordinationError("coordination service is closed", "closed");
  }
}

function conflictOf(lease: LeaseRecord): LeaseConflict {
  return { leaseId: lease.id, agentId: lease.agentId, target: lease.target, kind: lease.kind, exclusive: lease.exclusive, expiresAt: lease.expiresAt };
}

const COORDINATION_TYPES = new Set<string>([
  "message_sent",
  "message_read",
  "message_rejected",
  "lease_claimed",
  "lease_renewed",
  "lease_released",
  "lease_expired",
  "lease_denied",
  "commit_rejected",
]);

export function isCoordinationEvent(event: RunEvent): event is CoordinationEvent {
  return COORDINATION_TYPES.has(event.type);
}
