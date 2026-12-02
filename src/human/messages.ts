/**
 * Messages from agents to the human operator ("message to human").
 *
 * Any agent posts one with the `message_human` coordination tool; the orchestrator validates it,
 * applies the run's rate limit and records one `human_message_posted` event. The human reads them
 * in the dashboard's Inbox or with `octoswarm inbox`, and marks them read with an ack, which
 * reaches the log as `human_message_acked` through the run's inbox (see `human/inbox.ts`).
 */
import {
  HUMAN_INBOX_KINDS,
  HUMAN_MESSAGE_IMPORTANCE,
  HUMAN_MESSAGE_KINDS,
  type HumanMessageAckedEvent,
  type HumanMessageImportance,
  type HumanMessageKind,
  type HumanMessagePostedEvent,
} from "../events/types.js";

export { HUMAN_INBOX_KINDS, HUMAN_MESSAGE_IMPORTANCE, HUMAN_MESSAGE_KINDS, type HumanMessageImportance, type HumanMessageKind };

export const MAX_HUMAN_TITLE_CHARS = 200;
export const MAX_HUMAN_BODY_CHARS = 4_000;
export const MAX_HUMAN_LINKS = 20;
export const MAX_HUMAN_LINK_CHARS = 500;

/** One message in the run state, oldest first in `state.humanMessages`. */
export interface HumanMessage {
  id: string;
  seq: number;
  ts: string;
  agentId: string;
  taskId?: string;
  kind: HumanMessageKind;
  title: string;
  body: string;
  importance: HumanMessageImportance;
  links: string[];
  /** Kind `request`: the resource request it announces. */
  requestId?: string;
  /** Earlier messages this one replaced (same kind and title, or named with `supersedes`). */
  supersedes?: string[];
  /** The later message that replaced this one; replaced messages are hidden from the inbox but kept as history. */
  supersededBy?: string;
  /** When the human marked it read, and where. */
  readAt?: string;
  readVia?: "cli" | "ui";
}

/** What an agent sends; `validateHumanPost` checks and trims it. */
export interface HumanPostRequest {
  kind: string;
  title: string;
  body: string;
  importance?: string;
  links?: readonly string[];
  /** The id of an earlier message (`h3`) this one updates. */
  supersedes?: string;
}

export interface HumanPost {
  kind: HumanMessageKind;
  title: string;
  body: string;
  importance: HumanMessageImportance;
  links: string[];
  supersedes?: string;
}

/** A refused post or ack; `message` is shown to the agent or the user. */
export class HumanMessageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HumanMessageError";
  }
}

export function validateHumanPost(request: HumanPostRequest): HumanPost {
  const kind = HUMAN_MESSAGE_KINDS.find((item) => item === request.kind);
  if (!kind) throw new HumanMessageError(`kind must be one of ${HUMAN_MESSAGE_KINDS.join(", ")}`);
  const importance = request.importance === undefined ? "normal" : HUMAN_MESSAGE_IMPORTANCE.find((item) => item === request.importance);
  if (!importance) throw new HumanMessageError(`importance must be one of ${HUMAN_MESSAGE_IMPORTANCE.join(", ")}`);
  const title = (request.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) throw new HumanMessageError("title is required");
  if (title.length > MAX_HUMAN_TITLE_CHARS) throw new HumanMessageError(`title is longer than ${MAX_HUMAN_TITLE_CHARS} characters`);
  const body = (request.body ?? "").trim();
  if (!body) throw new HumanMessageError("body is required");
  if (body.length > MAX_HUMAN_BODY_CHARS) throw new HumanMessageError(`body is longer than ${MAX_HUMAN_BODY_CHARS} characters; keep it short and link to the details`);
  const links = [...new Set((request.links ?? []).map((link) => link.trim()).filter(Boolean))];
  if (links.length > MAX_HUMAN_LINKS) throw new HumanMessageError(`at most ${MAX_HUMAN_LINKS} links`);
  const long = links.find((link) => link.length > MAX_HUMAN_LINK_CHARS);
  if (long) throw new HumanMessageError(`a link is longer than ${MAX_HUMAN_LINK_CHARS} characters: ${long.slice(0, 60)}...`);
  const supersedes = request.supersedes?.trim();
  if (supersedes && !/^h\d+$/.test(supersedes)) throw new HumanMessageError("supersedes must be the id of an earlier message, like h3");
  return { kind, title, body, importance, links, ...(supersedes ? { supersedes } : {}) };
}

/** Titles compare without case, punctuation or spacing differences. */
export function sameTitle(a: string, b: string): boolean {
  const norm = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return norm(a) === norm(b);
}

/** The messages the inbox shows: every message no later one replaced. */
export function currentHumanMessages(messages: readonly HumanMessage[]): HumanMessage[] {
  return messages.filter((message) => !message.supersededBy);
}

