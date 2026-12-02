import { useEffect, useMemo, useState } from "react";
import { escalationText, type RunState } from "../../../src/state/run-state";
import { formatDuration, plural, timeOfDay } from "../lib/format";
import { mergesOf, triggerText, waitText, type QueuePromotion, type QueueStage, type QueueView as Queue, type StageId } from "../lib/queue";
import { EmptyState } from "./primitives";
import { TaskLinks } from "./TaskPanel";

/** Merges a promotion's detail lists before "Show all". */
const MERGE_LIMIT = 40;

function sha7(sha: string): string {
  return sha.slice(0, 7);
}

function outcome(check: QueuePromotion): "passed" | "failed" | "running" | "stopped" {
  if (check.running) return "running";
  if (check.passed === true) return "passed";
  if (check.passed === false) return "failed";
  return "stopped";
}

const OUTCOME_LABEL = { passed: "Passed", failed: "Failed", running: "Running", stopped: "Interrupted" } as const;

function pillTitle(check: QueuePromotion, noun: string): string {
  const head = `${noun.charAt(0).toUpperCase()}${noun.slice(1)} #${check.number} at ${sha7(check.sha)}: ${OUTCOME_LABEL[outcome(check)].toLowerCase()}${check.promoted ? ", promoted" : ""}`;
  return [head, `${plural(check.merges, "merge")} (${check.newMerges} new)${check.durationMs ? `, ${formatDuration(check.durationMs)}` : ""}`, check.summary].filter(Boolean).join("\n");
}

/** Elapsed against the typical duration; past it the bar stays full and the time reads over. */
function Progress({ elapsedMs, estimateMs }: { elapsedMs: number; estimateMs?: number }) {
  const share = estimateMs ? Math.min(1, elapsedMs / estimateMs) : undefined;
  return (
    <span className={`queue-progress${estimateMs && elapsedMs > estimateMs ? " is-over" : ""}`} title={estimateMs ? `${formatDuration(elapsedMs)} of about ${formatDuration(estimateMs)} (80th percentile of earlier runs)` : formatDuration(elapsedMs)}>
      <span className="queue-progress-track">{share !== undefined ? <span className="queue-progress-fill" style={{ width: `${share * 100}%` }} /> : <span className="queue-progress-fill is-indeterminate" />}</span>
      <span className="queue-progress-text">
        {formatDuration(elapsedMs)}
        {estimateMs ? ` / ~${formatDuration(estimateMs)}` : ""}
      </span>
    </span>
  );
}

const STRIP_LABEL: Partial<Record<StageId, string>> = { checks: "Checks", merge: "Merge", integration: "Untested" };

/** One line above the tasks: each stage's count, stuck stages marked, and the reason the queue holds work. */
export function QueueStrip({ queue, onOpen }: { queue: Queue; onOpen: (stage?: StageId) => void }) {
  return (
    <div className={`queue-strip${queue.blocker ? " is-blocked" : ""}`} role="group" aria-label="Pipeline">
      {queue.stages.map((stage) => (
        <button key={stage.id} type="button" className={`queue-strip-stage${stage.reason ? " is-stuck" : ""}${stage.count === 0 ? " is-empty" : ""}`} onClick={() => onOpen(stage.id)} title={stageTitle(stage)}>
          <span className="queue-strip-label">{STRIP_LABEL[stage.id] ?? stage.label}</span>
          <span className="queue-strip-count">{stage.id === "main" ? sha7(queue.green.sha) : stage.id === "promotion" && queue.running ? `#${queue.running.number}` : stage.count.toLocaleString()}</span>
        </button>
      ))}
      {queue.running ? <Progress elapsedMs={queue.running.elapsedMs} estimateMs={queue.running.estimateMs} /> : <span className="queue-strip-next">next {triggerText(queue.trigger)}</span>}
      {queue.blocker && (
        <span className="queue-strip-blocker" title={queue.blocker}>
          {queue.blocker}
        </span>
      )}
    </div>
  );
}

