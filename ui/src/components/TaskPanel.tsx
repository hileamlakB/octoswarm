import { useEffect } from "react";
import type { RunState } from "../../../src/state/run-state";
import { formatDuration, elapsed, shortDateTime, statusLabel, taskDisplayStatus } from "../lib/format";
import { CloseIcon } from "./Icons";
import { Disclosure, MetaList, MetaRow, Section, Stat, StatLine, StatusDot, StatusText } from "./primitives";

/** Task links with their status, for "Depends on" and "Needed by". */
export function TaskLinks({ state, ids, onSelectTask }: { state: RunState; ids: readonly string[]; onSelectTask?: (taskId: string) => void }) {
  return (
    <span className="task-links">
      {ids.map((id) => {
        const task = state.tasks[id];
        const status = task ? taskDisplayStatus(task.status) : "queued";
        return (
          <button key={id} type="button" className="link task-link" onClick={() => onSelectTask?.(id)} title={task ? `${task.spec.title} (${statusLabel(task.status)})` : id}>
            <StatusDot status={status} label="" />
            {id}
          </button>
        );
      })}
    </span>
  );
}

/** A task no worker has picked up yet: its brief, where it stands and what it waits on. */
export function TaskPanel({ state, taskId, nowMs, onClose, onSelectTask, onSelectAgent }: { state: RunState; taskId: string; nowMs: number; onClose: () => void; onSelectTask: (taskId: string) => void; onSelectAgent: (agentId: string) => void }) {
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  const task = state.tasks[taskId];
  if (!task) return null;
  const { spec } = task;
  const neededBy = state.taskOrder.filter((id) => state.tasks[id]?.spec.dependsOn.includes(taskId));
  const agents = task.agentIds.filter((id) => state.agents[id]);
  return (
    <aside className="side-panel task-panel" aria-label={`${spec.title} details`}>
      <header className="panel-head">
        <div className="panel-title-row">
          <h2 className="panel-title">{spec.title}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close details" title="Close (Esc)">
            <CloseIcon />
          </button>
        </div>
        <div className="panel-sub">
          <StatusText status={taskDisplayStatus(task.status)}>{statusLabel(task.status)}</StatusText>
          <span className="panel-role">Task</span>
        </div>
        <StatLine className="panel-stats">
          {task.startedAt && <Stat value={formatDuration(elapsed(task.startedAt, task.finishedAt, nowMs))} label={task.finishedAt ? "total" : "so far"} />}
          {task.attempt > 0 && <Stat value={task.attempt} label={task.attempt === 1 ? "attempt" : "attempts"} />}
          {spec.dependsOn.length > 0 && <Stat value={spec.dependsOn.length} label={spec.dependsOn.length === 1 ? "dependency" : "dependencies"} />}
        </StatLine>
        <Disclosure summary="Details" className="panel-details" defaultOpen>
          <MetaList>
            <MetaRow label="Task ID" copy={spec.id} mono>
              {spec.id}
            </MetaRow>
            {spec.dependsOn.length > 0 && (
              <MetaRow label="Depends on">
                <TaskLinks state={state} ids={spec.dependsOn} onSelectTask={onSelectTask} />
              </MetaRow>
            )}
            {neededBy.length > 0 && (
              <MetaRow label="Needed by">
                <TaskLinks state={state} ids={neededBy} onSelectTask={onSelectTask} />
              </MetaRow>
            )}
            {task.reason && <MetaRow label="Reason">{task.reason}</MetaRow>}
            {task.notBefore && Date.parse(task.notBefore) > nowMs && <MetaRow label="Retries">{shortDateTime(task.notBefore)}</MetaRow>}
            {spec.profile && <MetaRow label="Profile">{spec.profile}</MetaRow>}
            <MetaRow label="Added">{shortDateTime(task.createdAt)}</MetaRow>
            {agents.length > 0 && (
              <MetaRow label="Agents">
                <span className="task-links">
                  {agents.map((id) => (
                    <button key={id} type="button" className="link task-link" onClick={() => onSelectAgent(id)}>
                      {id}
                    </button>
                  ))}
                </span>
              </MetaRow>
            )}
          </MetaList>
        </Disclosure>
      </header>
      <div className="panel-body">
        {spec.objective && (
          <Section title="Brief">
            <p className="task-panel-text">{spec.objective}</p>
          </Section>
        )}
        {spec.definitionOfDone.length > 0 && (
          <Section title="Done when">
            <ul className="task-panel-list">
              {spec.definitionOfDone.map((item, index) => (
                <li key={index}>{item}</li>
              ))}
            </ul>
          </Section>
        )}
      </div>
    </aside>
  );
}
