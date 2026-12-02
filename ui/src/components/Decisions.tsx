import { useState } from "react";
import type { Question, RunNote, RunState } from "../../../src/state/run-state";
import type { Answering } from "../lib/answers";
import { AnswerBox } from "./AnswerBox";
import { ChevronIcon, CloseIcon } from "./Icons";

/** Where a decision or note came from: its task, or the planner revision ("[plan r2]"). */
function Source({ state, taskId, label, onSelectTask }: { state: RunState; taskId?: string; label: string; onSelectTask?: (taskId: string) => void }) {
  const title = taskId ? (state.tasks[taskId]?.spec.title ?? taskId) : label.replace(/^plan r/, "Planner, revision ");
  if (taskId && onSelectTask) {
    return (
      <button type="button" className="link" onClick={() => onSelectTask(taskId)}>
        {title}
      </button>
    );
  }
  return <span>{title}</span>;
}

function questionSourceLabel(question: Question): string {
  return /^\[([^\]]+)\]/.exec(question.text)?.[1] ?? "";
}

interface DecisionCardProps {
  state: RunState;
  question: Question;
  answering: Answering;
  /** Show which task asked; off inside that task's own panel. */
  showSource?: boolean;
  onSelectTask?: (taskId: string) => void;
}

/** A question for the user: one click on an option answers it, or they can write their own answer. */
export function DecisionCard({ state, question, answering, showSource = true, onSelectTask }: DecisionCardProps) {
  const { ask } = question;
  const hasOptions = ask.options.length > 0;
  const [writing, setWriting] = useState(false);
  const [sending, setSending] = useState<string>();
  const [error, setError] = useState<string>();
  const answer = question.answerId ? state.answers.find((item) => item.answerId === question.answerId) : undefined;
  const pending = answering.pending.find((item) => item.questionRef === question.ref);
  const settled = answer !== undefined || pending !== undefined;
  const chosen = answer?.option ?? pending?.option ?? sending;
  const disabled = answering.disabled !== undefined || settled || sending !== undefined;

  const pick = async (key: string): Promise<void> => {
    setSending(key);
    setError(undefined);
    try {
      await answering.submit(question.ref, key, "note");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setSending(undefined);
    }
  };

  let status: string | undefined;
  if (answer) status = answer.option ? `You chose ${answer.option}` : "You answered";
  else if (pending) status = `${pending.option ? `Sent ${pending.option}` : "Sent"}${answering.live ? "" : ". Applies on resume."}`;
  else if (question.defaultTaken) status = question.defaultTaken.option ? `Using recommended: ${question.defaultTaken.option}` : "Going ahead without an answer";
  const ownText = answer && !answer.option ? answer.text : pending && !pending.option ? pending.text : undefined;

  return (
    <article className={`decision${settled ? " is-settled" : ""}`}>
      <p className="decision-question">{ask.question}</p>
      {hasOptions && (
        <div className="decision-options" role="group" aria-label="Options">
          {ask.options.map((option) => (
            <button
              key={option.key}
              type="button"
              className={`decision-option${option.key === ask.recommended ? " is-recommended" : ""}${option.key === chosen ? " is-chosen" : ""}${!settled && option.key === question.defaultTaken?.option ? " is-default" : ""}`}
              disabled={disabled}
              aria-pressed={option.key === chosen}
              onClick={() => void pick(option.key)}
            >
              <span className="decision-key">{option.key}</span>
              <span className="decision-text">{option.text}</span>
              {option.key === ask.recommended && <span className="decision-recommended">Recommended</span>}
            </button>
          ))}
        </div>
      )}
      {ask.reason && ask.recommended && (
        <p className="decision-reason">
          Why {ask.recommended}: {ask.reason.replace(/^because\s+/i, "")}
        </p>
      )}
      {ownText && <p className="decision-own">{ownText}</p>}
      {!settled && (writing || !hasOptions) && (
        <AnswerBox target={question.ref} actions={["note"]} submitLabel="Send" answering={answering} autoFocus={writing} />
      )}
      {error && <p className="answer-message is-error">{error}</p>}
      {(showSource || status || (hasOptions && !settled && !answering.disabled)) && (
        <footer className="decision-foot">
          {showSource && (
            <span className="decision-source">
              <Source state={state} taskId={question.taskId} label={questionSourceLabel(question)} onSelectTask={onSelectTask} />
            </span>
          )}
          {status && <span className="decision-status">{status}</span>}
          {hasOptions && !settled && !answering.disabled && (
            <button type="button" className="text-button decision-write" onClick={() => setWriting(!writing)}>
              {writing ? "Cancel" : "Other answer"}
            </button>
          )}
        </footer>
      )}
    </article>
  );
}

const DISMISSED_KEY = "octoswarm:dismissed-notes:";

function readDismissed(runId: string): Set<string> {
  try {
    const raw = window.localStorage.getItem(DISMISSED_KEY + runId);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function useDismissed(runId: string): [Set<string>, (next: Set<string>) => void] {
  const [dismissed, setDismissed] = useState(() => readDismissed(runId));
  const [forRun, setForRun] = useState(runId);
  if (forRun !== runId) {
    setForRun(runId);
    setDismissed(readDismissed(runId));
  }
  const update = (next: Set<string>): void => {
    setDismissed(next);
    try {
      if (next.size === 0) window.localStorage.removeItem(DISMISSED_KEY + runId);
      else window.localStorage.setItem(DISMISSED_KEY + runId, JSON.stringify([...next]));
    } catch {
      // Storage can be unavailable (private mode); dismissing then lasts for this page only.
    }
  };
  return [dismissed, update];
}

interface NotesListProps {
  state: RunState;
  notes: RunNote[];
  showSource?: boolean;
  onSelectTask?: (taskId: string) => void;
  defaultOpen?: boolean;
}

/** Caveats and FYIs. Collapsed by default, never answerable, and each can be dismissed. */
export function NotesList({ state, notes, showSource = true, onSelectTask, defaultOpen = false }: NotesListProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [dismissed, setDismissed] = useDismissed(state.runId);
  if (notes.length === 0) return null;
  const visible = notes.filter((note) => !dismissed.has(note.ref));
  const hidden = notes.length - visible.length;
  return (
    <section className={`notes${open ? " is-open" : ""}`}>
      <button type="button" className="notes-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronIcon />
        <span className="notes-title">Notes</span>
        <span className="notes-count">{visible.length}</span>
      </button>
      {open && (
        <div className="notes-body">
          {visible.length > 0 && (
            <ul className="notes-list">
              {visible.map((note) => (
                <li key={note.ref} className="note">
                  <div className="note-main">
                    <p className="note-text">{note.text}</p>
                    {showSource && (
                      <p className="note-source">
                        <Source state={state} taskId={note.taskId} label={note.source} onSelectTask={onSelectTask} />
                      </p>
                    )}
                  </div>
                  <button
                    type="button"
                    className="icon-button note-dismiss"
                    aria-label="Dismiss note"
                    title="Dismiss"
                    onClick={() => setDismissed(new Set([...dismissed, note.ref]))}
                  >
                    <CloseIcon />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {hidden > 0 && (
            <button type="button" className="text-button notes-restore" onClick={() => setDismissed(new Set([...dismissed].filter((ref) => !notes.some((note) => note.ref === ref))))}>
              Show {hidden} dismissed
            </button>
          )}
        </div>
      )}
    </section>
  );
}
