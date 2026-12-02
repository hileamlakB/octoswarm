import { useEffect, useMemo, useRef, useState } from "react";
import type { RunState } from "../../../src/state/run-state";
import { FAMILIES, conversationsOf, filterFeed, participantName, type Conversation, type MessageFamily, type MessageFeed, type MessageItem } from "../lib/messages";
import { plural } from "../lib/format";
import { MessageRow, type MessageActions } from "./MessageRow";
import { EmptyState, Stat, StatLine } from "./primitives";

/** Where another view asked the Messages view to go. `nonce` makes a repeat of the same request count. */
export interface MessageTarget {
  messageId?: string;
  conversation?: string;
  agentId?: string;
  nonce: number;
}

interface MessagesViewProps {
  state: RunState;
  feed: MessageFeed;
  target?: MessageTarget;
  onSelectAgent: (agentId: string) => void;
  onShowOnGraph: (item: MessageItem) => void;
  onReplay?: (item: MessageItem) => void;
}

const PAGE = 200;
const CONVERSATION_PAGE = 80;

const DEFAULT_FAMILIES = new Set(FAMILIES.filter((family) => family.defaultOn).map((family) => family.id));

export function conversationTitle(state: RunState, conversation: Pick<Conversation, "participants" | "broadcast">): string {
  const [a = "", b = ""] = conversation.participants;
  if (conversation.broadcast) return `${participantName(state, a)} \u2192 Everyone`;
  return `${participantName(state, a)} \u2194 ${participantName(state, b)}`;
}

/**
 * Every message in the run in one place: what was sent, by whom, to whom, and what came of it.
 * Read state comes from the event log only; looking at a message never marks it read.
 */
