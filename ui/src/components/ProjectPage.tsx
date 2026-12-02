import { useEffect, useState } from "react";
import type { Commit, Overview, ProjectDetail, ProjectSummary } from "../../../src/projects/types";
import { isActiveStatus, weakestGroup } from "../../../src/projects/types";
import { fetchProject } from "../lib/api";
import { formatCost, formatDuration, relativeTime, shortDateTime } from "../lib/format";
import { onRowClick, RouteLink } from "../lib/router";
import { liveWallMs } from "../lib/useOverview";
import { LogView } from "./LogView";
import { AgentsCell, ChecksGrid, ProjectStatusCell } from "./ProjectCells";
import { BackendMark, CopyButton, EmptyState, Section, Stat, StatLine, Tag } from "./primitives";
import { useLaunch } from "../lib/launch";

const dash = <span className="cell-none">{"\u2013"}</span>;

function RunsTable({ project, overview, nowMs }: { project: ProjectSummary; overview: Overview; nowMs: number }) {
  if (project.runs.length === 0) return <EmptyState title="No runs" compact />;
  return (
    <div className="table-card">
      <table className="data-table">
        <thead>
          <tr>
            <th>Run</th>
            <th>Status</th>
            <th>Started</th>
            <th className="num">Wall</th>
            <th className="num">Tasks</th>
            <th>Agents</th>
            <th className="num">Merges</th>
            <th className="num">Cost</th>
            <th className="num">Needs you</th>
          </tr>
        </thead>
        <tbody>
          {project.runs.map((run) => {
            const route = { project: project.id, run: run.runId };
            const active = isActiveStatus(run.status);
            return (
              <tr key={run.runId} className="is-clickable" onClick={onRowClick(route)}>
                <td className="project-cell">
                  <div className="cell-stack">
                    <RouteLink route={route} className="project-name" title={run.runId}>
                      {run.title}
                    </RouteLink>
                    <span className="cell-sub mono">{run.runId}</span>
                  </div>
                </td>
                <td className="status-cell">
                  <ProjectStatusCell status={run.status} detail={run.finishReason} />
                </td>
                <td className="cell-time" title={shortDateTime(run.startedAt)}>
                  {relativeTime(run.startedAt, nowMs)}
                </td>
                <td className="num">{formatDuration(liveWallMs(run.wallMs, active, overview.generatedAt, nowMs) ?? 0)}</td>
                <td className="num">{run.tasks.total > 0 ? `${run.tasks.done}/${run.tasks.total}` : dash}</td>
                <td>
                  <AgentsCell agents={run.agents} active={active} />
                </td>
                <td className="num">{run.merges}</td>
                <td className="num">
                  {run.costUsd > 0 ? `${run.costEstimated ? "~" : ""}${formatCost(run.costUsd)}` : dash}
                  {run.costCorrected && <span className="cost-corrected"> corrected</span>}
                </td>
                <td className="num">{run.needsYou > 0 ? <span className="needs-badge">{run.needsYou}</span> : dash}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function LoopSections({ detail, nowMs }: { detail: ProjectDetail; nowMs: number }) {
  const loop = detail.loop;
  if (!loop) return null;
  return (
    <>
      <Section title="Sessions" aside={loop.sessions.length > 0 ? String(loop.sessions.length) : undefined}>
        {loop.sessions.length === 0 ? (
          <EmptyState title="No finished sessions" compact />
        ) : (
          <div className="table-card">
            <table className="data-table">
              <thead>
                <tr>
                  <th className="num">#</th>
                  <th>Started</th>
                  <th className="num">Duration</th>
                  <th className="num">Exit</th>
                  <th className="num">Commits</th>
                  <th className="num">Checks</th>
                  <th>Done</th>
                  <th className="num">Cost</th>
                </tr>
              </thead>
              <tbody>
                {[...loop.sessions].reverse().map((session) => {
                  const weakest = weakestGroup(session.checks);
                  return (
                    <tr key={session.session}>
                      <td className="num">{session.session}</td>
                      <td className="cell-time" title={session.start}>
                        {shortDateTime(session.start)}
                      </td>
                      <td className="num">{session.durationS === undefined ? dash : formatDuration(session.durationS * 1000)}</td>
                      <td className={`num${session.exitCode ? " is-failed-text" : ""}`}>{session.exitCode ?? dash}</td>
                      <td className="num">{session.newCommits ?? dash}</td>
                      <td className="num">{weakest ? `${weakest.pass}/${weakest.total}` : dash}</td>
                      <td>{session.declaredDone ? "Yes" : session.declaredDone === false ? "No" : dash}</td>
                      <td className="num">{session.costUsd === undefined ? dash : formatCost(session.costUsd)}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Section>
      <Section title="Commits">
        <CommitList commits={loop.commits} nowMs={nowMs} />
      </Section>
    </>
  );
}

export function CommitList({ commits, nowMs }: { commits: Commit[]; nowMs: number }) {
  if (commits.length === 0) return <EmptyState title="No commits" compact />;
  return (
    <ul className="commit-list">
      {commits.map((commit) => (
        <li key={commit.sha}>
          <span className="mono commit-sha">{commit.sha.slice(0, 9)}</span>
          <span className="commit-subject" title={commit.subject}>
            {commit.subject}
          </span>
          <span className="cell-time" title={commit.date}>
            {relativeTime(commit.date, nowMs)}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** A loop's sessions and commits, refetched whenever the overview reports new activity. */
export function useProjectDetail(projectId: string, project: ProjectSummary | undefined): { detail?: ProjectDetail; error?: string } {
  const [detail, setDetail] = useState<ProjectDetail>();
  const [error, setError] = useState<string>();
  const refreshKey = `${projectId}:${project?.lastActivity ?? ""}:${project?.status ?? ""}`;
  useEffect(() => {
    if (project?.kind !== "loop") return;
    fetchProject(projectId).then(
      (result) => {
        setDetail(result);
        setError(undefined);
      },
      (reason: Error) => setError(reason.message),
    );
  }, [refreshKey]);
  return { detail, error };
}

export function ProjectPage({ projectId, overview, nowMs }: { projectId: string; overview?: Overview; nowMs: number }) {
  const project = overview?.projects.find((item) => item.id === projectId);
  const { detail, error } = useProjectDetail(projectId, project);
  const launch = useLaunch();

  if (!overview) return <EmptyState title={"Loading\u2026"} />;
  if (!project) return <EmptyState title="Project not found" />;
  const running = isActiveStatus(project.status);

  return (
    <div className="projects-page project-page">
      <header className="project-head">
        <div className="project-head-main">
          <h1 className="projects-title">
            {project.name}
            {project.kind === "loop" && <Tag title="Single-agent loop folder (.loop/)">Loop</Tag>}
          </h1>
          <div className="project-path">
            <span className="mono">{project.path}</span>
            <CopyButton value={project.path} label="path" />
          </div>
          <div className="project-status">
            <ProjectStatusCell status={project.status} detail={project.error ?? project.detail} />
          </div>
        </div>
        <StatLine className="page-stats">
          {project.loop?.backend && <BackendMark backend={project.loop.backend} model={project.loop.model} />}
          <Stat value={project.runCount} label={project.kind === "loop" ? (project.runCount === 1 ? "session" : "sessions") : project.runCount === 1 ? "run" : "runs"} />
          {project.wallMs !== undefined && <Stat value={formatDuration(liveWallMs(project.wallMs, running, overview.generatedAt, nowMs) ?? 0)} label="wall" />}
          <Stat value={formatCost(project.totalCostUsd)} label="cost" />
          {project.lastActivity && <Stat value={relativeTime(project.lastActivity, nowMs)} label="last activity" />}
        </StatLine>
        {launch.enabled && project.kind === "octoswarm" && (
          <RouteLink route={{ newRun: true, project: project.id }} className="button is-primary button-link">
            New run
          </RouteLink>
        )}
      </header>

      {project.checks && (
        <Section title="Checks" aside={project.checks.source}>
          <ChecksGrid groups={project.checks.groups} />
        </Section>
      )}

      {project.kind === "octoswarm" ? (
        <Section title="Runs">
          <RunsTable project={project} overview={overview} nowMs={nowMs} />
        </Section>
      ) : error ? (
        <EmptyState title={error} compact />
      ) : detail ? (
        <LoopSections detail={detail} nowMs={nowMs} />
      ) : (
        <EmptyState title={"Loading\u2026"} compact />
      )}

      {project.kind === "loop" && (
        <Section title="Log" aside="driver.log and the current transcript">
          <div className="log-frame">
            <LogView target={{ project: project.id }} />
          </div>
        </Section>
      )}
    </div>
  );
}
