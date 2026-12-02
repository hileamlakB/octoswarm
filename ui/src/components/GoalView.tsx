import { useEffect, useState } from "react";
import type { PlanRecord, RunState } from "../../../src/state/run-state";
import { goalSettings, plural, runTitleOf, shortDateTime, splitGoal } from "../lib/format";
import { runDisplayStatus } from "./PageHeader";
import { Markdown } from "./Markdown";
import { CloseIcon } from "./Icons";
import { Disclosure, MetaList, MetaRow, Section, Stat, StatLine, StatusText } from "./primitives";
import { PlannerFeedback } from "./SteerBox";
import type { Steering } from "../lib/steering";

/** Goals longer than this start clamped. */
const LONG_GOAL = 1200;
/** Triggers longer than this sit behind a disclosure. */
const LONG_TRIGGER = 140;

function GoalText({ text }: { text: string }) {
  const long = text.length > LONG_GOAL;
  const [open, setOpen] = useState(!long);
  return (
    <>
      <div className={`goal-text${open ? "" : " is-clamped"}`}>
        <Markdown text={text} />
      </div>
      {long && (
        <button type="button" className="text-button goal-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </>
  );
}

function shapeChange(plan: PlanRecord, previous: PlanRecord | undefined): string | undefined {
  const after = plan.shape;
  if (!after || after.tasks === 0) return undefined;
  const before = plan.critic?.before ?? previous?.shape;
  const now = `parallelism ${after.ratio.toFixed(1)}x, width ${after.width}`;
  if (!before || before.tasks === 0 || (before.ratio === after.ratio && before.width === after.width)) return plan.critic ? `${now} (critic kept the draft)` : now;
  return `parallelism ${before.ratio.toFixed(1)}x → ${after.ratio.toFixed(1)}x, width ${before.width} → ${after.width}${plan.critic ? " after the critic" : ""}`;
}

function planOutcome(plan: PlanRecord, previous?: PlanRecord): string {
  const parts = [plan.added.length > 0 ? `${plural(plan.added.length, "task")} added` : "no new tasks"];
  if (plan.cancelled.length > 0) parts.push(`${plan.cancelled.length} cancelled`);
  if (plan.feedback?.length) parts.push(`read ${plural(plan.feedback.length, "feedback message")}`);
  if (plan.forwards?.length) parts.push(`${plural(plan.forwards.length, "message")} to running agents`);
  if (plan.prioritized?.length) parts.push(`${plan.prioritized.length} prioritized`);
  if (plan.accepted?.length) parts.push(`${plan.accepted.map((item) => item.taskId).join(", ")} accepted as is`);
  if (plan.compactedDecisions) parts.push(`decisions compacted ${plan.compactedDecisions.before} → ${plan.compactedDecisions.after}`);
  if (plan.unblocked?.length) parts.push(`${plural(plan.unblocked.length, "task")} unblocked`);
  const shape = shapeChange(plan, previous);
  if (shape) parts.push(shape);
  if (plan.goalComplete) parts.push("goal met");
  return parts.join(", ");
}

function PlanItem({ plan, previous }: { plan: PlanRecord; previous?: PlanRecord }) {
  const trigger = plan.trigger.trim();
  const short = trigger.length <= LONG_TRIGGER && !trigger.includes("\n");
  return (
    <li className="plan-item">
      <div className="plan-head">
        <span className="plan-revision">Revision {plan.revision}</span>
        <span className="plan-meta">
          {planOutcome(plan, previous)} <span aria-hidden="true">{"\u00b7"}</span> {shortDateTime(plan.ts)}
        </span>
      </div>
      {trigger && (short ? <p className="plan-trigger">{trigger}</p> : <Disclosure summary="Why it was called" className="plan-trigger-more"><p className="plan-trigger">{trigger}</p></Disclosure>)}
      {plan.summary && (
        <div className="plan-summary">
          <Markdown text={plan.summary} />
        </div>
      )}
    </li>
  );
}

/** The goal text, its settings and every plan revision. Shared by the Goal panel and the Goal view. */
export function GoalContent({ state }: { state: RunState }) {
  const parts = splitGoal(state.goal);
  const settings = goalSettings(state.goal);
  const keyed = settings.filter((setting) => setting.key);
  const listed = settings.filter((setting) => !setting.key);
  const userChoices = state.choices.filter((choice) => choice.source === "user");
  const plans = [...state.plans].reverse();
  return (
    <div className="panel-sections goal-sections">
      <Section title="Goal">
        <GoalText text={parts.body} />
        {parts.preamble && (
          <Disclosure summary="Preamble" className="goal-preamble">
            <Markdown text={parts.preamble} />
          </Disclosure>
        )}
      </Section>
      {(settings.length > 0 || userChoices.length > 0) && (
        <Section title="Settings">
          {keyed.length > 0 && (
            <MetaList>
              {keyed.map((setting) => (
                <MetaRow key={setting.key} label={setting.key ?? ""}>
                  {setting.text}
                </MetaRow>
              ))}
            </MetaList>
          )}
          {listed.length > 0 ? (
            <ul className="prose-list">
              {listed.map((setting) => (
                <li key={setting.text}>{setting.text}</li>
              ))}
            </ul>
          ) : (
            keyed.length === 0 && (
              <ul className="prose-list">
                {userChoices.map((choice) => (
                  <li key={`${choice.revision}-${choice.topic}-${choice.choice}`}>{choice.choice}</li>
                ))}
              </ul>
            )
          )}
        </Section>
      )}
      <Section title="Plan revisions" aside={plans.length > 0 ? String(plans.length) : undefined}>
        {plans.length === 0 ? (
          <p className="quiet">{state.settings.solo ? "Solo run: no planner." : "Not planned yet."}</p>
        ) : (
          <ol className="plan-list">
            {plans.map((plan) => (
              <PlanItem key={plan.seq} plan={plan} previous={state.plans[state.plans.indexOf(plan) - 1]} />
            ))}
          </ol>
        )}
      </Section>
    </div>
  );
}

function goalStatus(state: RunState) {
  if (state.goalComplete) return <StatusText status="done">Goal met</StatusText>;
  return <StatusText status={runDisplayStatus(state.status)} />;
}

/** The side panel the graph's Goal node opens. */
export function GoalPanel({ state, onClose, steering, onSelect }: { state: RunState; onClose: () => void; steering?: Steering; onSelect?: (agentId: string) => void }) {
  useEffect(() => {
    const close = (event: KeyboardEvent): void => {
      if (event.key === "Escape" && !(event.target instanceof HTMLInputElement) && !(event.target instanceof HTMLTextAreaElement)) onClose();
    };
    document.addEventListener("keydown", close);
    return () => document.removeEventListener("keydown", close);
  }, [onClose]);
  const title = runTitleOf(state);
  const tasks = Object.values(state.tasks);
  return (
    <aside className="side-panel goal-panel" aria-label="Goal">
      <header className="panel-head">
        <div className="panel-title-row">
          <h2 className="panel-title">{title}</h2>
          <button type="button" className="icon-button" onClick={onClose} aria-label="Close goal" title="Close (Esc)">
            <CloseIcon />
          </button>
        </div>
        <div className="panel-sub">
          {goalStatus(state)}
          <span className="panel-role">Goal</span>
        </div>
        <StatLine className="panel-stats">
          <Stat value={state.plans.length} label={state.plans.length === 1 ? "plan revision" : "plan revisions"} />
          {tasks.length > 0 && <Stat value={`${tasks.filter((task) => task.status === "done").length} of ${tasks.length}`} label="tasks done" />}
        </StatLine>
        <Disclosure summary="Details" className="panel-details">
          <MetaList>
            <MetaRow label="Title" copy={title}>
              {title}
            </MetaRow>
            <MetaRow label="Run ID" copy={state.runId} mono>
              {state.runId}
            </MetaRow>
            <MetaRow label="Started">{shortDateTime(state.startedAt)}</MetaRow>
            {state.integrationBranch && (
              <MetaRow label="Branch" copy={state.integrationBranch} mono>
                {state.integrationBranch.split("/").pop()}
              </MetaRow>
            )}
          </MetaList>
        </Disclosure>
      </header>
      <div className="panel-body">
        <GoalContent state={state} />
        {steering && <PlannerFeedback title="Feedback to the planner" state={state} steering={steering} onSelect={onSelect} />}
      </div>
    </aside>
  );
}

/** The Goal section of a run: the same content as the panel, at reading width. The page header has the title. */
export function GoalView({ state }: { state: RunState }) {
  return (
    <div className="goal-view">
      <GoalContent state={state} />
    </div>
  );
}
