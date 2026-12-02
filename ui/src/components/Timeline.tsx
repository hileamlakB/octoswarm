import { useEffect, useMemo, useRef, useState } from "react";
import type { AgentNode, RunState, UserAction } from "../../../src/state/run-state";
import { backendIdentity } from "../lib/backends";
import { agentDisplayStatus, formatClock, formatDuration, elapsed, kindDimmed, plural, roleLabel, statusLabel, type KindFilter } from "../lib/format";
import { PLANNER_TARGET } from "../../../src/events/types";
import { steerSenderTitle, steerStatusText, steerTargetTitle } from "./SteerBox";
import type { MessageFeed, MessageItem } from "../lib/messages";
import { routeText } from "./MessageRow";
import { BackendMark, EmptyState, StatusDot } from "./primitives";
import type { AgentGroup } from "../lib/grouping";
import { StatusMix } from "./GroupBoard";

interface TimelineProps {
  state: RunState;
  version: string;
  nowMs: number;
  selectedId?: string;
  onSelect: (agentId: string) => void;
  highlightBackend?: string;
  kindFilter?: KindFilter;
  feed?: MessageFeed;
  onOpenMessage?: (messageId: string) => void;
  /** Grouped: a header row per group, its agents under it while open. */
  groups?: AgentGroup[];
  isGroupOpen?: (group: AgentGroup) => boolean;
  onToggleGroup?: (groupId: string) => void;
  runningOnly?: boolean;
}

/** Messages marked on their sender's row; briefs and handoffs are the bar's ends already. */
const MARKED = new Set(["agents", "planner", "system"]);

type Row = { agent: AgentNode; depth: number; group?: undefined } | { group: AgentGroup; open: boolean; agent?: undefined };

function treeOrder(state: RunState, runningOnly = false): Row[] {
  const rows: Row[] = [];
  const visit = (id: string, depth: number): void => {
    const agent = state.agents[id];
    if (!agent) return;
    if (!runningOnly || agent.status === "running") rows.push({ agent, depth });
    for (const child of agent.children) visit(child, depth + 1);
  };
  for (const id of state.agentOrder) if (!state.agents[id]?.parentId) visit(id, 0);
  return rows;
}

function groupedOrder(state: RunState, groups: AgentGroup[], isOpen: (group: AgentGroup) => boolean): Row[] {
  const rows: Row[] = [];
  for (const group of groups) {
    const open = isOpen(group);
    rows.push({ group, open });
    if (!open) continue;
    for (const id of group.agentIds) {
      const agent = state.agents[id];
      if (agent) rows.push({ agent, depth: 1 });
    }
  }
  return rows;
}

/** Matches `.timeline-row` and `.timeline-header` heights in styles.css. */
const ROW_HEIGHT = 34;
const HEADER_HEIGHT = 32;
/** Rows drawn above and below the visible ones. */
const OVERSCAN = 12;

/** The rows in view of the scrolled element `ref` points at, updated at most once per frame. */
function useVisibleRows(count: number, shown: boolean): { ref: React.RefObject<HTMLDivElement | null>; first: number; last: number } {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 1200 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    let frame = 0;
    const measure = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setView({ top: element.scrollTop, height: element.clientHeight }));
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, [shown]);
  const first = Math.max(0, Math.floor((view.top - HEADER_HEIGHT) / ROW_HEIGHT) - OVERSCAN);
  const last = Math.min(count, Math.ceil((view.top + view.height) / ROW_HEIGHT) + OVERSCAN);
  return { ref, first, last };
}

function tickStep(spanMs: number): number {
  const minutes = spanMs / 60_000;
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 240];
  return (steps.find((step) => minutes / step <= 10) ?? 480) * 60_000;
}

