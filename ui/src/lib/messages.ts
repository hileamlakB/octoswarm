import { ORCHESTRATOR_ID, PLANNER_TARGET, USER_ID } from "../../../src/events/types.js";
import type { AgentNode, CoordinationMessage, RunState, SteerRecord } from "../../../src/state/run-state.js";
import { attemptStatus } from "../../../src/state/abandoned.js";
import { coordinationOf, recipientsOf } from "./coordination.js";
import { formatDuration, plural, stripProvenance } from "./format.js";

/**
 * Every message in a run as one feed: task briefs and handoffs, agent mail, the user's messages and
 * feedback, planner forwards, system notices and shared decisions. Built from RunState only, so it
 * replays like everything else and never marks anything read.
 */

export type MessageKind =
  | "brief"
  | "handoff"
  | "plan"
  | "result"
  | "direct"
  | "reply"
  | "broadcast"
  | "report"
  | "steer"
  | "feedback"
  | "request"
  | "answer"
  | "forward"
  | "system"
  | "decision"
  | "question";

/** Kinds share a colour and a filter by who the message is from or what it is for. */
export type MessageFamily = "you" | "planner" | "agents" | "work" | "system" | "memory";

export const FAMILIES: { id: MessageFamily; label: string; title: string; defaultOn: boolean }[] = [
  { id: "you", label: "You", title: "Your messages to agents, feedback to the planner, task requests and answers", defaultOn: true },
  { id: "planner", label: "Planner", title: "Messages the planner sent running agents about your feedback", defaultOn: true },
  { id: "agents", label: "Agents", title: "Agent mail: direct messages, replies, broadcasts and reports to the orchestrator", defaultOn: true },
  { id: "work", label: "Briefs and handoffs", title: "Task briefs sent to agents, and the handoffs and plans they returned", defaultOn: true },
  { id: "system", label: "System", title: "Notices from Octoswarm, such as carried-over claims and resumed sessions", defaultOn: true },
  { id: "memory", label: "Decisions", title: "Decisions agents shared through memory, and questions left for you", defaultOn: false },
];

export const KINDS: Record<MessageKind, { label: string; family: MessageFamily }> = {
  brief: { label: "Task brief", family: "work" },
  handoff: { label: "Handoff", family: "work" },
  plan: { label: "Plan", family: "work" },
  result: { label: "Result", family: "work" },
  direct: { label: "Message", family: "agents" },
  reply: { label: "Reply", family: "agents" },
  broadcast: { label: "Broadcast", family: "agents" },
  report: { label: "To orchestrator", family: "agents" },
  steer: { label: "Your message", family: "you" },
  feedback: { label: "Feedback", family: "you" },
  request: { label: "Task request", family: "you" },
  answer: { label: "Your answer", family: "you" },
  forward: { label: "Planner forward", family: "planner" },
  system: { label: "System notice", family: "system" },
  decision: { label: "Decision", family: "memory" },
  question: { label: "Question for you", family: "memory" },
};

/**
 * How far a message got. `failed`: never sent. `queued`: waiting to be delivered or read.
 * `unread`: delivered to a mailbox, not read yet. `delivered`: in the agent's context. `read`: the
 * recipient read it. `acted`: something followed from it (a reply, a plan revision, a task).
 * `missed`: it will never be read or delivered. `info`: a record with no delivery, such as a brief.
 */
export type MessageState = "failed" | "queued" | "unread" | "delivered" | "read" | "acted" | "missed" | "info";

export interface MessageStatus {
  state: MessageState;
  text: string;
}

/** Participants that are not agents. */
export const YOU = USER_ID;
export const PLANNER = PLANNER_TARGET;
export const EVERYONE = "all";
export const MEMORY = "memory";

type MessageRef =
  | { type: "coordination"; message: CoordinationMessage; reply?: CoordinationMessage; answers?: CoordinationMessage }
  | { type: "rejected"; reason: string }
  | { type: "steer"; steer: SteerRecord }
  | { type: "agent"; agentId: string }
  | { type: "plan"; revision: number }
  | { type: "question"; ref: string }
  | { type: "answer"; answerId: string }
  | { type: "none" };

export interface MessageItem {
  id: string;
  seq: number;
  ts: string;
  kind: MessageKind;
  family: MessageFamily;
  /** An agent id, YOU, PLANNER (the planner between passes), ORCHESTRATOR_ID or MEMORY. */
  from: string;
  /** Recipients as above; a broadcast lists the recipients it reached. */
  to: string[];
  broadcast?: boolean;
  subject?: string;
  body: string;
  status: MessageStatus;
  /** Conversation key: the two participants (planner passes count as one), or the broadcaster. */
  conversation: string;
  /** Agents on the graph this message connects. */
  agents: string[];
  ref: MessageRef;
  /** Earlier attempts it came from or went to, shown here as the attempt that continued them. */
  folded?: string[];
}

export interface MessageFeed {
  items: MessageItem[];
  byId: Map<string, MessageItem>;
  /** Item ids by agent id, oldest first. */
  byAgent: Map<string, string[]>;
}

