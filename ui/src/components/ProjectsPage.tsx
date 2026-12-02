import { useMemo, useState } from "react";
import type { Overview, ProjectStatus, ProjectSummary } from "../../../src/projects/types";
import { isActiveStatus } from "../../../src/projects/types";
import { formatCost, formatDuration, projectStatusLabel, relativeTime } from "../lib/format";
import { onRowClick, RouteLink } from "../lib/router";
import { liveWallMs } from "../lib/useOverview";
import { AgentsCell, ChecksCell, ProjectStatusCell } from "./ProjectCells";
import { EmptyState, Tag } from "./primitives";
import { useLaunch } from "../lib/launch";

const FILTERS: ProjectStatus[] = ["running", "needs-you", "blocked", "done", "failed", "stopped", "idle"];

function matches(project: ProjectSummary, query: string): boolean {
  if (!query) return true;
  const text = `${project.name} ${project.path} ${project.runTitle ?? ""} ${project.title ?? ""} ${project.detail ?? ""}`.toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .every((word) => text.includes(word));
}

const dash = <span className="cell-none">{"\u2013"}</span>;

export function ProjectsPage({ overview, nowMs }: { overview?: Overview; nowMs: number }) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<ProjectStatus | "all">("all");
  const launch = useLaunch();
  const projects = overview?.projects ?? [];
  const counts = useMemo(() => {
    const result = new Map<ProjectStatus, number>();
    for (const project of projects) result.set(project.status, (result.get(project.status) ?? 0) + 1);
    return result;
  }, [projects]);
  const shown = projects.filter((project) => (filter === "all" || project.status === filter) && matches(project, query.trim()));

  if (!overview) return <EmptyState title={"Loading\u2026"} />;
  if (projects.length === 0) {
    return (
      <EmptyState title="No projects">
        {launch.enabled ? (
          <>
            <RouteLink route={{ newRun: true }}>Start a run</RouteLink> in a git repository under the served folders, or add one with <code>octoswarm projects add &lt;dir&gt;</code>.
          </>
        ) : (
          <>
            <code>octoswarm projects add &lt;dir&gt;</code> or <code>octoswarm serve --root &lt;dir&gt;</code>
          </>
        )}
      </EmptyState>
    );
  }

  return (
    <div className="projects-page">
      <div className="projects-head">
        <h1 className="projects-title">
          Projects <span className="projects-count">{projects.length}</span>
        </h1>
        <div className="projects-toolbar">
          <div className="filter-group" role="group" aria-label="Filter by status">
            <button type="button" className={`filter-chip${filter === "all" ? " is-on" : ""}`} aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
              All <span className="filter-count">{projects.length}</span>
            </button>
            {FILTERS.filter((status) => (counts.get(status) ?? 0) > 0 || filter === status).map((status) => (
              <button key={status} type="button" className={`filter-chip${filter === status ? " is-on" : ""}`} aria-pressed={filter === status} onClick={() => setFilter(status)}>
                {projectStatusLabel(status)} <span className="filter-count">{counts.get(status) ?? 0}</span>
              </button>
            ))}
          </div>
          <input className="search-input" type="search" placeholder="Search" aria-label="Search projects" value={query} onChange={(event) => setQuery(event.target.value)} />
          {launch.enabled && (
            <RouteLink route={{ newRun: true }} className="button is-primary button-link">
              New run
            </RouteLink>
          )}
        </div>
      </div>

      <div className="table-card">
        {shown.length === 0 ? (
          <EmptyState title="No matches" compact />
        ) : (
          <table className="data-table projects-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Status</th>
                <th>Started</th>
                <th className="num">Wall</th>
                <th className="num">Tasks</th>
                <th className="num">Checks</th>
                <th>Agents</th>
                <th className="num">Merges</th>
                <th className="num">Cost</th>
                <th>Activity</th>
                <th className="num">Needs you</th>
              </tr>
            </thead>
            <tbody>
              {shown.map((project) => {
                const active = isActiveStatus(project.status);
                const route = { project: project.id };
                return (
                  <tr key={project.id} className="is-clickable" onClick={onRowClick(route)}>
                    <td className="project-cell">
                      <div className="cell-stack">
                        <span className="project-name-line">
                          <RouteLink route={route} className="project-name">
                            {project.name}
                          </RouteLink>
                          {project.kind === "loop" && <Tag title="Single-agent loop folder (.loop/)">Loop</Tag>}
                        </span>
                        {project.runTitle ? (
                          <span className="cell-sub run-line" title={`${project.path}\n${project.runTitle}${project.runSummary ? `\n${project.runSummary}` : ""}`}>
                            <span className="run-line-title">{project.runTitle}</span>
                            {project.runSummary && <span className="run-line-summary">{project.runSummary}</span>}
                          </span>
                        ) : (
                          <span className="cell-sub mono" title={project.path}>
                            {project.path}
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="status-cell">
                      <ProjectStatusCell status={project.status} detail={project.error ?? project.detail} />
                    </td>
                    <td className="cell-time">{relativeTime(project.startedAt, nowMs) || dash}</td>
                    <td className="num">{project.wallMs === undefined ? dash : formatDuration(liveWallMs(project.wallMs, project.status === "running" || project.status === "needs-you", overview.generatedAt, nowMs) ?? 0)}</td>
                    <td className="num">{project.tasks && project.tasks.total > 0 ? `${project.tasks.done}/${project.tasks.total}` : dash}</td>
                    <td className="num">
                      <ChecksCell groups={project.checks?.groups} />
                    </td>
                    <td>
                      <AgentsCell agents={project.agents} active={active} />
                    </td>
                    <td className="num">{project.merges === undefined ? dash : project.merges}</td>
                    <td className="num" title={project.totalCostUsd !== project.costUsd ? `${formatCost(project.totalCostUsd)} across ${project.runCount} runs` : undefined}>
                      {project.costUsd > 0 ? `${project.costEstimated ? "~" : ""}${formatCost(project.costUsd)}` : dash}
                      {project.costCorrected && <span className="cost-corrected"> corrected</span>}
                    </td>
                    <td className="cell-time">{relativeTime(project.lastActivity, nowMs) || dash}</td>
                    <td className="num">{project.needsYou > 0 ? <span className="needs-badge">{project.needsYou}</span> : dash}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
