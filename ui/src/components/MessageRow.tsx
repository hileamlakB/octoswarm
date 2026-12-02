import { useState } from "react";
import type { RunState } from "../../../src/state/run-state";
import { KINDS, attemptLabel, messageSentence, messageSteps, participantName, previewOf, type MessageItem } from "../lib/messages";
import { timeOfDay } from "../lib/format";
import { Markdown } from "./Markdown";

/** Bodies longer than this start clamped. */
const LONG_BODY = 1400;

export interface MessageActions {
  /** Open a related message, such as the reply. */
  onOpen: (messageId: string) => void;
  onSelectAgent: (agentId: string) => void;
  onShowOnGraph?: (item: MessageItem) => void;
  onReplay?: (item: MessageItem) => void;
}

/** "Build the web UI → Build the items API"; a broadcast names how many it reached. */
export function routeText(state: RunState, item: MessageItem): string {
  const from = participantName(state, item.from);
  const to = item.broadcast ? `Everyone (${item.to.length})` : item.to.map((id) => participantName(state, id)).join(", ");
  return `${from} \u2192 ${to}`;
}

/**
 * One message as a single line: when, who to whom, what kind, the subject, and how far it got.
 * Expanding it shows the full text and what happened to it.
 */
export function MessageRow({
  state,
  item,
  open,
  onToggle,
  actions,
  perspective,
}: {
  state: RunState;
  item: MessageItem;
  open: boolean;
  onToggle: () => void;
  actions: MessageActions;
  /** In an agent's panel: name only the other side ("To Planner", "From You"). */
  perspective?: string;
}) {
  const kind = KINDS[item.kind];
  const route = perspective ? perspectiveText(state, item, perspective) : routeText(state, item);
  const preview = item.subject ?? previewOf(item.body);
  return (
    <li className={`msg fam-${item.family}${open ? " is-open" : ""}`} data-message-id={item.id}>
      <button type="button" className="msg-line" aria-expanded={open} onClick={onToggle}>
        <time className="msg-time" dateTime={item.ts}>
          {timeOfDay(item.ts)}
        </time>
        <span className="msg-route" title={routeText(state, item)}>
          {perspective ? (
            <span className="msg-name">{route}</span>
          ) : (
            <>
              <span className="msg-name">{participantName(state, item.from)}</span>
              <span className="msg-arrow" aria-label="to">
                {"\u2192"}
              </span>
              <span className="msg-name">{item.broadcast ? `Everyone (${item.to.length})` : item.to.map((id) => participantName(state, id)).join(", ")}</span>
            </>
          )}
        </span>
        <span className="msg-kind">{kind.label}</span>
        <span className="msg-preview" title={preview}>
          {item.folded && (
            <span className="msg-attempt" title="From an earlier attempt">
              {item.folded.map((id) => attemptLabel(state, id)).join("; ")}
            </span>
          )}
          {preview || <span className="quiet">No text</span>}
        </span>
        <span className={`msg-status is-${item.status.state}`}>{item.status.text}</span>
      </button>
      {open && <MessageDetail state={state} item={item} actions={actions} />}
    </li>
  );
}

function perspectiveText(state: RunState, item: MessageItem, agentId: string): string {
  if (item.from === agentId) {
    return item.broadcast ? `To everyone (${item.to.length})` : `To ${item.to.map((id) => participantName(state, id)).join(", ")}`;
  }
  return `From ${participantName(state, item.from)}`;
}

function MessageDetail({ state, item, actions }: { state: RunState; item: MessageItem; actions: MessageActions }) {
  const [full, setFull] = useState(false);
  const steps = messageSteps(state, item);
  const long = item.body.length > LONG_BODY;
  const people = [item.from, ...item.to, ...(item.folded ?? [])].filter((id, index, list) => list.indexOf(id) === index);
  return (
    <div className="msg-detail">
      <p className="msg-sentence">{messageSentence(state, item)}</p>
      <p className="msg-people">
        {people.map((id) =>
          state.agents[id] ? (
            <button key={id} type="button" className="link" onClick={() => actions.onSelectAgent(id)}>
              {participantName(state, id)}
              {item.folded?.includes(id) ? ` (${attemptLabel(state, id)})` : ""}
            </button>
          ) : null,
        )}
      </p>
      {item.subject && <p className="msg-subject">{item.subject}</p>}
      {item.body ? (
        <div className={`msg-body${long && !full ? " is-clamped" : ""}`}>
          <Markdown text={item.body} chat={item.family !== "work"} />
        </div>
      ) : (
        item.ref.type === "rejected" && <p className="quiet msg-body">The message was refused, so its text was not recorded.</p>
      )}
      {long && (
        <button type="button" className="text-button" onClick={() => setFull(!full)}>
          {full ? "Show less" : "Show all"}
        </button>
      )}
      <ol className="msg-steps" aria-label="What happened">
        {steps.map((step, index) => (
          <li key={index} className={`msg-step is-${step.tone}`}>
            <time>{step.ts ? timeOfDay(step.ts) : ""}</time>
            {step.messageId ? (
              <button type="button" className="link" onClick={() => actions.onOpen(step.messageId ?? "")}>
                {step.text}
              </button>
            ) : step.agentId && state.agents[step.agentId] ? (
              <button type="button" className="link" onClick={() => actions.onSelectAgent(step.agentId ?? "")}>
                {step.text}
              </button>
            ) : (
              <span>{step.text}</span>
            )}
          </li>
        ))}
      </ol>
      {(actions.onShowOnGraph || actions.onReplay) && (
        <div className="msg-actions">
          {actions.onShowOnGraph && item.agents.length > 0 && (
            <button type="button" className="text-button" onClick={() => actions.onShowOnGraph?.(item)}>
              Show on graph
            </button>
          )}
          {actions.onReplay && (
            <button type="button" className="text-button" onClick={() => actions.onReplay?.(item)}>
              Replay from here
            </button>
          )}
        </div>
      )}
    </div>
  );
}