const EMPTY_FEED: MessageFeed = { items: [], byId: new Map(), byAgent: new Map() };

export function emptyFeed(): MessageFeed {
  return EMPTY_FEED;
}

/** Display name of a participant. */
export function participantName(state: RunState, id: string): string {
  if (id === YOU) return "You";
  if (id === PLANNER) return "Planner";
  if (id === EVERYONE) return "Everyone";
  if (id === MEMORY) return "Shared memory";
  if (id === ORCHESTRATOR_ID) return "Orchestrator";
  return state.agents[id]?.title ?? id;
}

/** Planner passes are separate agents, but to the user they are one planner. */
function participantKey(state: RunState, id: string): string {
  return state.agents[id]?.role === "planner" ? PLANNER : id;
}

export function conversationKey(state: RunState, a: string, b: string): string {
  return [participantKey(state, a), participantKey(state, b)].sort().join("|");
}

/** "After 9s" for a gap between two timestamps; empty when under a second. */
export function afterText(from: string, to: string): string {
  const gap = Date.parse(to) - Date.parse(from);
  return Number.isFinite(gap) && gap >= 1000 ? formatDuration(gap) : "";
}

function isAgent(state: RunState, id: string): boolean {
  return state.agents[id] !== undefined && id !== ORCHESTRATOR_ID;
}

function running(agent: AgentNode | undefined): boolean {
  return agent?.status === "running";
}