export function MessagesView({ state, feed, target, onSelectAgent, onShowOnGraph, onReplay }: MessagesViewProps) {
  const [families, setFamilies] = useState<ReadonlySet<MessageFamily>>(DEFAULT_FAMILIES);
  const [agentId, setAgentId] = useState<string>();
  const [conversation, setConversation] = useState<string>();
  const [text, setText] = useState("");
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [limit, setLimit] = useState(PAGE);
  const [conversationLimit, setConversationLimit] = useState(CONVERSATION_PAGE);
  const list = useRef<HTMLDivElement>(null);
  const scrollTo = useRef<string>(undefined);

  useEffect(() => {
    if (!target) return;
    const item = target.messageId ? feed.byId.get(target.messageId) : undefined;
    if (item && !families.has(item.family)) setFamilies(new Set([...families, item.family]));
    setAgentId(target.agentId);
    setConversation(target.conversation ?? (item && !target.agentId ? item.conversation : undefined));
    setText("");
    if (item) {
      setOpen((current) => new Set([...current, item.id]));
      scrollTo.current = item.id;
    }
  }, [target?.nonce]);

  // Families first, so the chip counts reflect the agent and search filters but not themselves.
  const scoped = useMemo(() => filterFeed(state, feed, { families: new Set(FAMILIES.map((family) => family.id)), agentId, text }), [feed, agentId, text]);
  const familyCounts = useMemo(() => {
    const counts = new Map<MessageFamily, number>();
    for (const item of scoped) counts.set(item.family, (counts.get(item.family) ?? 0) + 1);
    return counts;
  }, [scoped]);
  const shown = useMemo(() => scoped.filter((item) => families.has(item.family)), [scoped, families]);
  const conversations = useMemo(() => conversationsOf(shown), [shown]);
  const current = conversation ? conversations.find((item) => item.key === conversation) : undefined;
  const visible = useMemo(() => {
    const items = conversation ? shown.filter((item) => item.conversation === conversation) : shown;
    // A conversation reads top to bottom; the full feed puts the latest first.
    return conversation ? items : [...items].reverse();
  }, [shown, conversation]);

  const wanted = scrollTo.current ? visible.findIndex((item) => item.id === scrollTo.current) : -1;
  const pageEnd = Math.max(limit, wanted + 1);
  useEffect(() => {
    if (!scrollTo.current) return;
    const id = scrollTo.current;
    scrollTo.current = undefined;
    requestAnimationFrame(() => list.current?.querySelector(`[data-message-id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "center" }));
  });
  useEffect(() => setLimit(PAGE), [conversation, agentId, families, text]);

  const actions: MessageActions = {
    onOpen: (id) => {
      const item = feed.byId.get(id);
      if (!item) return;
      if (!families.has(item.family)) setFamilies(new Set([...families, item.family]));
      if (conversation && item.conversation !== conversation) setConversation(item.conversation);
      setOpen((currentOpen) => new Set([...currentOpen, id]));
      scrollTo.current = id;
    },
    onSelectAgent,
    onShowOnGraph,
    onReplay,
  };

  if (feed.items.length === 0) {
    return <EmptyState title="No messages yet" />;
  }

  const toggleFamily = (id: MessageFamily): void => {
    const next = new Set(families);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setFamilies(next);
  };
  const toggleOpen = (id: string): void => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };
  const agents = [...feed.byAgent.keys()].filter((id) => state.agents[id]?.role !== "orchestrator").sort((a, b) => participantName(state, a).localeCompare(participantName(state, b)));
  const counts = { waiting: 0, failed: 0, missed: 0 };
  for (const item of visible) {
    if (item.status.state === "unread" || item.status.state === "queued") counts.waiting++;
    else if (item.status.state === "failed") counts.failed++;
    else if (item.status.state === "missed") counts.missed++;
  }

  return (
    <div className="memory-view messages-view">
      <nav className="memory-files conversations" aria-label="Conversations">
        <div className="nav-heading">Conversations</div>
        <button type="button" className={`memory-file${conversation ? "" : " is-active"}`} aria-current={conversation ? undefined : "true"} onClick={() => setConversation(undefined)}>
          <span className="memory-file-name">All messages</span>
          <span className="memory-file-count">{shown.length.toLocaleString()}</span>
        </button>
        {conversations.slice(0, conversationLimit).map((item) => (
          <button
            key={item.key}
            type="button"
            className={`memory-file conversation-item${item.key === conversation ? " is-active" : ""}`}
            aria-current={item.key === conversation ? "true" : undefined}
            title={conversationTitle(state, item)}
            onClick={() => setConversation(item.key)}
          >
            <span className="memory-file-name">{conversationTitle(state, item)}</span>
            <span className="memory-file-count">
              {item.open > 0 && <span className="conversation-open" title={`${item.open} waiting`} />}
              {item.count}
            </span>
          </button>
        ))}
        {conversations.length > conversationLimit && (
          <button type="button" className="text-button conversation-more" onClick={() => setConversationLimit(conversationLimit + CONVERSATION_PAGE)}>
            Show {Math.min(CONVERSATION_PAGE, conversations.length - conversationLimit)} more of {conversations.length.toLocaleString()}
          </button>
        )}
      </nav>
      <section className="messages-main">
        <div className="messages-filters">
          <div className="filter-group" role="group" aria-label="Message types">
            {FAMILIES.map((family) => (
              <button
                key={family.id}
                type="button"
                className={`filter-chip fam-${family.id}${families.has(family.id) ? " is-on" : ""}`}
                aria-pressed={families.has(family.id)}
                title={family.title}
                onClick={() => toggleFamily(family.id)}
              >
                <span className="fam-swatch" aria-hidden="true" />
                {family.label}
                <span className="filter-count">{(familyCounts.get(family.id) ?? 0).toLocaleString()}</span>
              </button>
            ))}
          </div>
          <input className="search-input messages-search" type="search" placeholder="Search messages" aria-label="Search messages" value={text} onChange={(event) => setText(event.target.value)} />
          <select className="field-input field-select messages-agent" aria-label="Agent" value={agentId ?? ""} onChange={(event) => setAgentId(event.target.value || undefined)}>
            <option value="">All agents</option>
            {agents.map((id) => (
              <option key={id} value={id}>
                {participantName(state, id)}
              </option>
            ))}
          </select>
        </div>
        <header className="messages-head">
          <h2>{current ? conversationTitle(state, current) : agentId ? `Messages to and from ${participantName(state, agentId)}` : "All messages"}</h2>
          <StatLine>
            <Stat value={plural(visible.length, "message")} />
            {counts.waiting > 0 && <Stat value={counts.waiting} label="waiting" />}
            {counts.missed > 0 && <Stat value={counts.missed} label="never read or delivered" />}
            {counts.failed > 0 && <Stat value={counts.failed} label="not sent" tone="failed" />}
            <Stat value={conversation ? "Oldest first" : "Newest first"} />
          </StatLine>
        </header>
        <div className="messages-list" ref={list}>
          {visible.length === 0 ? (
            <EmptyState compact title="No messages match these filters." />
          ) : (
            <ol className="msg-list">
              {visible.slice(0, pageEnd).map((item) => (
                <MessageRow key={item.id} state={state} item={item} open={open.has(item.id)} onToggle={() => toggleOpen(item.id)} actions={actions} />
              ))}
            </ol>
          )}
          {visible.length > pageEnd && (
            <button type="button" className="text-button messages-more" onClick={() => setLimit(pageEnd + PAGE)}>
              Show {Math.min(PAGE, visible.length - pageEnd)} more of {visible.length.toLocaleString()}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}
