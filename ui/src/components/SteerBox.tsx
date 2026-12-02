import { useState } from "react";
import type { AgentNode, RunState, SteerRecord } from "../../../src/state/run-state";
import { PLANNER_TARGET } from "../../../src/events/types";
import type { Steering } from "../lib/steering";
import { timeOfDay } from "../lib/format";
import { Section } from "./primitives";

const METHOD_LABEL: Record<string, string> = {
  hook: "after a tool call",
  "hook-subagent": "to the subagent after a tool call",
  "via-parent": "through its parent",
  resume: "when its session resumed",
  interrupt: "by interrupting its turn",
  brief: "in the next attempt's brief",
};

/** Who a steer is to, for labels: "Planner" for feedback to the planner. */
export function steerTargetTitle(state: RunState, steer: Pick<SteerRecord, "agentId">): string {
  return steer.agentId === PLANNER_TARGET ? "Planner" : (state.agents[steer.agentId]?.title ?? steer.agentId);
}

/** Who sent a steer: the user, or the planner passing on their feedback. */
export function steerSenderTitle(state: RunState, steer: Pick<SteerRecord, "source" | "from"> | undefined): string {
  if (steer?.source !== "planner") return "You";
  return steer.from ? (state.agents[steer.from]?.title ?? "Planner") : "Planner";
}

export function steerStatusText(state: RunState, steer: SteerRecord | undefined): string {
  if (steer?.agentId === PLANNER_TARGET) {
    if (steer.status === "queued") return "Waiting for the planner";
    if (steer.status === "dropped") return `Not read${steer.dropReason ? `: ${steer.dropReason}` : ""}`;
    const forwards = steer.handled?.forwards.length ?? 0;
    return `Read in plan revision ${steer.handled?.revision ?? "?"}${forwards > 0 ? `, forwarded to ${forwards === 1 ? "1 agent" : `${forwards} agents`}` : ""}`;
  }
  if (!steer || steer.status === "queued") return steer?.interrupt ? "Queued, interrupting" : "Queued";
  if (steer.status === "dropped") return `Not delivered${steer.dropReason ? `: ${steer.dropReason}` : ""}`;
  const via = steer.deliveredTo && steer.deliveredTo !== steer.agentId ? ` to ${state.agents[steer.deliveredTo]?.title ?? steer.deliveredTo}` : "";
  const how = steer.method ? ` ${METHOD_LABEL[steer.method] ?? steer.method}` : "";
  return steer.status === "acknowledged" ? `Acknowledged${via}` : `Delivered${via}${how}`;
}

function taskRequestStatus(state: RunState, steer: SteerRecord): string {
  const count = steer.tasks?.length ?? 0;
  if (count > 0) return count === 1 ? "Added to the plan" : `Added as ${count} tasks`;
  if (steer.status === "dropped") return steerStatusText(state, steer);
  if (steer.task?.mode === "direct") return "Waiting for a free slot";
  return steer.status === "queued" ? "Waiting for the planner" : "Read by the planner";
}

/** A message the user sent this agent, in its activity, with how far it got. */
export function SteerRow({ state, agent, steerId, text, ts }: { state: RunState; agent: AgentNode; steerId: string; text: string; ts: string }) {
  const steer = state.steers.find((item) => item.steerId === steerId);
  const status = steer?.status ?? "queued";
  return (
    <div className={`message is-steer steer-${status}`}>
      <div className="message-meta">
        <span>
          {steerSenderTitle(state, steer)} → {agent.title}
        </span>
        <span className="steer-status" title={steer?.deliveredAt ? `at ${timeOfDay(steer.deliveredAt)}` : undefined}>
          {steerStatusText(state, steer)}
        </span>
        <time>{timeOfDay(ts)}</time>
      </div>
      <div className="message-text">{text}</div>
      {steer?.inReplyTo && steer.inReplyTo.length > 0 && (
        <div className="steer-reply">
          In reply to your feedback:{" "}
          {steer.inReplyTo.map((id) => `“${state.steers.find((item) => item.steerId === id)?.text ?? id}”`).join(", ")}
        </div>
      )}
    </div>
  );
}

