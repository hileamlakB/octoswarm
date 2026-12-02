import type { RunState } from "../../../src/state/run-state";
import { blockedTasks, decisionsMade, openDecisions, unansweredDecisions } from "../../../src/state/run-state";
import type { Answering } from "../lib/answers";
import { DecisionCard, NotesList } from "./Decisions";
import { EmptyState, Section, StatusDot, Tag } from "./primitives";

interface NeedsYouViewProps {
  state: RunState;
  version: string;
  answering: Answering;
  onSelectTask: (taskId: string) => void;
}

export function NeedsYouView(props: NeedsYouViewProps) {
  return props.state.autonomy === "full" ? <DecisionsMadeView {...props} /> : <AskingView {...props} />;
}

function AskingView({ state, answering, onSelectTask }: NeedsYouViewProps) {
  const blocked = blockedTasks(state);
  // Decisions still waiting first, then those already going ahead with their default.
  const decisions = unansweredDecisions(state).sort((a, b) => Number(Boolean(a.defaultTaken)) - Number(Boolean(b.defaultTaken)));
  const waiting = openDecisions(state).length;
  return (
    <div className="needs-view">
      {blocked.length === 0 && decisions.length === 0 && <EmptyState compact title="Nothing needs you." />}
      {blocked.length > 0 && (
        <Section title="Blocked" aside={blocked.length}>
          <ul className="needs-list">
            {blocked.map((task) => {
              const sent = answering.pending.some((answer) => answer.taskId === task.spec.id && !answer.questionRef);
              return (
                <li key={task.spec.id}>
                  <button type="button" className="needs-item" onClick={() => onSelectTask(task.spec.id)}>
                    <StatusDot status="blocked" label="" />
                    <span className="needs-title">{task.spec.title}</span>
                    <span className="needs-detail">{(task.reason ?? "").split("\n")[0]}</span>
                    {sent && <Tag>Answer waiting</Tag>}
                  </button>
                </li>
              );
            })}
          </ul>
        </Section>
      )}
      {decisions.length > 0 && (
        <Section title="Decisions" aside={waiting > 0 ? waiting : undefined}>
          <ul className="decision-list">
            {decisions.map((question) => (
              <li key={question.ref}>
                <DecisionCard state={state} question={question} answering={answering} onSelectTask={onSelectTask} />
              </li>
            ))}
          </ul>
        </Section>
      )}
      <OperatorItems state={state} onSelectTask={onSelectTask} />
      <NotesList state={state} notes={state.notes} onSelectTask={onSelectTask} />
    </div>
  );
}

/** Full autonomy: nothing waits for the user. Shows what was decided in their place, and why. */
function DecisionsMadeView({ state, onSelectTask }: NeedsYouViewProps) {
  const made = decisionsMade(state);
  const deciding = openDecisions(state).length + blockedTasks(state).length;
  return (
    <div className="needs-view">
      <p className="needs-autonomy">Full autonomy: the planner answers agent questions.</p>
      {made.length === 0 && deciding === 0 && <EmptyState compact title="Nothing decided in your place yet." />}
      {deciding > 0 && <p className="needs-detail">{deciding === 1 ? "1 question is" : `${deciding} questions are`} waiting for the planner's next pass.</p>}
      {made.length > 0 && (
        <Section title="Decisions made" aside={made.length}>
          <ul className="needs-list">
            {made.map((item) => (
              <li key={`${item.ref}-${item.seq}`} className="decision-made">
                <p className="decision-question">{item.question}</p>
                <p className="decision-choice">
                  <strong>{item.choice}</strong>
                  {item.reason && <span className="decision-reason">: {item.reason}</span>}
                </p>
                <p className="note-source">
                  {item.by}
                  {item.taskId && (
                    <>
                      {" · "}
                      <button type="button" className="link" onClick={() => onSelectTask(item.taskId as string)}>
                        {state.tasks[item.taskId]?.spec.title ?? item.taskId}
                      </button>
                    </>
                  )}
                </p>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <OperatorItems state={state} onSelectTask={onSelectTask} />
      <NotesList state={state} notes={state.notes} onSelectTask={onSelectTask} />
    </div>
  );
}

/** Human-only actions agents worked around. Listed for the operator; they never block the run. */
function OperatorItems({ state, onSelectTask }: { state: RunState; onSelectTask: (taskId: string) => void }) {
  if (state.operatorItems.length === 0) return null;
  return (
    <Section title="Operator items (non-blocking)" aside={state.operatorItems.length}>
      <ul className="needs-list">
        {state.operatorItems.map((item) => (
          <li key={item.ref} className="note">
            <p className="note-text">{item.text}</p>
            <p className="note-source">
              {item.taskId ? (
                <button type="button" className="link" onClick={() => onSelectTask(item.taskId as string)}>
                  {state.tasks[item.taskId]?.spec.title ?? item.taskId}
                </button>
              ) : (
                item.source
              )}
            </p>
          </li>
        ))}
      </ul>
    </Section>
  );
}