/** First line worth showing: skips blank lines and Markdown headings that repeat the title. */
export function previewOf(text: string, max = 160): string {
  const line = text.split("\n").map((part) => part.trim()).find((part) => part && !part.startsWith("#")) ?? text.trim();
  const flat = line.replace(/\s+/g, " ");
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

function coordinationKind(message: CoordinationMessage, answers: CoordinationMessage | undefined): MessageKind {
  if (message.from === ORCHESTRATOR_ID) return /^managed agent /i.test(message.subject) ? "result" : "system";
  if (message.delivery === "broadcast") return "broadcast";
  if (message.delivery === "orchestrator") return "report";
  return answers || /^re:/i.test(message.subject) ? "reply" : "direct";
}

function plannerReadText(message: CoordinationMessage): string {
  const read = message.readBy[ORCHESTRATOR_ID];
  const after = read ? afterText(message.ts, read.ts) : "";
  return after ? `Planner read it after ${after}` : "Planner read it";
}

function coordinationStatus(state: RunState, message: CoordinationMessage, reply: CoordinationMessage | undefined): MessageStatus {
  const recipients = recipientsOf(message);
  const isRead = (id: string): boolean => (id === ORCHESTRATOR_ID ? message.handled !== undefined || message.readBy[id] !== undefined : message.readBy[id] !== undefined);
  // Nothing reads the orchestrator's mailbox once the run is over; an agent's, once it stopped.
  const closed = (id: string): boolean => (id === ORCHESTRATOR_ID ? state.status !== "running" : !running(state.agents[id]));
  if (message.delivery === "broadcast") {
    const read = recipients.filter(isRead).length;
    if (recipients.length > 0 && read === recipients.length) return { state: "read", text: recipients.length === 1 ? "Read" : `Read by all ${recipients.length}` };
    if (read > 0) return { state: "read", text: `Read by ${read} of ${recipients.length}` };
    return recipients.every(closed) ? { state: "missed", text: "Never read" } : { state: "unread", text: "Unread" };
  }
  const to = recipients[0] ?? message.to;
  if (to === ORCHESTRATOR_ID) {
    if (message.handled || message.readBy[ORCHESTRATOR_ID]) return { state: "acted", text: plannerReadText(message) };
    return closed(to) ? { state: "missed", text: "Never read" } : { state: "queued", text: "Waiting for the planner" };
  }
  if (reply) return { state: "acted", text: "Replied" };
  const read = message.readBy[to];
  if (read) {
    const after = afterText(message.ts, read.ts);
    return { state: "read", text: after ? `Read after ${after}` : "Read" };
  }
  return closed(to) ? { state: "missed", text: "Never read" } : { state: "unread", text: "Unread" };
}

function steerStatus(state: RunState, steer: SteerRecord): MessageStatus {
  if (steer.agentId === PLANNER) {
    if (steer.status === "dropped") return { state: "missed", text: "Not read" };
    if (steer.task) {
      const count = steer.tasks?.length ?? 0;
      if (count > 0) return { state: "acted", text: count === 1 ? "Added as a task" : `Added as ${count} tasks` };
      if (steer.status === "queued") return { state: "queued", text: steer.task.mode === "direct" ? "Waiting for a free slot" : "Waiting for the planner" };
      return { state: "read", text: "Read by the planner" };
    }
    if (steer.status === "queued") return { state: "queued", text: "Waiting for the planner" };
    const forwards = steer.handled?.forwards.length ?? 0;
    if (forwards > 0) return { state: "acted", text: `Forwarded to ${plural(forwards, "agent")}` };
    return { state: "read", text: steer.handled ? `Read in plan revision ${steer.handled.revision}` : "Read by the planner" };
  }
  if (steer.status === "queued") return { state: "queued", text: steer.interrupt ? "Queued to interrupt" : "Queued" };
  if (steer.status === "dropped") return { state: "missed", text: "Not delivered" };
  if (steer.status === "acknowledged") return { state: "acted", text: "Acknowledged" };
  return { state: "delivered", text: "Delivered" };
}

function agentStatusText(agent: AgentNode): MessageStatus {
  switch (agent.status) {
    case "running":
      return { state: "info", text: "Working on it" };
    case "done":
      return { state: "info", text: "Done" };
    case "blocked":
      return { state: "info", text: "Blocked" };
    case "cut_off":
      return { state: "info", text: "Cut off" };
    default:
      return { state: "info", text: agent.status === "failed" ? "Failed" : agent.status === "cancelled" ? "Cancelled" : "Interrupted" };
  }
}

/** Builds the feed, oldest first. Linear in the number of messages and agents. */
export function buildMessageFeed(state: RunState): MessageFeed {
  const items: MessageItem[] = [];
  const push = (item: Omit<MessageItem, "family" | "agents"> & { agents?: string[] }): void => {
    const agents = item.agents ?? [item.from, ...item.to].filter((id) => isAgent(state, id));
    items.push({ ...item, family: KINDS[item.kind].family, agents: [...new Set(agents)] });
  };
  const coord = coordinationOf(state);

  // Replies: the first later direct message back from the recipient answers a direct message.
  const byPair = new Map<string, CoordinationMessage[]>();
  for (const message of coord.messages) {
    if (message.delivery !== "direct") continue;
    const key = `${message.from}>${message.to}`;
    const list = byPair.get(key) ?? [];
    list.push(message);
    byPair.set(key, list);
  }
  const replyTo = new Map<string, CoordinationMessage>();
  const replyOf = new Map<string, CoordinationMessage>();
  for (const [key, list] of byPair) {
    const [from, to] = key.split(">") as [string, string];
    const back = byPair.get(`${to}>${from}`);
    if (!back) continue;
    let index = 0;
    for (const message of list) {
      while (index < back.length && (back[index]?.seq ?? 0) <= message.seq) index++;
      const reply = back[index];
      if (reply && !replyTo.has(reply.id)) {
        replyOf.set(message.id, reply);
        replyTo.set(reply.id, message);
      }
    }
  }

  for (const message of coord.messages) {
    const reply = replyOf.get(message.id);
    const answers = replyTo.get(message.id);
    const kind = coordinationKind(message, answers);
    const broadcast = message.delivery === "broadcast";
    const to = broadcast ? recipientsOf(message) : [recipientsOf(message)[0] ?? message.to];
    push({
      id: message.id,
      seq: message.seq,
      ts: message.ts,
      kind,
      from: message.from,
      to,
      broadcast,
      subject: message.subject,
      body: message.body,
      status: coordinationStatus(state, message, reply),
      conversation: broadcast ? `broadcast|${message.from}` : conversationKey(state, message.from, to[0] ?? message.to),
      ...(broadcast ? { agents: [message.from, ...to].filter((id) => isAgent(state, id)) } : {}),
      ref: { type: "coordination", message, reply, answers },
    });
  }

  const rejected = coord.rejected ?? [];
  for (const rejection of rejected) {
    const kind: MessageKind = rejection.to === EVERYONE ? "broadcast" : rejection.to === ORCHESTRATOR_ID ? "report" : "direct";
    push({
      id: `rejected:${rejection.seq}`,
      seq: rejection.seq,
      ts: rejection.ts,
      kind,
      from: rejection.from,
      to: [rejection.to],
      broadcast: kind === "broadcast",
      subject: rejection.subject,
      body: "",
      status: { state: "failed", text: "Not sent" },
      conversation: kind === "broadcast" ? `broadcast|${rejection.from}` : conversationKey(state, rejection.from, rejection.to),
      ref: { type: "rejected", reason: rejection.reason },
    });
  }
  // Logs from before message_rejected: refused sends are only in the agents' tool results.
  if (rejected.length === 0) {
    for (const id of state.agentOrder) {
      for (const item of state.agents[id]?.transcript ?? []) {
        if (item.kind !== "tool" || item.ok !== false || !/coordination__send$/.test(item.name)) continue;
        const to = jsonField(item.input, "to");
        const subject = jsonField(item.input, "subject");
        push({
          id: `rejected:${item.seq}`,
          seq: item.seq,
          ts: item.ts,
          kind: to === EVERYONE ? "broadcast" : to === ORCHESTRATOR_ID ? "report" : "direct",
          from: id,
          to: [to || "?"],
          subject,
          body: jsonField(item.input, "body"),
          status: { state: "failed", text: "Not sent" },
          conversation: conversationKey(state, id, to || "?"),
          ref: { type: "rejected", reason: (item.output ?? "").replace(/^[a-z_]+:\s*/, "") },
        });
      }
    }
  }

  for (const steer of state.steers) {
    const ref = { type: "steer" as const, steer };
    if (steer.source === "planner") {
      const from = steer.from ?? PLANNER;
      push({ id: steer.steerId, seq: steer.seq, ts: steer.ts, kind: "forward", from, to: [steer.agentId], body: steer.text, status: steerStatus(state, steer), conversation: conversationKey(state, from, steer.agentId), ref });
      continue;
    }
    if (steer.agentId === PLANNER) {
      const planner = steer.handled?.agentId;
      push({
        id: steer.steerId,
        seq: steer.seq,
        ts: steer.ts,
        kind: steer.task ? "request" : "feedback",
        from: YOU,
        to: [PLANNER],
        subject: steer.task?.title,
        body: steer.task ? steer.task.description : steer.text,
        status: steerStatus(state, steer),
        conversation: conversationKey(state, YOU, PLANNER),
        agents: planner ? [planner] : [],
        ref,
      });
      continue;
    }
    push({ id: steer.steerId, seq: steer.seq, ts: steer.ts, kind: "steer", from: YOU, to: [steer.agentId], body: steer.text, status: steerStatus(state, steer), conversation: conversationKey(state, YOU, steer.agentId), ref });
  }

  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role === "orchestrator") continue;
    const parent = agent.parentId ?? ORCHESTRATOR_ID;
    if (agent.brief) {
      push({
        id: `brief:${id}`,
        seq: agent.flows.spawned,
        ts: agent.spawnedAt,
        kind: "brief",
        from: parent,
        to: [id],
        subject: agent.role === "planner" ? "Planning brief" : agent.role === "subagent" ? undefined : agent.title,
        body: agent.brief,
        status: agentStatusText(agent),
        conversation: conversationKey(state, parent, id),
        ref: { type: "agent", agentId: id },
      });
    }
    if (agent.handoff && agent.flows.returned !== undefined) {
      const task = agent.taskId ? state.tasks[agent.taskId] : undefined;
      const blocked = agent.handoff.kind === "blocked";
      const status: MessageStatus = blocked
        ? task?.status === "blocked"
          ? { state: "queued", text: "Waiting for your answer" }
          : { state: "acted", text: "Answered" }
        : task?.mergeSha
          ? { state: "acted", text: "Merged" }
          : { state: "info", text: "Handed off" };
      push({
        id: `handoff:${id}`,
        seq: agent.flows.returned,
        ts: agent.finishedAt ?? agent.spawnedAt,
        kind: "handoff",
        from: id,
        to: [parent],
        subject: blocked ? "Blocked" : undefined,
        body: agent.handoff.content,
        status,
        conversation: conversationKey(state, id, parent),
        ref: { type: "agent", agentId: id },
      });
    }
  }

  for (const plan of state.plans) {
    const parts = [plan.added.length > 0 ? `${plural(plan.added.length, "task")} added` : "", plan.cancelled.length > 0 ? `${plan.cancelled.length} cancelled` : "", plan.goalComplete ? "goal complete" : ""].filter(Boolean);
    push({
      id: `plan:${plan.revision}`,
      seq: plan.seq,
      ts: plan.ts,
      kind: "plan",
      from: plan.agentId,
      to: [ORCHESTRATOR_ID],
      subject: `Plan revision ${plan.revision}`,
      body: plan.summary,
      status: { state: "info", text: parts.length > 0 ? capitalize(parts.join(", ")) : "No changes" },
      conversation: conversationKey(state, plan.agentId, ORCHESTRATOR_ID),
      ref: { type: "plan", revision: plan.revision },
    });
  }

  for (const notice of state.continuations ?? []) {
    push({
      id: `continuation:${notice.seq}`,
      seq: notice.seq,
      ts: notice.ts,
      kind: "system",
      from: ORCHESTRATOR_ID,
      to: [notice.agentId],
      subject: "Session resumed",
      body: notice.message,
      status: { state: "delivered", text: "Delivered" },
      conversation: conversationKey(state, ORCHESTRATOR_ID, notice.agentId),
      ref: { type: "none" },
    });
  }

  for (const entry of state.memory) {
    if (entry.kind !== "decision" || entry.agentId === USER_ID) continue;
    push({
      id: `memory:${entry.seq}`,
      seq: entry.seq,
      ts: entry.ts,
      kind: "decision",
      from: entry.agentId,
      to: [MEMORY],
      body: stripProvenance(entry.text),
      status: { state: "info", text: "Shared" },
      conversation: `memory|${participantKey(state, entry.agentId)}`,
      ref: { type: "none" },
    });
  }

  for (const question of state.questions) {
    const answered = question.answerId !== undefined;
    push({
      id: `question:${question.ref}`,
      seq: question.seq,
      ts: question.ts,
      kind: "question",
      from: question.agentId,
      to: [YOU],
      body: question.ask.question,
      status: answered ? { state: "acted", text: "Answered" } : question.defaultTaken ? { state: "acted", text: "Default taken" } : { state: "queued", text: "Waiting for you" },
      conversation: conversationKey(state, question.agentId, YOU),
      ref: { type: "question", ref: question.ref },
    });
  }

  for (const answer of state.answers) {
    const question = answer.questionRef ? state.questions.find((item) => item.ref === answer.questionRef) : undefined;
    const target = question?.agentId ?? (answer.taskId ? state.tasks[answer.taskId]?.agentIds.at(-1) : undefined) ?? PLANNER;
    const action = answer.action === "requeue" ? "Task requeued" : answer.action === "cancel" ? "Task cancelled" : "Noted for the planner";
    push({
      id: `answer:${answer.answerId}`,
      seq: answer.seq,
      ts: answer.ts,
      kind: "answer",
      from: YOU,
      to: [target],
      body: answer.text,
      status: { state: "acted", text: question ? "Recorded" : action },
      conversation: conversationKey(state, YOU, target),
      ref: { type: "answer", answerId: answer.answerId },
    });
  }

  // A plan revision and the forwards it sent share a seq; the plan comes first.
  items.sort((a, b) => a.seq - b.seq || (a.kind === "plan" ? -1 : b.kind === "plan" ? 1 : 0));
  return indexFeed(state, items);
}