export function applyHumanMessageEvent(messages: HumanMessage[], event: HumanMessagePostedEvent | HumanMessageAckedEvent): void {
  if (event.type === "human_message_posted") {
    if (messages.some((message) => message.id === event.messageId)) return;
    const replaced = messages.filter((message) => !message.supersededBy && (message.id === event.supersedes || (message.kind === event.kind && sameTitle(message.title, event.title))));
    for (const message of replaced) message.supersededBy = event.messageId;
    messages.push({
      id: event.messageId,
      seq: event.seq,
      ts: event.ts,
      agentId: event.agentId,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      kind: event.kind,
      title: event.title,
      body: event.body,
      importance: event.importance,
      links: event.links ?? [],
      ...(event.requestId ? { requestId: event.requestId } : {}),
      ...(replaced.length > 0 ? { supersedes: replaced.map((message) => message.id) } : {}),
    });
    return;
  }
  const ids = new Set(event.messageIds);
  for (const message of messages) {
    if (!ids.has(message.id) || message.readAt) continue;
    message.readAt = event.ts;
    message.readVia = event.source;
  }
}

/** Current messages not marked read, oldest first. `pendingAcks`: ids acked but not recorded yet. */
export function unreadHumanMessages(messages: readonly HumanMessage[], pendingAcks: ReadonlySet<string> = new Set()): HumanMessage[] {
  return messages.filter((message) => !message.readAt && !message.supersededBy && !pendingAcks.has(message.id));
}

/** The id the next message gets: one more than the highest so far. */
export function nextHumanMessageId(messages: readonly HumanMessage[]): string {
  let highest = 0;
  for (const message of messages) highest = Math.max(highest, Number(message.id.slice(1)) || 0);
  return `h${highest + 1}`;
}

/** Messages posted in the hour before `nowMs`, for `notify.human.maxPerHour`. */
export function postedInLastHour(messages: readonly HumanMessage[], nowMs: number): number {
  const since = nowMs - 3_600_000;
  let count = 0;
  for (let index = messages.length - 1; index >= 0; index--) {
    if (Date.parse(messages[index]!.ts) < since) break;
    count++;
  }
  return count;
}

/** An earlier message from the same agent with the same title and body: posting it again only repeats it. */
export function duplicateOf(messages: readonly HumanMessage[], agentId: string, post: HumanPost): HumanMessage | undefined {
  return messages.find((message) => message.agentId === agentId && message.title === post.title && message.body === post.body);
}

const IMPORTANCE_MARK: Record<HumanMessageImportance, string> = { low: "", normal: "", high: " [high]", urgent: " [URGENT]" };

/** `octoswarm inbox`: newest first, one block per message. Replaced messages only with `history`. */
export function formatHumanInbox(messages: readonly HumanMessage[], options: { pendingAcks?: ReadonlySet<string>; unreadOnly?: boolean; history?: boolean; runId: string }): string {
  const pending = options.pendingAcks ?? new Set<string>();
  const current = currentHumanMessages(messages);
  const unread = unreadHumanMessages(messages, pending).length;
  const shown = (options.unreadOnly ? unreadHumanMessages(messages, pending) : options.history ? [...messages] : current).reverse();
  if (shown.length === 0) return options.unreadOnly || messages.length > 0 ? `No unread messages in run ${options.runId}.\n` : `No messages from agents in run ${options.runId}.\n`;
  const replaced = messages.length - current.length;
  const lines = [`${current.length} message${current.length === 1 ? "" : "s"} from agents in run ${options.runId}, ${unread} unread${options.unreadOnly ? " (showing unread)" : ""}${replaced > 0 && !options.history ? ` (${replaced} replaced by later versions; --history shows them)` : ""}:`, ""];
  for (const message of shown) {
    const read = message.supersededBy ? "  old" : message.readAt || pending.has(message.id) ? "     " : "* new";
    const from = message.taskId && !message.agentId.startsWith(`${message.taskId}-`) ? `${message.agentId} (task ${message.taskId})` : message.agentId;
    const versions = [message.supersedes?.length ? `replaces ${message.supersedes.join(", ")}` : "", message.supersededBy ? `replaced by ${message.supersededBy}` : ""].filter(Boolean).join("; ");
    lines.push(`${read} ${message.id}  ${message.kind}${IMPORTANCE_MARK[message.importance]}  ${message.title}`);
    lines.push(`        ${message.ts.slice(0, 16).replace("T", " ")}Z from ${from}${versions ? ` (${versions})` : ""}`);
    for (const line of message.body.split("\n")) lines.push(`        ${line}`);
    for (const link of message.links) lines.push(`        -> ${link}`);
    lines.push("");
  }
  if (unread > 0) lines.push(`Mark read: octoswarm inbox ack <id...> | --all`);
  return `${lines.join("\n").trimEnd()}\n`;
}
