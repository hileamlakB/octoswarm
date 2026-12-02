import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { requestableModels, type RunState } from "../../../src/state/run-state";
import { backendIdentity } from "../lib/backends";
import { addTask, resumeRun, stopRun, useLaunch, type TaskRequestInput } from "../lib/launch";
import { PlayIcon, PlusIcon, StopIcon } from "./Icons";
import { SignInForm } from "./SignIn";

/** The last stop asked for since the run last started or resumed. */
function pendingStop(state: RunState): { immediate: boolean } | undefined {
  const last = state.userActions.at(-1);
  if (last?.kind !== "stop") return undefined;
  return { immediate: state.userActions.slice().reverse().some((action) => action.kind === "stop" && action.immediate) };
}

function Dialog({ open, onClose, title, children }: { open: boolean; onClose: () => void; title: string; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) return;
    if (open && !dialog.open) dialog.showModal();
    if (!open && dialog.open) dialog.close();
  }, [open]);
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} onCancel={onClose} aria-label={title}>
      <header className="dialog-head">
        <h2 className="dialog-title">{title}</h2>
        <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
          </svg>
        </button>
      </header>
      {open && children}
    </dialog>
  );
}

function AddTaskForm({ state, live, onDone, submit }: { state: RunState; live: boolean; onDone: (message: string) => void; submit: (task: TaskRequestInput) => Promise<unknown> }) {
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [model, setModel] = useState("");
  const [first, setFirst] = useState(false);
  const [mode, setMode] = useState<"planner" | "direct">("planner");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const models = requestableModels(state);
  const ready = title.trim() !== "" && description.trim() !== "";

  const send = (event: FormEvent): void => {
    event.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(undefined);
    submit({ title: title.trim(), description: description.trim(), model: model || undefined, priority: first ? "high" : undefined, mode }).then(
      () => onDone(mode === "direct" ? "Task added; it starts as soon as a slot is free." : live ? "Task sent to the planner." : "Task queued for the planner; it reads it when the run resumes."),
      (failure: Error) => {
        setBusy(false);
        setError(failure.message);
      },
    );
  };

  return (
    <form className="dialog-body" onSubmit={send}>
      <div className="field">
        <label className="field-label" htmlFor="task-title">
          Title
        </label>
        <input id="task-title" className="field-input" maxLength={200} value={title} onChange={(event) => setTitle(event.target.value)} autoFocus />
      </div>
      <div className="field">
        <label className="field-label" htmlFor="task-description">
          Description
        </label>
        <textarea
          id="task-description"
          className="field-input field-textarea"
          rows={6}
          value={description}
          placeholder="What to do and how to check it is done"
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>
      <div className="field-pair">
        <div className="field">
          <label className="field-label" htmlFor="task-model">
            Model
          </label>
          <select id="task-model" className="field-input field-select" value={model} onChange={(event) => setModel(event.target.value)}>
            <option value="">{mode === "planner" ? "Planner decides" : "Run default"}</option>
            {models.map((runner) => {
              const at = runner.indexOf(":");
              return (
                <option key={runner} value={runner}>
                  {at > 0 ? `${backendIdentity(runner.slice(0, at)).label} \u00b7 ${runner.slice(at + 1)}` : runner}
                </option>
              );
            })}
          </select>
        </div>
        <label className="check-field">
          <input type="checkbox" checked={first} onChange={(event) => setFirst(event.target.checked)} />
          Start it before other waiting tasks
        </label>
      </div>
      <fieldset className="choice-group">
        <legend className="field-label">How</legend>
        <label className={`choice${mode === "planner" ? " is-on" : ""}`}>
          <input type="radio" name="task-mode" value="planner" checked={mode === "planner"} onChange={() => setMode("planner")} />
          <span className="choice-text">
            <span className="choice-title">Send to the planner</span>
            <span className="choice-hint">Planned around running work</span>
          </span>
        </label>
        <label className={`choice${mode === "direct" ? " is-on" : ""}${live ? "" : " is-disabled"}`}>
          <input type="radio" name="task-mode" value="direct" checked={mode === "direct"} disabled={!live} onChange={() => setMode("direct")} />
          <span className="choice-text">
            <span className="choice-title">Run it as written, now</span>
            <span className="choice-hint">{live ? "Starts now, unplanned" : "Only while running"}</span>
          </span>
        </label>
      </fieldset>
      {error && <p className="field-error">{error}</p>}
      <div className="form-actions">
        <button type="submit" className="button is-primary" disabled={!ready || busy}>
          {busy ? "Adding\u2026" : "Add task"}
        </button>
      </div>
    </form>
  );
}

