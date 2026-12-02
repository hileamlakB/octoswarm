import { useState } from "react";
import type { ResourceRequest } from "../../../src/requests/requests";
import type { RunState } from "../../../src/state/run-state";
import { relativeTime } from "../lib/format";
import type { RequestActions } from "../lib/requestActions";
import { STATUS_LABELS, TYPE_LABELS, describeCheck, requestList, type RequestFilter } from "../lib/resourceRequests";
import { Markdown } from "./Markdown";
import { CopyButton, EmptyState } from "./primitives";

interface RequestsViewProps {
  state: RunState;
  nowMs: number;
  actions: RequestActions;
  onSelectAgent?: (agentId: string) => void;
  onSelectTask?: (taskId: string) => void;
}

/** Resources agents asked the human for with `request_resource`: open ones first. */
export function RequestsView({ state, nowMs, actions, onSelectAgent, onSelectTask }: RequestsViewProps) {
  const requests = state.resourceRequests ?? [];
  const [filter, setFilter] = useState<RequestFilter>("open");
  const [error, setError] = useState<string>();
  const shown = requestList(requests, filter);
  const settle = (request: ResourceRequest, action: "fulfill" | "decline"): void => {
    const note = window.prompt(action === "fulfill" ? `What did you do for ${request.id}? (Logged; never paste a secret here.)` : `Why decline ${request.id}? The planner goes on with the workaround.`);
    if (!note?.trim()) return;
    setError(undefined);
    actions.submit(request.id, action, note).catch((failure: Error) => setError(failure.message));
  };
  return (
    <div className="inbox-view requests-view">
      <div className="inbox-toolbar">
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" className={filter === "open" ? "is-on" : ""} aria-pressed={filter === "open"} onClick={() => setFilter("open")}>
            Open <span className="inbox-count">{actions.open}</span>
          </button>
          <button type="button" className={filter === "all" ? "is-on" : ""} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
            All <span className="inbox-count">{requests.length}</span>
          </button>
        </div>
        <span className="inbox-toolbar-gap" />
        <span className="inbox-hint">Secrets never go through the dashboard: install files with the command on each card.</span>
      </div>
      {error && <p className="inbox-error">{error}</p>}
      {requests.length === 0 ? (
        <EmptyState compact title="No resource requests.">
          Agents file one with <code>request_resource</code> when they need a credential, dataset access, compute, budget, a tool or an action only you can provide.
        </EmptyState>
      ) : shown.length === 0 ? (
        <EmptyState compact title="Nothing open." />
      ) : (
        <ul className="inbox-list">
          {shown.map((request) => (
            <li key={request.id}>
              <RequestCard request={request} nowMs={nowMs} pending={actions.pending.get(request.id)} canSettle={!actions.disabled} onSettle={(action) => settle(request, action)} onSelectAgent={onSelectAgent} onSelectTask={onSelectTask} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function RequestCard({
  request,
  nowMs,
  pending,
  canSettle,
  onSettle,
  onSelectAgent,
  onSelectTask,
}: {
  request: ResourceRequest;
  nowMs: number;
  pending?: "fulfill" | "decline";
  canSettle: boolean;
  onSettle: (action: "fulfill" | "decline") => void;
  onSelectAgent?: (agentId: string) => void;
  onSelectTask?: (taskId: string) => void;
}) {
  const open = request.status === "open" && !pending;
  const status = pending ? (pending === "fulfill" ? "Fulfilled (recording)" : "Declined (recording)") : STATUS_LABELS[request.status];
  return (
    <article className={`inbox-item request-item is-${request.status} is-${request.urgency === "blocking" ? "urgent" : request.urgency}${open ? " is-unread" : ""}`} aria-label={request.title}>
      <header className="inbox-item-head">
        <span className="inbox-kind">{TYPE_LABELS[request.type]}</span>
        {(request.urgency === "high" || request.urgency === "blocking") && <span className="inbox-importance">{request.urgency}</span>}
        <h3 className="inbox-title">{request.title}</h3>
        <span className={`request-status is-${pending ? "pending" : request.status}`}>{status}</span>
        <time className="inbox-time" dateTime={request.ts} title={request.ts}>
          {relativeTime(request.ts, nowMs)}
        </time>
      </header>
      <div className="inbox-body markdown">
        <Markdown text={request.why} chat />
      </div>
      <dl className="request-fields">
        <dt>Provide</dt>
        <dd>{request.provide}</dd>
        {request.dropPath && (
          <>
            <dt>Drop path</dt>
            <dd>
              <code>{request.dropPath}</code>
            </dd>
          </>
        )}
        {request.action && (
          <>
            <dt>Action</dt>
            <dd>{request.action}</dd>
          </>
        )}
        <dt>Meanwhile</dt>
        <dd>{request.workaround}</dd>
        {request.triedAlready && (
          <>
            <dt>Tried already</dt>
            <dd>{request.triedAlready}</dd>
          </>
        )}
        {request.unblocks.length > 0 && (
          <>
            <dt>Unblocks</dt>
            <dd>
              {request.unblocks.map((taskId, index) => (
                <span key={taskId}>
                  {index > 0 && ", "}
                  {onSelectTask ? (
                    <button type="button" className="button-link" onClick={() => onSelectTask(taskId)}>
                      {taskId}
                    </button>
                  ) : (
                    taskId
                  )}
                </span>
              ))}
            </dd>
          </>
        )}
        {request.satisfiedWhen.length > 0 && (
          <>
            <dt>Done when</dt>
            <dd>{request.satisfiedWhen.map(describeCheck).join("; or ")}</dd>
          </>
        )}
        {request.status !== "open" && (
          <>
            <dt>{STATUS_LABELS[request.status]}</dt>
            <dd>
              {request.resolvedAt ? relativeTime(request.resolvedAt, nowMs) : ""} via {request.via}
              {request.detail ? `: ${request.detail}` : ""}
              {request.note ? ` (note: ${request.note})` : ""}
              {request.requeued?.length ? `; requeued ${request.requeued.join(", ")}` : ""}
            </dd>
          </>
        )}
      </dl>
      {open && request.commands.length > 0 && (
        <div className="request-commands">
          {request.commands.map((command) => (
            <div key={command} className="request-command">
              <code>{command}</code>
              <CopyButton value={command} label="command" />
            </div>
          ))}
        </div>
      )}
      <footer className="inbox-meta">
        <span className="inbox-id">{request.id}</span>
        <span>
          from{" "}
          {onSelectAgent ? (
            <button type="button" className="button-link" onClick={() => onSelectAgent(request.agentId)}>
              {request.agentId}
            </button>
          ) : (
            request.agentId
          )}
          {request.refiles > 0 && ` (filed ${request.refiles + 1} times)`}
        </span>
        <span className="inbox-toolbar-gap" />
        {open && canSettle && (
          <>
            {!request.dropPath && (
              <button type="button" className="button is-quiet" onClick={() => onSettle("fulfill")}>
                Mark done
              </button>
            )}
            <button type="button" className="button is-quiet" onClick={() => onSettle("decline")}>
              Decline
            </button>
          </>
        )}
      </footer>
    </article>
  );
}