function indexFeed(state: RunState, items: MessageItem[]): MessageFeed {
  const byId = new Map(items.map((item) => [item.id, item]));
  const byAgent = new Map<string, string[]>();
  for (const item of items) {
    for (const id of new Set([item.from, ...item.to, ...item.agents, ...(item.folded ?? [])])) {
      if (!state.agents[id]) continue;
      const list = byAgent.get(id) ?? [];
      list.push(item.id);
      byAgent.set(id, list);
    }
  }
  return { items, byId, byAgent };
}

/**
 * Whether a message stays on the board while `hidden` (abandoned attempts) are hidden. Mail an
 * abandoned attempt sent stays if anyone still shown received it; mail it was sent stays only if it
 * read it. Briefs, handoffs, steers and notices to or from it go with it. Decisions it shared (still
 * in memory) and questions for you stay.
 */
export function shownWithout(item: MessageItem, hidden: ReadonlySet<string>): boolean {
  const fromHidden = hidden.has(item.from);
  const hiddenTo = item.to.filter((id) => hidden.has(id));
  if (!fromHidden && hiddenTo.length === 0) return true;
  if (item.kind === "decision" || item.kind === "question") return true;
  if (item.ref.type !== "coordination") return false;
  if (fromHidden) return item.to.some((id) => !hidden.has(id));
  if (item.broadcast) return true;
  const { message } = item.ref;
  return hiddenTo.some((id) => message.readBy[id] !== undefined);
}