/** Add task, Stop and Resume for one run, when the dashboard may control runs. */
export function RunActions({ projectId, runId, state, live }: { projectId: string; runId: string; state: RunState; live: boolean }) {
  const launch = useLaunch();
  const [dialog, setDialog] = useState<"task" | "signin">();
  const [menu, setMenu] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [message, setMessage] = useState<{ text: string; error?: boolean }>();
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!message || message.error) return;
    const timer = setTimeout(() => setMessage(undefined), 5000);
    return () => clearTimeout(timer);
  }, [message]);

  useEffect(() => {
    if (busy !== "resume" || !live) return;
    setBusy(undefined);
  }, [busy, live]);

  useEffect(() => {
    if (!menu) return;
    const close = (event: MouseEvent): void => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  if (!launch.enabled || !state.runId) return null;
  const complete = state.status === "completed";
  const stop = live ? pendingStop(state) : undefined;

  const act = (label: string, work: () => Promise<unknown>, done: string): void => {
    setBusy(label);
    setMenu(false);
    setMessage(undefined);
    work().then(
      () => {
        if (label !== "resume") setBusy(undefined);
        else setTimeout(() => setBusy((current) => (current === "resume" ? undefined : current)), 15_000);
        setMessage({ text: done });
      },
      (error: Error) => {
        setBusy(undefined);
        setMessage({ text: error.message, error: true });
      },
    );
  };

  if (!launch.signedIn) {
    return (
      <div className="run-actions">
        <button type="button" className="toolbar-button" onClick={() => setDialog("signin")}>
          Sign in to control this run
        </button>
        <Dialog open={dialog === "signin"} onClose={() => setDialog(undefined)} title="Sign in">
          <div className="dialog-body">
            <SignInForm onSignedIn={() => setDialog(undefined)} />
          </div>
        </Dialog>
      </div>
    );
  }

  return (
    <div className="run-actions">
      {message && <span className={`run-actions-message${message.error ? " is-error" : ""}`} title={message.text}>{message.text}</span>}
      {!complete && !state.settings.solo && (
        <button type="button" className="toolbar-button" onClick={() => setDialog("task")} disabled={busy !== undefined}>
          <PlusIcon />
          Add task
        </button>
      )}
      {live && (
        <div className="menu-anchor" ref={menuRef}>
          <button type="button" className="toolbar-button" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)} disabled={busy !== undefined || stop?.immediate === true}>
            <StopIcon />
            {busy === "stop" ? "Stopping\u2026" : stop ? "Stopping" : "Stop"}
          </button>
          {menu && (
            <div className="menu" role="menu">
              {!stop && (
                <button type="button" role="menuitem" className="menu-item" onClick={() => act("stop", () => stopRun(projectId, runId, false), "Stopping: running agents finish first.")}>
                  <span className="menu-item-title">Stop after running agents finish</span>
                  <span className="menu-item-hint">No new tasks start</span>
                </button>
              )}
              <button type="button" role="menuitem" className="menu-item is-danger" onClick={() => act("stop", () => stopRun(projectId, runId, true), "Stopping now.")}>
                <span className="menu-item-title">Stop now</span>
                <span className="menu-item-hint">Work in progress is checkpointed</span>
              </button>
            </div>
          )}
        </div>
      )}
      {!live && !complete && (
        <button type="button" className="toolbar-button is-on" onClick={() => act("resume", () => resumeRun(projectId, runId), "Resumed.")} disabled={busy !== undefined}>
          <PlayIcon />
          {busy === "resume" ? "Resuming\u2026" : "Resume"}
        </button>
      )}
      <Dialog open={dialog === "task"} onClose={() => setDialog(undefined)} title="Add a task">
        <AddTaskForm
          state={state}
          live={live}
          submit={(task) => addTask(projectId, runId, task)}
          onDone={(text) => {
            setDialog(undefined);
            setMessage({ text });
          }}
        />
      </Dialog>
    </div>
  );
}