export function Timeline({ state, version, nowMs, selectedId, onSelect, highlightBackend, kindFilter, feed, onOpenMessage, groups, isGroupOpen, onToggleGroup, runningOnly }: TimelineProps) {
  const rows = useMemo(() => (groups && isGroupOpen ? groupedOrder(state, groups, isGroupOpen) : treeOrder(state, runningOnly)), [version, groups, isGroupOpen, runningOnly]);
  const visible = useVisibleRows(rows.length, Boolean(state.startedAt));
  const sent = useMemo(() => {
    const bySender = new Map<string, MessageItem[]>();
    for (const item of feed?.items ?? []) {
      if (!MARKED.has(item.family)) continue;
      const list = bySender.get(item.from) ?? [];
      list.push(item);
      bySender.set(item.from, list);
    }
    return bySender;
  }, [feed]);
  const userMessages = useMemo(() => new Map((feed?.items ?? []).filter((item) => item.from === "user").map((item) => [item.id, item])), [feed]);
  const dimmed = (agent: AgentNode): boolean => (highlightBackend !== undefined && agent.backend !== highlightBackend && agent.role !== "orchestrator") || kindDimmed(agent, kindFilter);
  if (!state.startedAt) return <EmptyState title="Not started" />;
  const shownRows = rows.slice(visible.first, visible.last);
  const start = Date.parse(state.startedAt);
  const end = Math.max(nowMs, start + 60_000);
  const span = end - start;
  const step = tickStep(span);
  const ticks: number[] = [];
  for (let t = 0; t <= span; t += step) ticks.push(t);
  const pct = (ms: number): number => Math.min(100, Math.max(0, ((ms - start) / span) * 100));
  const integrationMerges = state.merges.filter((record) => !record.into);
  const actions = shownActions(state);

  const resumeLines = state.resumes.map((resume) => (
    <span
      key={`resume-${resume.seq}`}
      className="timeline-grid is-resume"
      style={{ left: `${pct(Date.parse(resume.ts))}%` }}
      title={`${formatClock(Date.parse(resume.ts) - start)} resumed after an interruption: ${resume.interrupted} agents restarted${resume.orphans ? `, ${resume.orphans} leftover processes stopped` : ""}`}
    />
  ));
  const pressureLines = (state.resources?.admissions ?? []).map((change) => (
    <span
      key={`pressure-${change.seq}`}
      className={`timeline-grid is-pressure is-${change.level}`}
      style={{ left: `${pct(Date.parse(change.ts))}%` }}
      title={`${formatClock(Date.parse(change.ts) - start)} ${change.level === "ok" ? "memory recovered; queued agents start" : change.level === "hard" ? "at the memory limit; heavy commands wait too" : "near the memory limit; new agents wait"}: ${change.reason}`}
    />
  ));
  const oomLines = (state.resources?.oomKills ?? []).map((kill) => (
    <span
      key={`oom-${kill.seq}`}
      className="timeline-grid is-oom"
      style={{ left: `${pct(Date.parse(kill.ts))}%` }}
      title={`${formatClock(Date.parse(kill.ts) - start)} ${kill.agentId ? `${kill.agentId}'s process was killed for memory; it resumes when memory allows` : `out-of-memory killer: ${plural(kill.count, "process", "processes")} killed${kill.processes?.length ? ` (${kill.processes.map((item) => item.name).join(", ")})` : ""}`}`}
    />
  ));

  return (
    <div className="timeline" ref={visible.ref}>
      <div className="timeline-header">
        <div className="timeline-label-col" />
        <div className="timeline-axis">
          {ticks.map((tick) => (
            <span key={tick} className="timeline-tick" style={{ left: `${(tick / span) * 100}%` }}>
              {formatClock(tick)}
            </span>
          ))}
        </div>
      </div>
      <div className="timeline-body">
        {visible.first > 0 && <div aria-hidden="true" style={{ height: visible.first * ROW_HEIGHT }} />}
        {shownRows.map((row) => {
          if (row.group) {
            const { group, open } = row;
            const from = pct(Date.parse(group.startedAt));
            const to = pct(group.endedAt ? Date.parse(group.endedAt) : nowMs);
            const status = group.counts.running > 0 ? "running" : group.counts.attention > 0 ? "failed" : group.counts.done > 0 ? "done" : "cancelled";
            return (
              <div key={`group:${group.id}`} className={`timeline-row timeline-group-row${open ? " is-open" : ""}`} role="button" tabIndex={0} aria-expanded={open} onClick={() => onToggleGroup?.(group.id)} onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onToggleGroup?.(group.id);
                }
              }}>
                <div className="timeline-label-col" style={{ paddingLeft: 12 }}>
                  <span className="group-chevron" aria-hidden="true" />
                  <span className="timeline-name" title={group.detail ? `${group.label} (${group.detail})` : group.label}>
                    {group.label}
                  </span>
                  <span className="timeline-group-count">{group.agentIds.length.toLocaleString()}</span>
                  <StatusMix counts={group.counts} />
                </div>
                <div className="timeline-track">
                  {ticks.map((tick) => (
                    <span key={tick} className="timeline-grid" style={{ left: `${(tick / span) * 100}%` }} />
                  ))}
                  <div className={`timeline-bar timeline-group-bar is-${status}`} style={{ left: `${from}%`, width: `${Math.max(0.4, to - from)}%` }} title={`${group.label}: ${plural(group.agentIds.length, "agent")}, ${formatDuration(elapsed(group.startedAt, group.endedAt, nowMs))}`} />
                </div>
              </div>
            );
          }
          const { agent, depth } = row;
          const status = agentDisplayStatus(agent.status);
          const from = pct(Date.parse(agent.spawnedAt));
          const to = pct(agent.finishedAt ? Date.parse(agent.finishedAt) : nowMs);
          const toolTicks = agent.transcript.filter((item) => item.kind === "tool");
          return (
            <div
              key={agent.id}
              className={`timeline-row${agent.id === selectedId ? " is-selected" : ""}${dimmed(agent) ? " is-dimmed" : ""}`}
              role="button"
              tabIndex={0}
              aria-pressed={agent.id === selectedId}
              onClick={() => onSelect(agent.id)}
              onKeyDown={(event) => {
                if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelect(agent.id);
                }
              }}
            >
              <div className="timeline-label-col" style={{ paddingLeft: 16 + depth * 16 }}>
                <StatusDot status={status} />
                <span className="timeline-name" title={agent.role === "orchestrator" ? agent.title : `${agent.title}, ${roleLabel(agent.role).toLowerCase()} on ${backendIdentity(agent.backend).label}, ${agent.model}`}>
                  {agent.title}
                </span>
                {agent.role !== "orchestrator" && <BackendMark backend={agent.backend} showLabel={false} />}
              </div>
              <div className="timeline-track">
                {ticks.map((tick) => (
                  <span key={tick} className="timeline-grid" style={{ left: `${(tick / span) * 100}%` }} />
                ))}
                {resumeLines}
                {pressureLines}
                {oomLines}
                <div
                  className={`timeline-bar is-${status}${agent.status === "running" ? " is-live" : ""}`}
                  style={{ left: `${from}%`, width: `${Math.max(0.4, to - from)}%` }}
                  title={`${agent.title}: ${statusLabel(agent.status)}, ${formatDuration(elapsed(agent.spawnedAt, agent.finishedAt, nowMs))}`}
                >
                  {toolTicks.map((item) => {
                    const at = pct(Date.parse(item.ts));
                    const left = to > from ? ((at - from) / (to - from)) * 100 : 0;
                    return <span key={item.seq} className="timeline-tool" style={{ left: `${left}%` }} />;
                  })}
                </div>
                {(sent.get(agent.id) ?? []).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`timeline-msg fam-${item.family} is-${item.status.state}`}
                    style={{ left: `${pct(Date.parse(item.ts))}%` }}
                    title={`${formatClock(Date.parse(item.ts) - start)} ${routeText(state, item)}: ${item.subject ?? item.body.slice(0, 120)} (${item.status.text.toLowerCase()})`}
                    aria-label={`Message: ${routeText(state, item)}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenMessage?.(item.id);
                    }}
                  />
                ))}
                {state.wip
                  .filter((checkpoint) => checkpoint.agentId === agent.id)
                  .map((checkpoint) => (
                    <span
                      key={checkpoint.seq}
                      className="timeline-merge merge-skipped"
                      style={{ left: `${pct(Date.parse(checkpoint.ts))}%` }}
                      title={`${formatClock(Date.parse(checkpoint.ts) - start)} work in progress saved (${checkpoint.sha.slice(0, 7)})${checkpoint.pushed ? ", pushed" : ""}`}
                    />
                  ))}
              </div>
            </div>
          );
        })}
        {visible.last < rows.length && <div aria-hidden="true" style={{ height: (rows.length - visible.last) * ROW_HEIGHT }} />}
        {integrationMerges.length > 0 && (
          <div className="timeline-row integration-row">
            <div className="timeline-label-col" style={{ paddingLeft: 16 }}>
              <span className="integration-glyph" aria-hidden="true" />
              <span className="timeline-name">Integration branch{state.landed ? `, landed on ${state.landed.branch}` : ""}</span>
            </div>
            <div className="timeline-track">
              {ticks.map((tick) => (
                <span key={tick} className="timeline-grid" style={{ left: `${(tick / span) * 100}%` }} />
              ))}
              {integrationMerges.map((record) => {
                const worker = record.agentId ?? state.tasks[record.taskId]?.agentIds.at(-1);
                const label = `${record.status} ${record.taskId}${record.sha ? ` (${record.sha.slice(0, 7)})` : ""}${record.detail ? `: ${record.detail}` : ""}`;
                return (
                  <button
                    key={record.seq}
                    type="button"
                    className={`timeline-merge merge-${record.status}`}
                    style={{ left: `${pct(Date.parse(record.ts))}%` }}
                    title={`${formatClock(Date.parse(record.ts) - start)} ${label}`}
                    onClick={() => worker && onSelect(worker)}
                  />
                );
              })}
            </div>
          </div>
        )}
        {(state.answers.length > 0 || state.steers.length > 0 || actions.length > 0) && (
          <div className="timeline-row user-row">
            <div className="timeline-label-col" style={{ paddingLeft: 16 }}>
              <span className="user-glyph" aria-hidden="true" />
              <span className="timeline-name">You</span>
            </div>
            <div className="timeline-track">
              {ticks.map((tick) => (
                <span key={tick} className="timeline-grid" style={{ left: `${(tick / span) * 100}%` }} />
              ))}
              {state.answers.map((answer) => {
                const worker = answer.taskId ? state.tasks[answer.taskId]?.agentIds.at(-1) : undefined;
                return (
                  <button
                    key={answer.answerId}
                    type="button"
                    className={`timeline-answer answer-${answer.action}`}
                    style={{ left: `${pct(Date.parse(answer.ts))}%` }}
                    title={`${formatClock(Date.parse(answer.ts) - start)} ${answer.action} ${answer.taskId ?? answer.questionRef ?? ""}: ${answer.text}`}
                    onClick={() => (onOpenMessage && userMessages.has(`answer:${answer.answerId}`) ? onOpenMessage(`answer:${answer.answerId}`) : worker && onSelect(worker))}
                  />
                );
              })}
              {state.steers.map((steer) => {
                const clock = formatClock(Date.parse(steer.ts) - start);
                if (steer.task) {
                  const taskId = steer.tasks?.[0];
                  const worker = taskId ? state.tasks[taskId]?.agentIds.at(-1) : undefined;
                  const placed = taskId ? `added as ${steer.tasks?.join(", ")}` : steer.task.mode === "direct" ? "waiting to start" : steerStatusText(state, steer).toLowerCase();
                  return (
                    <button
                      key={steer.steerId}
                      type="button"
                      className={`timeline-task${taskId ? " is-placed" : ""}`}
                      style={{ left: `${pct(Date.parse(steer.ts))}%` }}
                      title={`${clock} Task request "${steer.task.title}" (${placed})`}
                      onClick={() => (onOpenMessage && userMessages.has(steer.steerId) ? onOpenMessage(steer.steerId) : onSelect(worker ?? steer.handled?.agentId ?? latestPlanner(state) ?? steer.agentId))}
                    />
                  );
                }
                return (
                  <button
                    key={steer.steerId}
                    type="button"
                    className={`timeline-answer timeline-steer steer-${steer.status}`}
                    style={{ left: `${pct(Date.parse(steer.ts))}%` }}
                    title={`${clock} ${steerSenderTitle(state, steer)} → ${steerTargetTitle(state, steer)} (${steerStatusText(state, steer).toLowerCase()}): ${steer.text}`}
                    onClick={() =>
                      onOpenMessage && userMessages.has(steer.steerId)
                        ? onOpenMessage(steer.steerId)
                        : onSelect(steer.agentId === PLANNER_TARGET ? (steer.handled?.agentId ?? latestPlanner(state) ?? steer.agentId) : steer.agentId)
                    }
                  />
                );
              })}
              {actions.map((action) => (
                <span
                  key={action.seq}
                  className={`timeline-action action-${action.kind}`}
                  style={{ left: `${pct(Date.parse(action.ts))}%` }}
                  title={`${formatClock(Date.parse(action.ts) - start)} ${actionTitle(action)}`}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Starts, resumes and stops someone asked for, except the plain CLI start every run has. */
function shownActions(state: RunState): UserAction[] {
  return state.userActions.filter((action) => action.actor !== undefined && (action.kind !== "launch" || action.actor.via === "dashboard"));
}

function actionTitle(action: UserAction): string {
  const verb = action.kind === "launch" ? "Started" : action.kind === "resume" ? "Resumed" : action.immediate ? "Stopped now" : "Stopped";
  const actor = action.actor;
  if (!actor) return verb;
  const who = [actor.user, actor.via === "dashboard" ? actor.client : actor.host].filter(Boolean).join(", ");
  return `${verb} from the ${actor.via === "dashboard" ? "dashboard" : "command line"}${who ? ` (${who})` : ""}`;
}

function latestPlanner(state: RunState): string | undefined {
  return [...state.agentOrder].reverse().find((id) => state.agents[id]?.role === "planner");
}
