import type { ReactNode } from "react";
import { agentCounts, type RunState } from "../../../src/state/run-state";
import { backendIdentity, backendTotals } from "../lib/backends";
import { agentCountText, formatCost, formatTokens, plural, type DisplayStatus, type KindFilter } from "../lib/format";
import { useFollowAgents, useGraphDirection, useHideAbandoned, useMotion } from "../lib/graphPrefs";
import { AgentAvatar } from "./AgentAvatar";
import { Popover } from "./Popover";
import { BackendMark } from "./primitives";
import { GROUP_OPTIONS } from "../lib/grouping";

const STATUSES: { status: DisplayStatus; label: string }[] = [
  { status: "queued", label: "Queued" },
  { status: "running", label: "Running" },
  { status: "blocked", label: "Blocked" },
  { status: "done", label: "Done" },
  { status: "failed", label: "Failed" },
  { status: "cut_off", label: "Cut off" },
];

const EDGE_LEGEND: { kind: string; label: string }[] = [
  { kind: "spawn", label: "Brief sent" },
  { kind: "result", label: "Result returned" },
  { kind: "message fam-agents", label: "Agent message" },
  { kind: "message fam-planner", label: "Planner forward" },
  { kind: "merge", label: "Merged" },
  { kind: "dependency", label: "Waits for" },
];

function EdgeSample({ kind }: { kind: string }) {
  if (kind === "merge") {
    return (
      <svg className="edge-sample flow-merge" width="28" height="10" viewBox="0 0 28 10" aria-hidden="true">
        <line x1="1" y1="5" x2="27" y2="5" />
        <circle cx="14" cy="5" r="3.5" />
      </svg>
    );
  }
  return (
    <svg className={`edge-sample flow-${kind}`} width="28" height="10" viewBox="0 0 28 10" aria-hidden="true">
      <line x1="1" y1="5" x2="21" y2="5" />
      {(kind === "spawn" || kind === "result") && <circle className="edge-sample-packet" cx="12" cy="5" r="2.4" />}
      <polygon points="20,1.5 26,5 20,8.5" />
    </svg>
  );
}

function Legend({ edges }: { edges: boolean }) {
  return (
    <Popover label="Legend" panelClassName="legend">
      <div className="legend-group">
        {STATUSES.map((item) => (
          <span key={item.status} className="legend-item">
            <AgentAvatar backend="claude-code" status={item.status} size="sm" />
            {item.label}
          </span>
        ))}
      </div>
      {edges && (
        <div className="legend-group">
          {EDGE_LEGEND.map((item) => (
            <span key={item.kind} className="legend-item">
              <EdgeSample kind={item.kind} />
              {item.label}
            </span>
          ))}
        </div>
      )}
    </Popover>
  );
}

/** A checkbox row in the View menu, with an optional quiet note under the label. */
function Option({ on, onChange, title, note, children }: { on: boolean; onChange: (value: boolean) => void; title?: string; note?: ReactNode; children: string }) {
  return (
    <label className="view-option" title={title}>
      <input type="checkbox" checked={on} onChange={(event) => onChange(event.target.checked)} />
      <span className="view-option-text">
        {children}
        {note && <span className="view-option-note">{note}</span>}
      </span>
    </label>
  );
}

function DirectionToggle() {
  const [direction, setDirection] = useGraphDirection();
  return (
    <div className="view-row">
      <span>Layout</span>
      <div className="segmented" role="group" aria-label="Layout direction">
        <button type="button" className={direction === "LR" ? "is-on" : ""} aria-pressed={direction === "LR"} onClick={() => setDirection("LR")}>
          Left to right
        </button>
        <button type="button" className={direction === "TB" ? "is-on" : ""} aria-pressed={direction === "TB"} onClick={() => setDirection("TB")}>
          Top down
        </button>
      </div>
    </div>
  );
}

function MotionToggle() {
  const [motion, setMotion] = useMotion();
  return (
    <Option on={motion} onChange={setMotion}>
      Animations
    </Option>
  );
}

function FollowToggle() {
  const [follow, setFollow] = useFollowAgents();
  return (
    <Option on={follow} onChange={setFollow}>
      Follow new agents
    </Option>
  );
}

function oldAttemptsNote({ hidden, folded, noun }: OldAttemptCounts): string {
  const parts = [hidden > 0 ? `${hidden.toLocaleString()} hidden` : "", folded > 0 ? `${folded.toLocaleString()} ${noun === "message" ? "moved" : "folded"}` : ""];
  return parts.filter(Boolean).join(", ");
}

/** "Hide old attempts", with how much it hides or folds while on. */
function AbandonedToggle({ counts }: { counts: OldAttemptCounts }) {
  const [hide, setHide] = useHideAbandoned();
  return (
    <Option
      on={hide}
      onChange={setHide}
      note={hide && counts.hidden + counts.folded > 0 ? oldAttemptsNote(counts) : undefined}
      title="Show each task once, as its latest attempt"
    >
      Hide old attempts
    </Option>
  );
}

interface OldAttemptCounts {
  /** Abandoned, left out. */
  hidden: number;
  /** Earlier attempts (or their messages) folded into the attempt that continued them. */
  folded: number;
  noun: string;
}

