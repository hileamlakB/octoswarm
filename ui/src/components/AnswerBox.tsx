import { useState } from "react";
import type { UserAnswer } from "../../../src/state/run-state";
import type { AnswerAction, PendingAnswer } from "../lib/api";
import type { Answering } from "../lib/answers";
import { timeOfDay } from "../lib/format";

const ACTION_LABEL: Record<AnswerAction, string> = { requeue: "Requeue", cancel: "Cancel task", note: "Just note" };
const DONE_LABEL: Record<AnswerAction, string> = { requeue: "Requeued", cancel: "Cancelled", note: "Noted" };

interface AnswerBoxProps {
  target: string;
  actions: AnswerAction[];
  answering: Answering;
  /** Label for a single action; defaults to the action's own label. */
  submitLabel?: string;
  autoFocus?: boolean;
}

export function AnswerBox({ target, actions, answering, submitLabel, autoFocus }: AnswerBoxProps) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string }>();
  const disabled = answering.disabled !== undefined;

  const send = async (action: AnswerAction): Promise<void> => {
    if (!text.trim() || busy || disabled) return;
    setBusy(true);
    setMessage(undefined);
    try {
      const { live } = await answering.submit(target, text, action);
      setText("");
      setMessage({ tone: "ok", text: live ? "Sent" : "Saved. Applies on resume." });
    } catch (error) {
      setMessage({ tone: "error", text: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className={`answer-box${disabled ? " is-disabled" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        void send(actions[0] as AnswerAction);
      }}
    >
      <textarea
        className="answer-input"
        aria-label="Your answer"
        placeholder={disabled ? answering.disabled : "Your answer"}
        rows={3}
        value={text}
        disabled={disabled || busy}
        autoFocus={autoFocus}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
            event.preventDefault();
            void send(actions[0] as AnswerAction);
          }
        }}
      />
      <div className="answer-actions">
        {actions.map((action, index) => (
          <button
            key={action}
            type={index === 0 ? "submit" : "button"}
            className={index === 0 ? "button is-primary" : action === "note" ? "button is-quiet" : "button"}
            disabled={disabled || busy || !text.trim()}
            onClick={index === 0 ? undefined : () => void send(action)}
          >
            {actions.length === 1 && submitLabel ? submitLabel : ACTION_LABEL[action]}
          </button>
        ))}
        {message && <span className={`answer-message is-${message.tone}`}>{message.text}</span>}
        {!message && disabled && <span className="answer-message">{answering.disabled}</span>}
      </div>
    </form>
  );
}

/** Answers given so far, applied ones first, then those still waiting in the inbox. */
export function AnswerList({ answers, pending }: { answers: UserAnswer[]; pending: PendingAnswer[] }) {
  const applied = new Set(answers.map((answer) => answer.answerId));
  const waiting = pending.filter((answer) => !applied.has(answer.answerId));
  if (answers.length === 0 && waiting.length === 0) return null;
  return (
    <ul className="answer-list">
      {answers.map((answer) => (
        <li key={answer.answerId}>
          <div className="answer-meta">
            <span className="answer-who">You</span>
            <span>{DONE_LABEL[answer.action]}</span>
            <time>{timeOfDay(answer.ts)}</time>
          </div>
          <p className="answer-text">{answer.text}</p>
        </li>
      ))}
      {waiting.map((answer) => (
        <li key={answer.answerId} className="is-waiting">
          <div className="answer-meta">
            <span className="answer-who">You</span>
            <span>Waiting</span>
            <time>{timeOfDay(answer.submittedAt)}</time>
          </div>
          <p className="answer-text">{answer.text}</p>
        </li>
      ))}
    </ul>
  );
}