function stageTitle(stage: QueueStage): string {
  return [`${stage.label}: ${stage.count.toLocaleString()}`, stage.oldestMs !== undefined ? `oldest ${waitText(stage.oldestMs)}` : undefined, stage.reason, stage.note].filter(Boolean).join("\n");
}

function PromotionDetail({ state, queue, check, onSelectTask }: { state: RunState; queue: Queue; check: QueuePromotion; onSelectTask: (taskId: string) => void }) {
  const [allMerges, setAllMerges] = useState(false);
  useEffect(() => setAllMerges(false), [check.sha]);
  const merges = useMemo(() => mergesOf(state, check).reverse(), [state.lastSeq, check.sha, check.merges]);
  const shown = allMerges ? merges : merges.slice(0, MERGE_LIMIT);
  const state_ = outcome(check);
  return (
    <div className={`queue-detail is-${state_}`}>
      <div className="queue-detail-head">
        <span className={`queue-detail-result is-${state_}`}>{OUTCOME_LABEL[state_]}</span>
        <span className="queue-sha">{sha7(check.sha)}</span>
        <span>{plural(check.merges - (check.fromMerges ?? 0), "merge")} since green, {check.newMerges} new</span>
        {check.durationMs !== undefined && <span>{formatDuration(check.durationMs)}</span>}
        <span className="queue-detail-when">{timeOfDay(check.ts)}</span>
        {(check.reason === "idle" || check.reason === "completion") && <span className="queue-detail-when">{check.reason === "idle" ? "queue went idle" : "final check"}</span>}
      </div>
      {check.summary && <p className="queue-detail-summary">{check.summary}</p>}
      {check.classified && (
        <div className="queue-detail-row">
          <span className="queue-detail-label">Rerun on {sha7(check.classified.against)}</span>
          {check.classified.skipped ? (
            <span className="queue-muted">{check.classified.skipped}</span>
          ) : (
            <ul className="queue-classified">
              {check.classified.tests.map((test) => (
                <li key={test.id}>
                  <span className={`queue-verdict-tag is-${test.verdict}`}>{test.verdict}</span> <code>{test.id}</code>
                  {state.integrationGates.fixTasks?.[test.id] && <TaskLinks state={state} ids={[state.integrationGates.fixTasks[test.id]!]} onSelectTask={onSelectTask} />}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {check.answer ? (
        <div className="queue-detail-row">
          <span className="queue-detail-label">Planner r{check.answer.revision}</span>
          {check.answer.added.length > 0 ? <TaskLinks state={state} ids={check.answer.added} onSelectTask={onSelectTask} /> : <span className="queue-muted">no new tasks</span>}
          <p className="queue-detail-answer">{check.answer.summary}</p>
        </div>
      ) : (
        check.passed === false && (
          <div className="queue-detail-row">
            <span className="queue-detail-label">Planner</span>
            <span className="queue-muted">not reported</span>
          </div>
        )
      )}
      {merges.length > 0 && (
        <div className="queue-detail-row">
          <span className="queue-detail-label">Merges {merges.length.toLocaleString()}</span>
          <TaskLinks state={state} ids={shown.map((record) => record.taskId)} onSelectTask={onSelectTask} />
          {merges.length > shown.length && (
            <button type="button" className="link" onClick={() => setAllMerges(true)}>
              Show all
            </button>
          )}
        </div>
      )}
      {check.detail && (
        <details className="queue-output">
          <summary>{check.gate ?? "Output"}</summary>
          <pre>{check.detail}</pre>
        </details>
      )}
      {check.gates && check.gates.length > 0 && !check.detail && (
        <div className="queue-detail-row">
          <span className="queue-detail-label">Gates</span>
          <span className="queue-muted">{check.gates.join(", ")}</span>
        </div>
      )}
      {queue.running && check.running && queue.running.starved && <p className="queue-muted">Waiting for a heavy slot since {timeOfDay(new Date(queue.running.starved.sinceMs).toISOString())}</p>}
    </div>
  );
}

/** The stage worth opening first: the furthest one that is stuck, else the furthest with work. */
function defaultStage(queue: Queue): StageId {
  const stuck = [...queue.stages].reverse().find((stage) => stage.reason && stage.items.length > 0);
  return (stuck ?? [...queue.stages].reverse().find((stage) => stage.items.length > 0) ?? queue.stages[2]!).id;
}

function StageItems({ stage, nowMs, onSelectTask }: { stage: QueueStage; nowMs: number; onSelectTask: (taskId: string) => void }) {
  if (stage.id === "main") return null;
  return (
    <section className="queue-items">
      <h3 className="queue-lane-label">
        {stage.label} <span className="queue-muted">{stage.count > stage.items.length ? `${stage.items.length.toLocaleString()} of ${stage.count.toLocaleString()}` : stage.items.length.toLocaleString()}</span>
      </h3>
      {stage.items.length === 0 ? (
        <p className="queue-muted">Empty</p>
      ) : (
        <ul className="queue-item-list">
          {stage.items.map((item) => (
            <li key={item.key} className="queue-item">
              {item.taskId ? (
                <button type="button" className="link queue-item-label" onClick={() => onSelectTask(item.taskId!)}>
                  {item.label}
                </button>
              ) : (
                <span className="queue-item-label">{item.label}</span>
              )}
              <span className="queue-item-detail">{item.detail}</span>
              <span className="queue-item-wait">{item.since ? waitText(Math.max(0, nowMs - Date.parse(item.since))) : ""}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The run's pipeline from plan to main, each stage's items, and every promotion. */
export function QueueView({ state, queue, nowMs, stage: initialStage, onSelectTask }: { state: RunState; queue: Queue; nowMs: number; stage?: StageId; onSelectTask: (taskId: string) => void }) {
  const latestFailed = [...queue.history].reverse().find((check) => check.passed === false);
  const [picked, setPicked] = useState<string>();
  const [stageId, setStageId] = useState<StageId | undefined>(initialStage);
  useEffect(() => setStageId(initialStage), [initialStage]);
  const key = (check: QueuePromotion): string => `${check.sha}-${check.merges}`;
  const selected = queue.history.find((check) => key(check) === picked) ?? latestFailed ?? queue.history.at(-1);
  if (!queue.active) return <EmptyState title="Nothing queued yet" />;
  const Noun = queue.noun === "promotion" ? "Promotion" : "Check";
  const current = queue.stages.find((stage) => stage.id === (stageId ?? defaultStage(queue)))!;
  return (
    <div className="queue-view">
      {queue.health.length > 0 && (
        <ul className="queue-health" aria-label="Run health">
          {queue.health.map((finding) => (
            <li key={finding.id} className={`queue-health-item is-${finding.escalation?.status === "needs_human" ? "human" : finding.severity}`} title={finding.since ? `since ${timeOfDay(finding.since)}` : undefined}>
              <span className="queue-health-badge">{finding.escalation?.status === "needs_human" ? "Needs a human" : finding.severity === "critical" ? "Critical" : "Warning"}</span>
              <span className="queue-health-detector">{finding.detector.replace(/_/g, " ")}</span>
              <span className="queue-health-reason">
                {finding.reason}
                {finding.escalation && <span className="queue-health-escalation">{escalationText(finding.escalation)}</span>}
              </span>
            </li>
          ))}
        </ul>
      )}
      {queue.hold && (
        <div className="queue-hold">
          Fix-first hold since {timeOfDay(queue.hold.since)}: {queue.hold.reason}. {plural(queue.hold.held.length, "merge")} {queue.hold.held.length === 1 ? "waits" : "wait"} for a green promotion; fix tasks merge ahead.
        </div>
      )}
      {queue.blocker && <div className="queue-blocker">{queue.blocker}</div>}
      <ol className="queue-pipeline" aria-label="Pipeline">
        {queue.stages.map((stage) => (
          <li key={stage.id}>
            <button type="button" className={`queue-stage${stage.reason ? " is-stuck" : ""}${stage.id === current.id ? " is-active" : ""}${stage.count === 0 ? " is-empty" : ""}`} aria-pressed={stage.id === current.id} onClick={() => setStageId(stage.id)} title={stageTitle(stage)}>
              <span className="queue-stage-label">{stage.label}</span>
              <span className="queue-stage-count">{stage.id === "main" ? <span className="queue-sha is-green">{sha7(queue.green.sha)}</span> : stage.count.toLocaleString()}</span>
              <span className="queue-stage-wait">{stage.id === "main" ? `+${queue.untested.toLocaleString()} ahead` : stage.oldestMs !== undefined && stage.count > 0 ? `oldest ${waitText(stage.oldestMs)}` : "\u00a0"}</span>
              {stage.reason && <span className="queue-stage-reason">{stage.reason}</span>}
              {stage.note && <span className="queue-stage-note">{stage.note}</span>}
            </button>
          </li>
        ))}
      </ol>
      {queue.running && (
        <section className="queue-now">
          <h3 className="queue-lane-label">{`${Noun} #${queue.running.number}`}</h3>
          <span className="queue-sha">{sha7(queue.running.sha)}</span>
          <span className="queue-muted">{plural(queue.running.merges - (queue.running.fromMerges ?? 0), "merge")}</span>
          <Progress elapsedMs={queue.running.elapsedMs} estimateMs={queue.running.estimateMs} />
          {queue.running.gates && queue.running.gates.length > 0 && (
            <span className="queue-steps">
              {queue.running.gates.map((gate) => (
                <span key={gate} className="queue-step" title={gate}>
                  {gate.replace(/^command:\s*/, "")}
                </span>
              ))}
            </span>
          )}
          {queue.running.starved && <span className="queue-starved">waiting for a heavy slot</span>}
        </section>
      )}
      <div className="queue-body">
        {current.id === "main" || current.id === "promotion" ? null : <StageItems stage={current} nowMs={nowMs} onSelectTask={onSelectTask} />}
        {queue.history.length > 0 && (
          <section className="queue-history">
            <h3 className="queue-lane-label">
              {Noun}s <span className="queue-muted">{queue.failedInRow > 0 ? `${queue.failedInRow} failed in a row` : ""}</span>
            </h3>
            <div className="queue-history-table" role="listbox" aria-label={`${Noun}s`}>
              {[...queue.history].reverse().map((check) => {
                const result = outcome(check);
                const active = selected !== undefined && key(selected) === key(check);
                return (
                  <button key={key(check)} type="button" role="option" aria-selected={active} className={`queue-history-row${active ? " is-active" : ""}`} title={pillTitle(check, queue.noun)} onClick={() => setPicked(key(check))}>
                    <span className="queue-muted">{timeOfDay(check.ts)}</span>
                    <span className="queue-sha">{sha7(check.sha)}</span>
                    <span className="queue-history-merges">{check.merges.toLocaleString()} <span className="queue-muted">+{check.newMerges}</span></span>
                    <span className={`queue-verdict is-${result}`}>
                      {check.promoted ? "Promoted" : OUTCOME_LABEL[result]}
                      {check.failing ? <span className="queue-muted"> {check.failing} tests</span> : null}
                    </span>
                    <span className="queue-muted is-num">{check.running ? formatDuration(queue.running?.elapsedMs ?? 0) : check.durationMs !== undefined ? formatDuration(check.durationMs) : ""}</span>
                  </button>
                );
              })}
            </div>
            {selected && <PromotionDetail state={state} queue={queue} check={selected} onSelectTask={onSelectTask} />}
          </section>
        )}
      </div>
    </div>
  );
}