/** The feed without abandoned attempts' messages; the same feed when nothing is hidden. */
export function hideMessagesOf(state: RunState, feed: MessageFeed, hidden: ReadonlySet<string>): MessageFeed {
  if (hidden.size === 0) return feed;
  const items = feed.items.filter((item) => shownWithout(item, hidden));
  return items.length === feed.items.length ? feed : indexFeed(state, items);
}

/**
 * The feed with folded earlier attempts' messages moved into the thread of the attempt that continued
 * them; each moved message names the attempts it came from. The same feed when nothing is folded.
 */
export function foldMessagesOf(state: RunState, feed: MessageFeed, folded: ReadonlyMap<string, string>): MessageFeed {
  if (folded.size === 0) return feed;
  let changed = false;
  const items = feed.items.map((item) => {
    const moved = [item.from, ...item.to, ...item.agents].filter((id) => folded.has(id));
    if (moved.length === 0) return item;
    changed = true;
    const as = (id: string): string => folded.get(id) ?? id;
    const from = as(item.from);
    const to = [...new Set(item.to.map(as))];
    const [first = "", second = ""] = item.conversation.split("|");
    const conversation = first === "broadcast" || first === "memory" ? `${first}|${as(second)}` : conversationKey(state, as(first), as(second));
    return { ...item, from, to, agents: [...new Set(item.agents.map(as))], conversation, folded: [...new Set(moved)] };
  });
  return changed ? indexFeed(state, items) : feed;
}

/** "attempt 1, interrupted": which earlier attempt of its task an agent was. */
export function attemptLabel(state: RunState, agentId: string): string {
  const agent = state.agents[agentId];
  const task = agent?.taskId ? state.tasks[agent.taskId] : undefined;
  const workers = task?.agentIds.filter((id) => state.agents[id]?.role === "worker") ?? [];
  const number = workers.indexOf(agentId) + 1;
  const name = number > 0 ? `attempt ${number}` : agentId;
  if (!agent) return name;
  return `${name}, ${attemptStatus(state, agent) === "superseded" ? "superseded" : agentStatusText(agent).text.toLowerCase()}`;
}

