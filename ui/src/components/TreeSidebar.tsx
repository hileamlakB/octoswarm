import { useMemo, useState, type ReactNode } from "react";
import type { AgentStatus } from "../../../src/events/types";
import type { AgentBrief, Overview, ProjectRunSummary, ProjectStatus, ProjectSummary } from "../../../src/projects/types";
import { isActiveStatus } from "../../../src/projects/types";
import { PRODUCT_TITLE, PRODUCT_VERSION } from "../../../src/name";
import type { ServerInfo } from "../lib/api";
import { backendIdentity } from "../lib/backends";
import { agentDisplayStatus, needsLabel, projectDisplayStatus, relativeTime } from "../lib/format";
import { navigate, RouteLink, sameTarget, togglePin, type LogTarget, type Route } from "../lib/router";
import type { Theme } from "../lib/theme";
import { ChevronIcon, Logo, MoonIcon, PlusIcon, SunIcon } from "./Icons";
import { useLaunch } from "../lib/launch";
import { StatsText } from "./ProjectCells";
import { StatusDot } from "./primitives";
import { VIEWS } from "./Sidebar";

const RUNS_SHOWN = 5;

type Filter = "all" | "active" | "attention" | "finished";
const FILTERS: { id: Filter; label: string; match: (status: ProjectStatus) => boolean }[] = [
  { id: "all", label: "All", match: () => true },
  { id: "active", label: "Running", match: (status) => isActiveStatus(status) },
  { id: "attention", label: "Needs you", match: (status) => status === "needs-you" || status === "blocked" || status === "failed" },
  { id: "finished", label: "Done", match: (status) => status === "done" || status === "stopped" || status === "idle" },
];

interface TreeSidebarProps {
  info?: ServerInfo;
  overview?: Overview;
  connection?: string;
  route: Route;
  nowMs: number;
  theme: Theme;
  onToggleTheme: () => void;
}

const NEEDS = { id: "needs", label: "Needs you", icon: () => <StatusDot status="blocked" label="" /> } as const;

/** Running work first, then by name: the tree keeps its order as activity comes in. */
function byActivityThenName(a: ProjectSummary, b: ProjectSummary): number {
  const active = Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status));
  return active !== 0 ? active : a.name.localeCompare(b.name);
}