interface GraphToolbarProps {
  /** A heading, or a custom element such as view tabs. */
  title: ReactNode;
  state: RunState;
  /** Which controls apply to the current view. */
  controls: { backends: boolean; flows: boolean; legend: boolean };
  showDependencies: boolean;
  onDependencies: (value: boolean) => void;
  showMemory: boolean;
  onMemory: (value: boolean) => void;
  highlightBackend?: string;
  onHighlightBackend: (backend: string | undefined) => void;
  kindFilter?: KindFilter;
  onKindFilter?: (filter: KindFilter) => void;
  messagesOnly?: boolean;
  onMessagesOnly?: (value: boolean) => void;
  /** Shows the "Hide old attempts" toggle, with what it hides and folds in this view. */
  abandoned?: OldAttemptCounts;
  /** Shows the "Group by" select, with `groupOptions` (agent groupings by default). */
  groupBy?: string;
  onGroupBy?: (value: string) => void;
  groupOptions?: readonly { id: string; label: string }[];
  /** Shows "Running only". */
  runningOnly?: boolean;
  onRunningOnly?: (value: boolean) => void;
}

const KINDS: { id: KindFilter; label: string; title: string }[] = [
  { id: "all", label: "All", title: "Every agent" },
  { id: "managed", label: "Managed", title: "Workers and agents started with spawn: own process, worktree, gates and merge" },
  { id: "in-process", label: "In-process", title: "Subagents running inside another agent's process" },
];

export function GraphToolbar(props: GraphToolbarProps) {
  const { title, state, controls, highlightBackend, onHighlightBackend } = props;
  const backends = controls.backends ? backendTotals(state) : [];
  const counts = agentCounts(state);
  const kindCount = (id: KindFilter): number => (id === "managed" ? counts.managed : id === "in-process" ? counts.inProcess : counts.managed + counts.inProcess);
  return (
    <div className="toolbar" role="toolbar" aria-label="View controls">
      {typeof title === "string" ? <h2 className="toolbar-title">{title}</h2> : title}
      {backends.length > 1 && (
        <div className="segmented" role="group" aria-label="Highlight a backend">
          <button type="button" className={!highlightBackend ? "is-on" : ""} aria-pressed={!highlightBackend} onClick={() => onHighlightBackend(undefined)}>
            All
          </button>
          {backends.map((totals) => {
            const active = highlightBackend === totals.backend;
            return (
              <button
                key={totals.backend}
                type="button"
                className={active ? "is-on" : ""}
                aria-pressed={active}
                title={`${backendIdentity(totals.backend).label}: ${plural(totals.agents, "agent")}, ${formatTokens(totals.tokens)} tokens, ${formatCost(totals.costUsd)}`}
                onClick={() => onHighlightBackend(active ? undefined : totals.backend)}
              >
                <BackendMark backend={totals.backend} />
              </button>
            );
          })}
        </div>
      )}
      {controls.backends && props.onKindFilter && counts.managed + counts.inProcess > 0 && (
        <div className="segmented kind-filter" role="group" aria-label={`Filter by kind: ${agentCountText(counts)}`} title={agentCountText(counts)}>
          {KINDS.map((item) => {
            const active = (props.kindFilter ?? "all") === item.id;
            return (
              <button key={item.id} type="button" className={active ? "is-on" : ""} aria-pressed={active} title={item.title} onClick={() => props.onKindFilter?.(item.id)}>
                {item.label}
                <span className="filter-count">{kindCount(item.id).toLocaleString()}</span>
              </button>
            );
          })}
        </div>
      )}
      <div className="toolbar-right">
        {props.groupBy && props.onGroupBy && (
          <label className="group-by">
            <span className="group-by-label">Group</span>
            <select className="group-by-select" value={props.groupBy} onChange={(event) => props.onGroupBy?.(event.target.value)}>
              {(props.groupOptions ?? GROUP_OPTIONS).map((option) => (
                <option key={option.id} value={option.id}>
                  {option.id === "none" ? "None" : option.label}
                </option>
              ))}
            </select>
          </label>
        )}
        {props.onRunningOnly && (
          <label className="running-only">
            <input type="checkbox" checked={props.runningOnly ?? false} onChange={(event) => props.onRunningOnly?.(event.target.checked)} />
            Running only
          </label>
        )}
        {(props.abandoned || controls.flows) && (
          <Popover label="View" panelClassName="view-menu">
            {controls.flows && <DirectionToggle />}
            {props.abandoned && <AbandonedToggle counts={props.abandoned} />}
            {controls.flows && (
              <>
                <Option on={props.showDependencies} onChange={props.onDependencies}>
                  Dependencies
                </Option>
                <Option on={props.showMemory} onChange={props.onMemory}>
                  Memory flow
                </Option>
                {props.onMessagesOnly && (
                  <Option on={props.messagesOnly ?? false} onChange={props.onMessagesOnly}>
                    Messages only
                  </Option>
                )}
                <MotionToggle />
                <FollowToggle />
              </>
            )}
          </Popover>
        )}
        {controls.legend && <Legend edges={controls.flows} />}
      </div>
    </div>
  );
}
