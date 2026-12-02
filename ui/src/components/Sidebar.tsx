import type { ReactNode } from "react";
import type { RunState } from "../../../src/state/run-state";
import { PRODUCT_TITLE, PRODUCT_VERSION } from "../../../src/name";
import type { RunSummary, ServerInfo } from "../lib/api";
import type { Theme } from "../lib/theme";
import { needsLabel, shortDateTime, statusLabel } from "../lib/format";
import { runDisplayStatus } from "./PageHeader";
import { ChevronDownIcon, DagIcon, GoalIcon, GraphIcon, InboxIcon, LockIcon, Logo, MemoryIcon, MessageIcon, MoonIcon, QueueIcon, RequestIcon, ResultIcon, SunIcon, TimelineIcon } from "./Icons";
import { SimulatedTag, StatusDot } from "./primitives";
import { MediaIcon } from "./Artifacts";

export type View = "goal" | "inbox" | "requests" | "graph" | "tasks" | "queue" | "timeline" | "memory" | "messages" | "locks" | "gallery" | "result" | "needs";

export const VIEWS: { id: View; label: string; icon: () => ReactNode }[] = [
  { id: "goal", label: "Goal", icon: GoalIcon },
  { id: "inbox", label: "Inbox", icon: InboxIcon },
  { id: "requests", label: "Requests", icon: RequestIcon },
  { id: "graph", label: "Agents", icon: GraphIcon },
  { id: "tasks", label: "Tasks", icon: DagIcon },
  { id: "queue", label: "Queue", icon: QueueIcon },
  { id: "timeline", label: "Timeline", icon: TimelineIcon },
  { id: "memory", label: "Memory", icon: MemoryIcon },
  { id: "messages", label: "Messages", icon: MessageIcon },
  { id: "locks", label: "Locks", icon: LockIcon },
  { id: "gallery", label: "Gallery", icon: MediaIcon },
  { id: "result", label: "Result", icon: ResultIcon },
];

interface SidebarProps {
  info?: ServerInfo;
  runs: RunSummary[];
  runId?: string;
  onRunChange: (runId: string) => void;
  state: RunState;
  view: View;
  onViewChange: (view: View) => void;
  theme: Theme;
  onToggleTheme: () => void;
  /** Blocked tasks plus decisions still waiting. */
  needsYou: number;
  /** The view has something to show (decisions going ahead with a default, notes) even when nothing is waiting. */
  needsAvailable?: boolean;
  /** Agents' messages to the human not marked read. */
  inboxUnread?: number;
  /** Resource requests waiting for the human. */
  requestsOpen?: number;
}

export function Sidebar({ info, runs, runId, onRunChange, state, view, onViewChange, theme, onToggleTheme, needsYou, needsAvailable, inboxUnread = 0, requestsOpen = 0 }: SidebarProps) {
  const current = runs.find((run) => run.runId === runId);
  // The run list is fetched once; the open run's status comes from its live event stream.
  const status = current && state.runId === current.runId ? state.status : current?.status;
  return (
    <aside className="sidebar">
      <div className="sidebar-brand">
        <Logo />
        <span className="brand-name">{info?.title ?? PRODUCT_TITLE}</span>
      </div>

      <label className="run-picker" title={current?.title}>
        <span className="run-picker-text">
          <span className="run-picker-goal">{current ? current.title : "No run selected"}</span>
          <span className="run-picker-meta">
            {current && status ? (
              <>
                <StatusDot status={runDisplayStatus(status)} />
                <span>{statusLabel(status)}</span>
                <span className="run-picker-date">{shortDateTime(current.startedAt)}</span>
              </>
            ) : (
              <span>{runs.length === 1 ? "1 run" : `${runs.length} runs`}</span>
            )}
          </span>
          {current?.simulated && <SimulatedTag />}
        </span>
        <ChevronDownIcon />
        <select aria-label="Switch run" value={runId ?? ""} onChange={(event) => onRunChange(event.target.value)}>
          {runs.map((run) => (
            <option key={run.runId} value={run.runId}>
              {run.title} ({shortDateTime(run.startedAt)}){run.simulated ? ", simulated" : ""}
            </option>
          ))}
        </select>
      </label>

      <nav className="sidebar-nav" aria-label="Views">
        {(needsYou > 0 || needsAvailable || view === "needs") && (
          <button
            type="button"
            className={`nav-item nav-needs${view === "needs" ? " is-active" : ""}${needsYou > 0 ? " has-items" : ""}`}
            aria-current={view === "needs" ? "page" : undefined}
            onClick={() => onViewChange("needs")}
          >
            <StatusDot status={needsYou > 0 ? "blocked" : "queued"} label="" live={needsYou > 0} />
            <span>{needsLabel(state?.autonomy)}</span>
            {needsYou > 0 && <span className="nav-count">{needsYou}</span>}
          </button>
        )}
        {VIEWS.map((item) => (
          <button
            key={item.id}
            type="button"
            className={`nav-item${view === item.id ? " is-active" : ""}`}
            aria-current={view === item.id ? "page" : undefined}
            onClick={() => onViewChange(item.id)}
          >
            <item.icon />
            <span>{item.label}</span>
            {item.id === "inbox" && inboxUnread > 0 && <span className="nav-count is-inbox">{inboxUnread}</span>}
            {item.id === "requests" && requestsOpen > 0 && <span className="nav-count is-requests">{requestsOpen}</span>}
          </button>
        ))}
      </nav>

      <div className="sidebar-footer">
        <span className="sidebar-mode">
          {info?.mode === "live" ? <span className="live-dot" aria-hidden="true" /> : null}
          {info?.mode === "live" ? "Live" : "Recorded run"}
          <span className="sidebar-version">v{info?.version ?? PRODUCT_VERSION}</span>
        </span>
        <button
          type="button"
          className="icon-button"
          onClick={onToggleTheme}
          aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"}
          title={theme === "dark" ? "Light theme" : "Dark theme"}
        >
          {theme === "dark" ? <SunIcon /> : <MoonIcon />}
        </button>
      </div>
    </aside>
  );
}
