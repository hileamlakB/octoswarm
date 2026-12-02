import { HUMAN_INBOX_KINDS, currentHumanMessages, unreadHumanMessages, type HumanMessage, type HumanMessageKind } from "../../../src/human/messages.js";

/** What the Inbox shows and what desktop notifications say, without React or the server. */
export type InboxFilter = "all" | HumanMessageKind;

export const KIND_LABELS: Record<HumanMessageKind, { one: string; many: string }> = {
  finding: { one: "Finding", many: "Findings" },
  direction: { one: "Direction", many: "Directions" },
  handoff: { one: "Handoff", many: "Handoffs" },
  question: { one: "Question", many: "Questions" },
  alert: { one: "Alert", many: "Alerts" },
  request: { one: "Request", many: "Requests" },
};

/** The messages the Inbox shows: newest first, of one kind or all, optionally only unread ones. Replaced versions are left out. */
export function inboxList(messages: readonly HumanMessage[], options: { filter: InboxFilter; unreadOnly: boolean; pending: ReadonlySet<string> }): HumanMessage[] {
  const unread = new Set(unreadHumanMessages(messages, options.pending).map((message) => message.id));
  return currentHumanMessages(messages)
    .filter((message) => (options.filter === "all" || message.kind === options.filter) && (!options.unreadOnly || unread.has(message.id)))
    .reverse();
}

/** Kinds that have current messages, in the fixed order, with their counts. */
export function kindCounts(messages: readonly HumanMessage[]): { kind: HumanMessageKind; count: number }[] {
  const current = currentHumanMessages(messages);
  return HUMAN_INBOX_KINDS.map((kind) => ({ kind, count: current.filter((message) => message.kind === kind).length })).filter((item) => item.count > 0);
}

/**
 * Who posted a message, without saying the task twice: a worker's id is its task id plus an
 * attempt (`lit-q1-a2`), so that shows as task `lit-q1`, attempt `a2`.
 */
export function messageAuthor(message: Pick<HumanMessage, "agentId" | "taskId">): { agentId: string; taskId?: string; attempt?: string } {
  const { agentId, taskId } = message;
  if (!taskId) return { agentId };
  const attempt = agentId.startsWith(`${taskId}-`) ? agentId.slice(taskId.length + 1) : undefined;
  return attempt && /^a\d+$/.test(attempt) ? { agentId, taskId, attempt } : { agentId, taskId };
}

/** Unread messages not in `seen`, oldest first; adds every message to `seen`. */
export function freshUnread(messages: readonly HumanMessage[], seen: Set<string>, pending: ReadonlySet<string>): HumanMessage[] {
  const fresh: HumanMessage[] = [];
  for (const message of messages) {
    if (seen.has(message.id)) continue;
    seen.add(message.id);
    if (!message.readAt && !message.supersededBy && !pending.has(message.id)) fresh.push(message);
  }
  return fresh;
}

/** The desktop notification for `messages` (one, or a count when several arrive at once). */
export function notificationText(messages: readonly HumanMessage[], runTitle: string): { title: string; body: string; tag: string } {
  const [first] = messages;
  if (messages.length === 1 && first) {
    const urgent = first.importance === "urgent" || first.importance === "high" ? ` (${first.importance})` : "";
    return { title: `${KIND_LABELS[first.kind].one}${urgent}: ${first.title}`, body: `${runTitle} \u00b7 ${first.agentId}\n${first.body.slice(0, 180)}`, tag: first.id };
  }
  return { title: `${messages.length} new messages from agents`, body: `${runTitle}\n${messages.map((message) => `\u2022 ${message.title}`).slice(0, 4).join("\n")}`, tag: messages.map((message) => message.id).join(",") };
}
