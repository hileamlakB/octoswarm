import { useState } from "react";
import type { HumanMessage } from "../../../src/human/messages";
import type { RunState } from "../../../src/state/run-state";
import { relativeTime } from "../lib/format";
import type { HumanInbox, NotifyPermission } from "../lib/humanInbox";
import { KIND_LABELS, inboxList, kindCounts, messageAuthor, type InboxFilter } from "../lib/humanMessages";
import { Markdown } from "./Markdown";
import { EmptyState } from "./primitives";

interface InboxViewProps {
  state: RunState;
  nowMs: number;
  inbox: HumanInbox;
  notifications?: { permission: NotifyPermission; request: () => void };
  onSelectAgent?: (agentId: string) => void;
  onSelectTask?: (taskId: string) => void;
  /** Opens the Requests view (from a request notice). */
  onOpenRequests?: () => void;
}

/** Messages agents sent the human with `message_human`, newest first. */
export function InboxView({ state, nowMs, inbox, notifications, onSelectAgent, onSelectTask, onOpenRequests }: InboxViewProps) {
  const messages = state.humanMessages ?? [];
  const current = messages.filter((message) => !message.supersededBy);
  const [filter, setFilter] = useState<InboxFilter>("all");
  const [unreadOnly, setUnreadOnly] = useState(false);
  const [error, setError] = useState<string>();
  const shown = inboxList(messages, { filter, unreadOnly, pending: inbox.pending });
  const ack = (ids: readonly string[] | "all"): void => {
    setError(undefined);
    inbox.ack(ids).catch((failure: Error) => setError(failure.message));
  };
  return (
    <div className="inbox-view">
      <div className="inbox-toolbar">
        <div className="segmented" role="group" aria-label="Kind">
          <button type="button" className={filter === "all" ? "is-on" : ""} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            All <span className="inbox-count">{current.length}</span>
          </button>
          {kindCounts(messages).map(({ kind, count }) => (
            <button key={kind} type="button" className={filter === kind ? "is-on" : ""} aria-pressed={filter === kind} onClick={() => setFilter(kind)}>
              {KIND_LABELS[kind].many} <span className="inbox-count">{count}</span>
            </button>
          ))}
        </div>
        <label className="inbox-unread-toggle">
          <input type="checkbox" checked={unreadOnly} onChange={(event) => setUnreadOnly(event.target.checked)} />
          Unread only
        </label>
        <span className="inbox-toolbar-gap" />
        {notifications && notifications.permission === "default" && (
          <button type="button" className="button is-quiet" onClick={notifications.request}>
            Enable desktop notifications
          </button>
        )}
        {notifications?.permission === "denied" && <span className="inbox-hint">Desktop notifications are blocked for this site in the browser.</span>}
        {inbox.unread > 0 && !inbox.disabled && (
          <button type="button" className="button" onClick={() => ack("all")}>
            Mark all read
          </button>
        )}
      </div>
      {error && <p className="inbox-error">{error}</p>}
      {messages.length === 0 ? (
        <EmptyState compact title="No messages from agents yet.">
          Agents post here with <code>message_human</code> when they have a finding, a direction, a handoff only a human can do, a question or an alert.
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState compact title={unreadOnly ? "Nothing unread." : "No messages of this kind."} />
      ) : (
        <ul className="inbox-list">
          {shown.map((message) => (
            <li key={message.id}>
              <InboxItem message={message} unread={!message.readAt && !inbox.pending.has(message.id)} nowMs={nowMs} canAck={!inbox.disabled} onAck={() => ack([message.id])} onSelectAgent={onSelectAgent} onSelectTask={onSelectTask} onOpenRequests={onOpenRequests} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function InboxItem({
  message,
  unread,
  nowMs,
  canAck,
  onAck,
  onSelectAgent,
  onSelectTask,
  onOpenRequests,
}: {
  message: HumanMessage;
  unread: boolean;
  nowMs: number;
  canAck: boolean;
  onAck: () => void;
  onSelectAgent?: (agentId: string) => void;
  onSelectTask?: (taskId: string) => void;
  onOpenRequests?: () => void;
}) {
  const strong = message.importance === "high" || message.importance === "urgent";
  return (
    <article className={`inbox-item is-${message.kind} is-${message.importance}${unread ? " is-unread" : ""}`} aria-label={message.title}>
      <header className="inbox-item-head">
        {unread && <span className="inbox-dot" aria-label="Unread" />}
        <span className="inbox-kind">{KIND_LABELS[message.kind].one}</span>
        {strong && <span className="inbox-importance">{message.importance}</span>}
        <h3 className="inbox-title">{message.title}</h3>
        <time className="inbox-time" dateTime={message.ts} title={message.ts}>
          {relativeTime(message.ts, nowMs)}
        </time>
      </header>
      <div className="inbox-body">
        <Markdown text={message.body} chat />
      </div>
      {message.links.length > 0 && (
        <ul className="inbox-links">
          {message.links.map((link) => (
            <li key={link}>
              {/^https?:\/\//.test(link) ? (
                <a href={link} target="_blank" rel="noreferrer noopener">
                  {link}
                </a>
              ) : (
                <code>{link}</code>
              )}
            </li>
          ))}
        </ul>
      )}
      <footer className="inbox-meta">
        <span className="inbox-id">{message.id}</span>
        <MessageAuthor message={message} onSelectAgent={onSelectAgent} onSelectTask={onSelectTask} />
        {message.supersedes && message.supersedes.length > 0 && <span className="inbox-replaces">updated (replaces {message.supersedes.join(", ")})</span>}
        <span className="inbox-toolbar-gap" />
        {message.requestId && onOpenRequests && (
          <button type="button" className="button is-quiet" onClick={onOpenRequests}>
            Open in Requests
          </button>
        )}
        {unread ? (
          canAck && (
            <button type="button" className="button is-quiet" onClick={onAck}>
              Mark read
            </button>
          )
        ) : (
          <span className="inbox-read">{message.readAt ? `Read ${relativeTime(message.readAt, nowMs)}` : "Read"}</span>
        )}
      </footer>
    </article>
  );
}

function MessageAuthor({ message, onSelectAgent, onSelectTask }: { message: HumanMessage; onSelectAgent?: (agentId: string) => void; onSelectTask?: (taskId: string) => void }) {
  const author = messageAuthor(message);
  const agent = (label: string) =>
    onSelectAgent ? (
      <button type="button" className="button-link" onClick={() => onSelectAgent(author.agentId)}>
        {label}
      </button>
    ) : (
      label
    );
  const task = (taskId: string) =>
    onSelectTask ? (
      <button type="button" className="button-link" onClick={() => onSelectTask(taskId)}>
        {taskId}
      </button>
    ) : (
      taskId
    );
  if (author.taskId && author.attempt) {
    return (
      <span>
        from task {task(author.taskId)} ({agent(`attempt ${author.attempt.slice(1)}`)})
      </span>
    );
  }
  return (
    <span>
      from {agent(author.agentId)}
      {author.taskId && <> on task {task(author.taskId)}</>}
    </span>
  );
}