/** The user's feedback to the planner and what the planner did with it: shown on planner nodes and the Goal. */
export function PlannerFeedback({ state, steering, onSelect, title }: { state: RunState; steering: Steering; onSelect?: (agentId: string) => void; title?: string }) {
  const feedback = state.steers.filter((steer) => steer.agentId === PLANNER_TARGET);
  const open = state.status === "running" && !state.settings.solo;
  if (feedback.length === 0 && !open) return null;
  const body = (
    <div className="planner-feedback">
      {feedback.map((steer) => {
        const forwards = state.steers.filter((item) => steer.handled?.forwards.includes(item.steerId) ?? false);
        return (
          <div key={steer.steerId} className={`message is-steer steer-${steer.status}`}>
            <div className="message-meta">
              <span>{steer.task ? "Task request" : "You → Planner"}</span>
              <span className="steer-status">{steer.task ? taskRequestStatus(state, steer) : steerStatusText(state, steer)}</span>
              <time>{timeOfDay(steer.ts)}</time>
            </div>
            {steer.task ? (
              <div className="message-text task-request">
                <strong>{steer.task.title}</strong>
                {steer.task.description}
                {(steer.task.model || steer.task.priority || steer.task.mode === "direct") && (
                  <span className="task-request-meta">
                    {[steer.task.mode === "direct" ? "Run as written" : undefined, steer.task.model, steer.task.priority === "high" ? "First in line" : undefined].filter(Boolean).join(" \u00b7 ")}
                  </span>
                )}
              </div>
            ) : (
              <div className="message-text">{steer.text}</div>
            )}
            {(steer.tasks?.length ?? 0) > 0 && (
              <ul className="steer-forwards">
                {steer.tasks?.map((taskId) => {
                  const worker = state.tasks[taskId]?.agentIds.at(-1);
                  return (
                    <li key={taskId}>
                      <button type="button" className="text-button" disabled={!worker} onClick={() => worker && onSelect?.(worker)}>
                        {state.tasks[taskId]?.spec.title ?? taskId}
                      </button>
                      <span className="steer-status">{state.tasks[taskId]?.status ?? ""}</span>
                    </li>
                  );
                })}
              </ul>
            )}
            {forwards.length > 0 && (
              <ul className="steer-forwards">
                {forwards.map((forward) => (
                  <li key={forward.steerId}>
                    <button type="button" className="text-button" onClick={() => onSelect?.(forward.deliveredTo ?? forward.agentId)}>
                      {steerTargetTitle(state, forward)}
                    </button>
                    <span className="steer-status">{steerStatusText(state, forward)}</span>
                    <div className="message-text">{forward.text}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        );
      })}
      {open && <SteerBox target="planner" steering={steering} />}
    </div>
  );
  return title ? <Section title={title}>{body}</Section> : body;
}

/** Message composer for a running worker, managed agent or subagent, or (`target="planner"`) feedback to the planner. */
export function SteerBox({ agent, target, steering }: { agent?: AgentNode; target?: "planner"; steering: Steering }) {
  const planner = target === "planner";
  const [text, setText] = useState("");
  const [interrupt, setInterrupt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string }>();
  const disabled = steering.disabled !== undefined;

  const send = async (): Promise<void> => {
    if (!text.trim() || busy || disabled) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const { live } = await steering.submit(planner ? PLANNER_TARGET : (agent?.id ?? PLANNER_TARGET), text, !planner && interrupt);
      setText("");
      if (planner) setMessage({ tone: "ok", text: live ? "Sent. The planner reads it in its next pass." : "Saved. The planner reads it on resume." });
      else setMessage({ tone: "ok", text: live ? "Sent" : "Saved. The next attempt reads it on resume." });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className={`answer-box steer-box${disabled ? " is-disabled" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
    >
      <textarea
        className="answer-input"
        aria-label={planner ? "Feedback for the planner" : `Message ${agent?.title ?? "agent"}`}
        placeholder={disabled ? steering.disabled : planner ? "Tell the planner something. It updates running agents and the plan." : `Message ${agent?.role === "subagent" ? "this subagent" : "this agent"}`}
        rows={2}
        value={text}
        disabled={disabled || busy}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void send();
          }
        }}
      />
      <div className="answer-actions">
        <button type="submit" className="button is-primary" disabled={disabled || busy || !text.trim()}>
          {planner ? "Send feedback" : "Message"}
        </button>
        {!planner && (
        <label className="steer-interrupt" title="Interrupt its current turn">
          <input type="checkbox" checked={interrupt} disabled={disabled || busy} onChange={(event) => setInterrupt(event.target.checked)} />
          Interrupt
        </label>
        )}
        {message && <span className={`answer-message is-${message.tone}`}>{message.text}</span>}
        {!message && disabled && <span className="answer-message">{steering.disabled}</span>}
      </div>
    </form>
  );
}