/** A string field from JSON that may have been cut off mid-way, as tool input in transcripts is. */
function jsonField(text: string, field: string): string {
  const match = new RegExp(`"${field}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)`).exec(text);
  if (!match?.[1]) return "";
  try {
    return JSON.parse(`"${match[1].replace(/\\$/, "")}"`) as string;
  } catch {
    return match[1];
  }
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One sentence saying who sent what to whom, e.g. "Plan revision 2 forwarded your feedback to Build the API". */
export function messageSentence(state: RunState, item: MessageItem): string {
  const from = participantName(state, item.from);
  const to = item.broadcast ? `everyone (${item.to.length})` : item.to.map((id) => participantName(state, id)).join(", ");
  if (item.ref.type === "rejected") return item.to[0] === EVERYONE ? `${from} tried to broadcast` : `${from} tried to message ${to}`;
  switch (item.kind) {
    case "brief":
      return `${from} sent ${to} its ${item.subject === "Planning brief" ? "planning brief" : "task brief"}`;
    case "handoff":
      return item.subject === "Blocked" ? `${from} stopped, blocked, and asked for an answer` : `${from} handed off its work to ${to}`;
    case "plan":
      return `The planner returned ${item.subject?.toLowerCase() ?? "a plan"}`;
    case "result":
      return `Orchestrator told ${to} how its managed agent ended`;
    case "broadcast":
      return `${from} broadcast to ${to}`;
    case "report":
      return `${from} wrote to the orchestrator`;
    case "reply":
      return `${from} replied to ${to}`;
    case "steer":
      return `You messaged ${to}`;
    case "feedback":
      return "You sent feedback to the planner";
    case "request":
      return "You asked the planner for a task";
    case "answer":
      return `You answered ${to}`;
    case "forward":
      return `${from} forwarded your feedback to ${to}`;
    case "system":
      return `Octoswarm notified ${to}`;
    case "decision":
      return `${from} recorded a decision in shared memory`;
    case "question":
      return `${from} left a decision for you`;
    default:
      return `${from} messaged ${to}`;
  }
}

export type StepTone = "done" | "pending" | "failed" | "neutral";

/** One thing that happened to a message after it was sent. */
export interface MessageStep {
  text: string;
  ts?: string;
  seq?: number;
  tone: StepTone;
  /** A related message to open, such as the reply. */
  messageId?: string;
  /** A related agent to select. */
  agentId?: string;
}

const METHOD_TEXT: Record<string, string> = {
  hook: "after its next tool call",
  "hook-subagent": "to the subagent after a tool call",
  "via-parent": "through its parent",
  resume: "by resuming its session",
  interrupt: "by interrupting its turn",
  brief: "in its next brief",
};

const RESOLVED_TEXT: Record<string, string> = { task: "the agent on that task", title: "the agent on the task with that title", alias: "", agent: "" };

/** `To "acceptance-engine" (agent acceptance-engine-a2, the agent on that task)` when the sender wrote a task or alias. */
export function addressedText(message: CoordinationMessage): string {
  if (!message.addressedAs) return "";
  const target = message.delivery === "direct" ? `agent ${message.to}` : message.to === ORCHESTRATOR_ID ? "the planner" : message.to;
  const how = RESOLVED_TEXT[message.resolvedVia ?? ""] ?? "";
  return `To \u201c${message.addressedAs}\u201d (${target}${how ? `, ${how}` : ""})`;
}

/** What happened to a message, in order. Computed on demand for the message being looked at. */
export function messageSteps(state: RunState, item: MessageItem): MessageStep[] {
  const steps: MessageStep[] = [];
  const name = (id: string): string => participantName(state, id);
  const ref = item.ref;
  if (ref.type === "rejected") {
    steps.push({ text: `Not sent: ${ref.reason}`, ts: item.ts, seq: item.seq, tone: "failed" });
    return steps;
  }
  steps.push({ text: item.kind === "brief" ? `Sent when ${name(item.to[0] ?? "")} started` : "Sent", ts: item.ts, seq: item.seq, tone: "done" });
  if (ref.type === "coordination") {
    const { message, reply, answers } = ref;
    if (answers) steps.unshift({ text: `In reply to \u201c${answers.subject}\u201d`, ts: answers.ts, seq: answers.seq, tone: "neutral", messageId: answers.id });
    const addressed = addressedText(message);
    if (addressed) steps.push({ text: addressed, tone: "neutral", agentId: message.delivery === "direct" ? message.to : undefined });
    for (const recipient of recipientsOf(message)) {
      const read = message.readBy[recipient];
      if (recipient === ORCHESTRATOR_ID) {
        const handled = message.handled;
        const plan = handled ? state.plans.find((item) => item.revision === handled.revision) : undefined;
        if (handled || read) {
          const after = read ? afterText(message.ts, read.ts) : plan ? afterText(message.ts, plan.ts) : "";
          steps.push({ text: `Read by ${handled ? name(handled.agentId) : "the planner"}${after ? ` after ${after}` : ""}`, ts: read?.ts ?? plan?.ts, seq: read?.seq ?? plan?.seq, tone: "done", agentId: handled?.agentId });
          if (plan) {
            const parts = [plan.added.length > 0 ? `added ${plural(plan.added.length, "task")}` : "", plan.cancelled.length > 0 ? `cancelled ${plan.cancelled.length}` : "", (plan.forwards?.length ?? 0) > 0 ? `messaged ${plural(plan.forwards?.length ?? 0, "agent")}` : ""].filter(Boolean);
            steps.push({ text: `Plan revision ${plan.revision}: ${parts.length > 0 ? parts.join(", ") : "no plan changes"}`, ts: plan.ts, seq: plan.seq, tone: "done", agentId: plan.agentId });
          }
        } else {
          steps.push({ text: state.status === "running" ? "Waiting for the next planner pass" : "The run ended before a planner pass read it", tone: state.status === "running" ? "pending" : "failed" });
        }
        continue;
      }
      const agent = state.agents[recipient];
      if (read) {
        const after = afterText(message.ts, read.ts);
        const by = read.reader && read.reader !== recipient ? ` (read by ${name(read.reader)})` : "";
        steps.push({ text: `${name(recipient)} read it${after ? ` after ${after}` : ""}${by}`, ts: read.ts, seq: read.seq, tone: "done", agentId: recipient });
      } else if (!running(agent)) {
        steps.push({ text: `${name(recipient)} never read it${agent?.finishedAt ? "; it finished first" : ""}`, ts: agent?.finishedAt, tone: "failed", agentId: recipient });
      } else {
        steps.push({ text: `Waiting in ${name(recipient)}\u2019s inbox`, tone: "pending", agentId: recipient });
      }
    }
    if (reply) steps.push({ text: `${name(reply.from)} replied: \u201c${reply.subject}\u201d`, ts: reply.ts, seq: reply.seq, tone: "done", messageId: reply.id });
    return steps;
  }
  if (ref.type === "steer") {
    const { steer } = ref;
    if (steer.inReplyTo?.length) {
      for (const id of steer.inReplyTo) {
        const original = state.steers.find((item) => item.steerId === id);
        if (original) steps.unshift({ text: `In reply to your feedback: \u201c${previewOf(original.text, 90)}\u201d`, ts: original.ts, seq: original.seq, tone: "neutral", messageId: id });
      }
    }
    if (steer.agentId === PLANNER) {
      if (steer.handled) {
        const plan = state.plans.find((item) => item.revision === steer.handled?.revision);
        steps.push({ text: `Read by ${name(steer.handled.agentId)}`, ts: plan?.ts, seq: plan?.seq, tone: "done", agentId: steer.handled.agentId });
        for (const id of steer.handled.forwards) {
          const forward = state.steers.find((item) => item.steerId === id);
          if (forward) steps.push({ text: `Forwarded to ${name(forward.agentId)}`, ts: forward.ts, seq: forward.seq, tone: "done", messageId: id, agentId: forward.agentId });
        }
      } else if (steer.status === "dropped") {
        steps.push({ text: `Not read${steer.dropReason ? `: ${steer.dropReason}` : ""}`, tone: "failed" });
      } else if (steer.status === "queued") {
        steps.push({ text: "Waiting for the next planner pass", tone: "pending" });
      }
      for (const taskId of steer.tasks ?? []) {
        const task = state.tasks[taskId];
        steps.push({ text: `Task created: ${task?.spec.title ?? taskId}`, ts: task?.createdAt, tone: "done", agentId: task?.agentIds.at(-1) });
      }
      return steps;
    }
    const target = name(steer.agentId);
    if (steer.status === "queued") steps.push({ text: steer.interrupt ? `Waiting to interrupt ${target}` : `Waiting for ${target}\u2019s next tool call`, tone: "pending", agentId: steer.agentId });
    if (steer.deliveredAt) {
      const via = steer.deliveredTo && steer.deliveredTo !== steer.agentId ? ` to ${name(steer.deliveredTo)}` : "";
      steps.push({ text: `Delivered${via} ${steer.method ? (METHOD_TEXT[steer.method] ?? steer.method) : ""}`.trim(), ts: steer.deliveredAt, tone: "done", agentId: steer.deliveredTo ?? steer.agentId });
    }
    if (steer.acknowledgedAt) steps.push({ text: `${name(steer.deliveredTo ?? steer.agentId)} responded`, ts: steer.acknowledgedAt, tone: "done", agentId: steer.deliveredTo ?? steer.agentId });
    if (steer.status === "dropped") steps.push({ text: `Not delivered${steer.dropReason ? `: ${steer.dropReason}` : ""}`, tone: "failed" });
    return steps;
  }
  if (ref.type === "agent") {
    const agent = state.agents[ref.agentId];
    if (!agent) return steps;
    if (item.kind === "brief") {
      if (agent.finishedAt) steps.push({ text: `${agent.title} ${agentStatusText(agent).text.toLowerCase()} after ${formatDuration(Date.parse(agent.finishedAt) - Date.parse(agent.spawnedAt))}`, ts: agent.finishedAt, tone: agent.status === "done" ? "done" : "failed", agentId: agent.id });
      else steps.push({ text: `${agent.title} is working on it`, tone: "pending", agentId: agent.id });
      const handoff = `handoff:${agent.id}`;
      if (agent.handoff) steps.push({ text: "It returned a handoff", tone: "neutral", messageId: handoff });
      return steps;
    }
    const task = agent.taskId ? state.tasks[agent.taskId] : undefined;
    if (task?.mergeSha) steps.push({ text: `Merged as ${task.mergeSha.slice(0, 7)}`, tone: "done" });
    else if (task) steps.push({ text: `Task ${task.status}`, tone: task.status === "failed" ? "failed" : "neutral" });
    return steps;
  }
  if (ref.type === "plan") {
    const plan = state.plans.find((entry) => entry.revision === ref.revision);
    if (!plan) return steps;
    if (plan.trigger) steps.unshift({ text: `Asked because: ${previewOf(plan.trigger, 140)}`, tone: "neutral" });
    for (const id of plan.forwards ?? []) {
      const forward = state.steers.find((entry) => entry.steerId === id);
      if (forward) steps.push({ text: `Forwarded your feedback to ${name(forward.agentId)}`, ts: forward.ts, tone: "done", messageId: id });
    }
    return steps;
  }
  if (ref.type === "question") {
    const question = state.questions.find((entry) => entry.ref === ref.ref);
    const answer = question?.answerId ? state.answers.find((entry) => entry.answerId === question.answerId) : undefined;
    if (answer) steps.push({ text: `You answered: \u201c${previewOf(answer.text, 90)}\u201d`, ts: answer.ts, tone: "done", messageId: `answer:${answer.answerId}` });
    else if (question?.defaultTaken) steps.push({ text: `The planner took the default${question.defaultTaken.option ? ` (${question.defaultTaken.option})` : ""}`, ts: question.defaultTaken.ts, tone: "done" });
    else steps.push({ text: "Waiting for your answer", tone: "pending" });
  }
  return steps;
}

export interface Conversation {
  key: string;
  /** The two participants, or the broadcaster for broadcasts. */
  participants: string[];
  broadcast: boolean;
  count: number;
  /** Messages still waiting on someone: unread, queued. */
  open: number;
  lastSeq: number;
  lastTs: string;
}

/** Conversations among `items`, most recently active first. */
export function conversationsOf(items: readonly MessageItem[]): Conversation[] {
  const map = new Map<string, Conversation>();
  for (const item of items) {
    let conversation = map.get(item.conversation);
    if (!conversation) {
      const [kind, rest] = item.conversation.startsWith("broadcast|") ? ["broadcast", item.conversation.slice("broadcast|".length)] : ["pair", item.conversation];
      conversation = { key: item.conversation, participants: kind === "broadcast" ? [rest, EVERYONE] : rest.split("|"), broadcast: kind === "broadcast", count: 0, open: 0, lastSeq: 0, lastTs: item.ts };
      map.set(item.conversation, conversation);
    }
    conversation.count++;
    if (item.status.state === "unread" || item.status.state === "queued") conversation.open++;
    conversation.lastSeq = Math.max(conversation.lastSeq, item.seq);
    conversation.lastTs = item.ts;
  }
  return [...map.values()].sort((a, b) => b.lastSeq - a.lastSeq);
}

export interface FeedFilter {
  families: ReadonlySet<MessageFamily>;
  /** Only messages to or from this agent. */
  agentId?: string;
  conversation?: string;
  text?: string;
}

export function filterFeed(state: RunState, feed: MessageFeed, filter: FeedFilter): MessageItem[] {
  const text = filter.text?.trim().toLowerCase();
  const allowed = filter.agentId ? new Set(feed.byAgent.get(filter.agentId) ?? []) : undefined;
  return feed.items.filter((item) => {
    if (!filter.families.has(item.family)) return false;
    if (allowed && !allowed.has(item.id)) return false;
    if (filter.conversation && item.conversation !== filter.conversation) return false;
    if (text) {
      const haystack = `${item.subject ?? ""}\n${item.body}\n${participantName(state, item.from)}\n${item.to.map((id) => participantName(state, id)).join(" ")}\n${KINDS[item.kind].label}`.toLowerCase();
      if (!haystack.includes(text)) return false;
    }
    return true;
  });
}

/** Messages between two graph nodes, either way, oldest first. */
export function messagesBetween(state: RunState, feed: MessageFeed, a: string, b: string): MessageItem[] {
  const key = conversationKey(state, a, b);
  const ids = new Set(feed.byAgent.get(a) ?? []);
  return feed.items.filter((item) => {
    if (!ids.has(item.id) || item.family === "work" || item.family === "memory") return false;
    if (item.broadcast) return (item.from === a && item.to.includes(b)) || (item.from === b && item.to.includes(a));
    return item.conversation === key;
  });
}
