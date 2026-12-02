import type { ReactNode } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import type { Overview, ProjectSummary } from "../../../src/projects/types";
import { isActiveStatus } from "../../../src/projects/types";
import { formatCost, formatDuration, runTitleOf } from "../lib/format";
import { navigate, RouteLink, sameTarget, type LogTarget, type Route } from "../lib/router";
import { liveWallMs } from "../lib/useOverview";
import { useRun } from "../lib/useRun";
import { AgentGraph } from "./AgentGraph";
import { CloseIcon } from "./Icons";
import { ChecksGrid, ProjectStatusCell } from "./ProjectCells";
import { CommitList, useProjectDetail } from "./ProjectPage";
import { EmptyState, Stat, StatLine } from "./primitives";

interface PaneProps {
  pin: LogTarget;
  project?: ProjectSummary;
  overview?: Overview;
  nowMs: number;
  onClose: () => void;
}

function PaneHead({ pin, project, title, onClose, children }: { pin: LogTarget; project?: ProjectSummary; title?: string; onClose: () => void; children?: ReactNode }) {
  return (
    <header className="split-head">
      <div className="split-title-row">
        <RouteLink route={{ project: pin.project, run: pin.run }} className="split-title" title="Open">
          {project?.name ?? pin.project}
        </RouteLink>
        {project && <ProjectStatusCell status={project.status} />}
        <button type="button" className="icon-button" onClick={onClose} aria-label="Remove from split view" title="Remove">
          <CloseIcon />
        </button>
      </div>
      {title && (
        <div className="split-sub" title={title}>
          {title}
        </div>
      )}
      {children}
    </header>
  );
}

/** A pinned run: its live agent graph. Clicking an agent opens the full run view on it. */
function RunPane({ pin, project, overview, nowMs, onClose }: PaneProps) {
  const runId = pin.run ?? project?.runId;
  const summary = project?.runs.find((run) => run.runId === runId);
  const run = useRun(runId, true, summary !== undefined && summary.runStatus !== "running", pin.project);
  const { state, version } = run;
  const active = summary ? isActiveStatus(summary.status) : false;
  const wall = summary && overview ? liveWallMs(summary.wallMs, active, overview.generatedAt, nowMs) : undefined;
  const agents = Object.values(state.agents).filter((agent) => agent.role !== "orchestrator");
  const running = agents.filter((agent) => agent.status === "running").length;
  const tasks = Object.values(state.tasks);
  return (
    <section className="split-pane" aria-label={project?.name ?? pin.project}>
      <PaneHead pin={{ ...pin, run: runId }} project={project} title={state.goal ? runTitleOf(state) : summary?.title} onClose={onClose}>
        <StatLine className="split-stats">
          <Stat value={`${running}/${agents.length}`} label="agents" />
          {tasks.length > 0 && <Stat value={`${tasks.filter((task) => task.status === "done").length}/${tasks.length}`} label="tasks" />}
          {wall !== undefined && <Stat value={formatDuration(wall)} label="wall" />}
          {summary && summary.costUsd > 0 && <Stat value={`${summary.costEstimated ? "~" : ""}${formatCost(summary.costUsd)}`} label={summary.costCorrected ? "cost · corrected" : "cost"} />}
        </StatLine>
      </PaneHead>
      <div className="split-body split-graph">
        {!runId ? (
          <EmptyState title="No runs" compact />
        ) : !run.ready ? (
          <EmptyState title={"Loading\u2026"} compact />
        ) : (
          <ReactFlowProvider>
            <AgentGraph
              state={state}
              version={version}
              nowMs={run.nowMs}
              onSelect={(agentId) => agentId && navigate({ project: pin.project, run: runId, agent: agentId })}
              showDependencies={false}
              showMemory={false}
            />
          </ReactFlowProvider>
        )}
      </div>
    </section>
  );
}

/** A pinned loop folder: checks, recent commits, the end of driver.log. */
function LoopPane({ pin, project, overview, nowMs, onClose }: PaneProps) {
  const { detail, error } = useProjectDetail(pin.project, project);
  const active = project ? isActiveStatus(project.status) : false;
  const wall = project?.wallMs !== undefined && overview ? liveWallMs(project.wallMs, active, overview.generatedAt, nowMs) : undefined;
  const loop = detail?.loop;
  return (
    <section className="split-pane" aria-label={project?.name ?? pin.project}>
      <PaneHead pin={pin} project={project} title={project?.detail} onClose={onClose}>
        <StatLine className="split-stats">
          {project && <Stat value={project.runCount} label={project.runCount === 1 ? "session" : "sessions"} />}
          {wall !== undefined && <Stat value={formatDuration(wall)} label="wall" />}
          {project && <Stat value={formatCost(project.totalCostUsd)} label="cost" />}
        </StatLine>
      </PaneHead>
      <div className="split-body split-loop">
        {project?.checks && <ChecksGrid groups={project.checks.groups} />}
        {error ? (
          <EmptyState title={error} compact />
        ) : loop ? (
          <>
            <CommitList commits={loop.commits.slice(0, 6)} nowMs={nowMs} />
            {loop.logTail.length > 0 && <pre className="log-tail">{loop.logTail.slice(-14).join("\n")}</pre>}
          </>
        ) : (
          <EmptyState title={"Loading\u2026"} compact />
        )}
      </div>
    </section>
  );
}

/** Pinned runs and loops side by side, e.g. to compare attempts at the same goal. */
export function SplitView({ route, overview, nowMs }: { route: Route; overview?: Overview; nowMs: number }) {
  const pins = route.pins ?? [];
  return (
    <div className="split-view" style={{ gridTemplateColumns: `repeat(${pins.length}, minmax(0, 1fr))` }}>
      {pins.map((pin) => {
        const project = overview?.projects.find((item) => item.id === pin.project);
        const close = (): void => {
          const next = pins.filter((item) => !sameTarget(item, pin));
          navigate({ ...route, pins: next, split: next.length > 0 });
        };
        const props = { pin, project, overview, nowMs, onClose: close };
        return project?.kind === "loop" ? <LoopPane key={pin.project} {...props} /> : <RunPane key={`${pin.project}/${pin.run ?? ""}`} {...props} />;
      })}
    </div>
  );
}