function words(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function hit(text: string, terms: string[]): boolean {
  const lower = text.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

/** Agents in spawn order with subagents right under their parent, and their depth. */
function agentRows(agents: AgentBrief[]): { agent: AgentBrief; depth: number }[] {
  const byParent = new Map<string | undefined, AgentBrief[]>();
  const ids = new Set(agents.map((agent) => agent.id));
  for (const agent of agents) {
    const parent = agent.parentId && ids.has(agent.parentId) ? agent.parentId : undefined;
    byParent.set(parent, [...(byParent.get(parent) ?? []), agent]);
  }
  const rows: { agent: AgentBrief; depth: number }[] = [];
  const walk = (parent: string | undefined, depth: number): void => {
    for (const agent of byParent.get(parent) ?? []) {
      rows.push({ agent, depth });
      walk(agent.id, depth + 1);
    }
  };
  walk(undefined, 0);
  return rows;
}

function PinButton({ target, pins }: { target: LogTarget; pins: LogTarget[] }) {
  const pinned = pins.some((pin) => sameTarget(pin, target));
  return (
    <button
      type="button"
      className={`tree-pin${pinned ? " is-on" : ""}`}
      onClick={(event) => {
        event.stopPropagation();
        togglePin(target);
      }}
      aria-pressed={pinned}
      aria-label={pinned ? "Unpin" : "Pin to split view"}
      title={pinned ? "Unpin" : "Pin to split view"}
    >
      <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
        <path d="M6 2h4l-.6 4 2.6 2.5H4L6.6 6zM8 8.5V14" strokeLinejoin="round" strokeLinecap="round" />
      </svg>
    </button>
  );
}

function Caret({ open, onClick, label }: { open: boolean; onClick: () => void; label: string }) {
  return (
    <button
      type="button"
      className={`tree-caret${open ? " is-open" : ""}`}
      aria-expanded={open}
      aria-label={open ? `Collapse ${label}` : `Expand ${label}`}
      onClick={(event) => {
        event.stopPropagation();
        onClick();
      }}
    >
      <ChevronIcon />
    </button>
  );
}

function Row({ route, active, depth, children, caret, pin, title }: { route: Route; active: boolean; depth: number; children: ReactNode; caret?: ReactNode; pin?: ReactNode; title?: string }) {
  return (
    <div className={`tree-row${active ? " is-active" : ""}`} style={{ paddingLeft: 6 + depth * 14 }}>
      <span className="tree-caret-slot">{caret}</span>
      <RouteLink route={route} className="tree-link" title={title}>
        {children}
      </RouteLink>
      {pin}
    </div>
  );
}

export function TreeSidebar({ info, overview, connection, route, nowMs, theme, onToggleTheme }: TreeSidebarProps) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [toggled, setToggled] = useState<Map<string, boolean>>(new Map());
  const pins = route.pins ?? [];
  const terms = words(query);
  const launch = useLaunch();

  const isOpen = (key: string, byDefault: boolean): boolean => toggled.get(key) ?? byDefault;
  const toggle = (key: string, byDefault: boolean): void => setToggled(new Map(toggled).set(key, !isOpen(key, byDefault)));

  const projects = useMemo(() => {
    const match = FILTERS.find((item) => item.id === filter)?.match ?? (() => true);
    return (overview?.projects ?? []).filter((project) => {
      if (!match(project.status)) return false;
      if (terms.length === 0) return true;
      const haystack = [project.name, project.path, project.title ?? "", ...project.runs.flatMap((run) => [run.title, run.goal, run.runId, ...run.agentList.map((agent) => `${agent.title} ${agent.id} ${agent.backend}`)])].join(" ");
      return hit(haystack, terms);
    }).sort(byActivityThenName);
  }, [overview, filter, query]);

  const counts = FILTERS.map((item) => ({ ...item, count: (overview?.projects ?? []).filter((project) => item.match(project.status)).length }));
  const hostKey = `host:${overview?.host.id ?? ""}`;

  const renderAgent = (target: Route, agent: AgentBrief, depth: number, selected: boolean): ReactNode => {
    const identity = backendIdentity(agent.backend);
    return (
      <Row
        key={agent.id}
        route={{ ...target, agent: agent.id }}
        active={selected && route.agent === agent.id}
        depth={depth}
        title={`${agent.title}\n${identity.label} ${agent.model}${agent.activity ? `\n${agent.activity}` : ""}`}
      >
        <StatusDot status={agentDisplayStatus(agent.status as AgentStatus)} />
        <span className={`backend-swatch tint-${identity.tint}`} aria-hidden="true" />
        <span className="tree-label">{agent.role === "worker" ? agent.title : `${agent.role}: ${agent.title}`}</span>
        {agent.stats ? <StatsText stats={agent.stats} /> : <span className="tree-meta">{identity.mark}</span>}
      </Row>
    );
  };

  /** Live agents (or, while searching, matching ones) under a collapsible heading. */
  const renderAgents = (project: ProjectSummary, run: ProjectRunSummary, selected: boolean, depth: number): ReactNode => {
    const searching = terms.length > 0;
    const shown = searching ? run.agentList.filter((agent) => hit(`${agent.title} ${agent.id} ${agent.backend}`, terms) || hit(`${run.title} ${run.goal}`, terms)) : run.agentList.filter((agent) => agent.status === "running");
    const key = `agents:${project.id}/${run.runId}`;
    const open = isOpen(key, selected || searching);
    const target = { project: project.id, run: run.runId };
    return (
      <div className="tree-group">
        <div className="tree-row tree-group-head" style={{ paddingLeft: 6 + depth * 14 }}>
          <span className="tree-caret-slot">{shown.length > 0 && <Caret open={open} onClick={() => toggle(key, open)} label="agents" />}</span>
          <button type="button" className="tree-link tree-group-toggle" disabled={shown.length === 0} aria-expanded={shown.length > 0 ? open : undefined} onClick={() => toggle(key, open)}>
            <span className="tree-label">{searching ? "Matching agents" : "Running agents"}</span>
            <span className="tree-meta">{shown.length}</span>
          </button>
        </div>
        {open && agentRows(shown).map(({ agent, depth: nested }) => renderAgent(target, agent, depth + 1 + nested, selected))}
      </div>
    );
  };

  const renderRun = (project: ProjectSummary, run: ProjectRunSummary): ReactNode => {
    const key = `run:${project.id}/${run.runId}`;
    const selected = route.project === project.id && route.run === run.runId;
    const running = run.agentList.some((agent) => agent.status === "running");
    const expandable = selected || running || terms.length > 0;
    const open = expandable && isOpen(key, selected || terms.length > 0);
    const target = { project: project.id, run: run.runId };
    const view = route.view ?? "graph";
    const needs = { ...NEEDS, label: needsLabel(run.autonomy) };
    const sections = [VIEWS[0], ...(run.needsYou > 0 || run.needsAvailable || (selected && view === "needs") ? [needs] : []), ...VIEWS.slice(1)].filter((item) => item !== undefined);
    return (
      <div key={key} className={selected ? "tree-run is-selected" : "tree-run"}>
        <Row
          route={target}
          active={false}
          depth={2}
          title={run.title}
          caret={expandable ? <Caret open={open} onClick={() => toggle(key, open)} label="run" /> : undefined}
          pin={<PinButton target={target} pins={pins} />}
        >
          <StatusDot status={projectDisplayStatus(run.status)} live={run.status === "needs-you"} />
          <span className="tree-label tree-run-title">{run.title}</span>
          <span className="tree-meta">{relativeTime(run.lastActivity ?? run.startedAt, nowMs).replace(" ago", "")}</span>
        </Row>
        {open && selected && (
          <nav className="tree-nav" aria-label="Run sections" style={{ paddingLeft: 6 + 3 * 14 }}>
            {sections.map((item) => {
              const active = view === item.id;
              return (
                <RouteLink
                  key={item.id}
                  route={{ ...target, view: item.id === "graph" ? undefined : item.id }}
                  className={`nav-item tree-nav-item${active ? " is-active" : ""}${item.id === "needs" ? ` nav-needs${run.needsYou > 0 ? " has-items" : ""}` : ""}`}
                >
                  {item.id === "needs" ? <StatusDot status={run.needsYou > 0 ? "blocked" : "queued"} label="" live={run.needsYou > 0} /> : <item.icon />}
                  <span>{item.label}</span>
                  {item.id === "needs" && run.needsYou > 0 && <span className="nav-count">{run.needsYou}</span>}
                  {item.id === "inbox" && (run.inboxUnread ?? 0) > 0 && <span className="nav-count is-inbox">{run.inboxUnread}</span>}
                  {item.id === "requests" && (run.requestsOpen ?? 0) > 0 && <span className="nav-count is-requests">{run.requestsOpen}</span>}
                </RouteLink>
              );
            })}
          </nav>
        )}
        {open && renderAgents(project, run, selected, 3)}
      </div>
    );
  };

  const renderProject = (project: ProjectSummary): ReactNode => {
    const key = `project:${project.id}`;
    const selected = route.project === project.id;
    const hasChildren = project.runs.length > 0 || project.containers.length > 0;
    const open = isOpen(key, selected || isActiveStatus(project.status) || terms.length > 0);
    const projectTarget = { project: project.id };
    const runs = project.runs.slice(0, RUNS_SHOWN);
    return (
      <div key={project.id} className="tree-project">
        <Row
          route={{ project: project.id }}
          active={selected && !route.run}
          depth={1}
          title={project.path}
          caret={hasChildren ? <Caret open={open} onClick={() => toggle(key, open)} label={project.name} /> : undefined}
          pin={<PinButton target={projectTarget} pins={pins} />}
        >
          <StatusDot status={projectDisplayStatus(project.status)} live={project.status === "needs-you"} />
          <span className="tree-label tree-project-name">{project.name}</span>
          {project.kind === "loop" && <span className="tree-kind">loop</span>}
          {project.needsYou > 0 && <span className="nav-count">{project.needsYou}</span>}
          {project.agents.running > 0 && <span className="tree-meta tree-running">{project.agents.running}</span>}
        </Row>
        {open && (
          <>
            {project.kind === "loop" &&
              project.containers.map((container) => (
                <Row key={container.id} route={{ project: project.id }} active={false} depth={2} title={`${container.name} (${container.state})`}>
                  <StatusDot status={container.state === "running" ? "running" : "queued"} />
                  <span className="tree-label mono">{container.name}</span>
                  <StatsText stats={container.stats} />
                </Row>
              ))}
            {runs.map((run) => renderRun(project, run))}
            {project.runs.length > RUNS_SHOWN && (
              <div className="tree-row tree-more" style={{ paddingLeft: 6 + 2 * 14 }}>
                <span className="tree-caret-slot" />
                <RouteLink route={{ project: project.id }} className="tree-link">
                  <span className="tree-label">{project.runs.length - RUNS_SHOWN} more runs</span>
                </RouteLink>
              </div>
            )}
          </>
        )}
      </div>
    );
  };

  return (
    <aside className="tree-sidebar">
      <div className="tree-brand">
        <RouteLink route={{}} className="tree-brand-link">
          <Logo />
          <span className="brand-name">{info?.title ?? PRODUCT_TITLE}</span>
        </RouteLink>
        <button type="button" className="icon-button" onClick={onToggleTheme} aria-label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} title={theme === "dark" ? "Light theme" : "Dark theme"}>
          {theme === "dark" ? <SunIcon /> : <MoonIcon />}
        </button>
      </div>

      <div className="tree-controls">
        {launch.enabled && (
          <RouteLink route={{ newRun: true, project: route.project }} className={`new-run-button${route.newRun ? " is-active" : ""}`}>
            <PlusIcon />
            New run
          </RouteLink>
        )}
        <input className="search-input" type="search" placeholder="Search projects, runs, agents" aria-label="Search" value={query} onChange={(event) => setQuery(event.target.value)} />
        <div className="filter-group tree-filters" role="group" aria-label="Filter by status">
          {counts.map((item) => (
            <button key={item.id} type="button" className={`filter-chip${filter === item.id ? " is-on" : ""}`} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>
              {item.label} <span className="filter-count">{item.count}</span>
            </button>
          ))}
        </div>
      </div>

      <nav className="tree" aria-label="Projects">
        {overview && (
          <>
            <div className="tree-row tree-host" style={{ paddingLeft: 6 }}>
              <span className="tree-caret-slot">
                <Caret open={isOpen(hostKey, true)} onClick={() => toggle(hostKey, true)} label="host" />
              </span>
              <RouteLink route={{}} className="tree-link">
                <span className="tree-label">{overview.host.name}</span>
                <span className="tree-meta">{overview.projects.length}</span>
              </RouteLink>
            </div>
            {isOpen(hostKey, true) && (projects.length > 0 ? projects.map(renderProject) : <p className="tree-empty">No matches</p>)}
          </>
        )}
      </nav>

      <div className="tree-footer">
        {pins.length > 0 && (
          <button type="button" className={`toolbar-button split-button${route.split ? " is-on" : ""}`} aria-pressed={route.split} onClick={() => navigate({ ...route, split: !route.split })}>
            Split view <span className="filter-count">{pins.length}</span>
          </button>
        )}
        <span className="sidebar-mode">
          {connection ? null : <span className="live-dot" aria-hidden="true" />}
          {connection ?? "Live"}
          <span className="sidebar-version">v{info?.version ?? PRODUCT_VERSION}</span>
        </span>
      </div>
    </aside>
  );
}
