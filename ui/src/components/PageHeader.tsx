import type { ReactNode } from "react";
import type { RunStatus } from "../../../src/events/types";
import type { RunState } from "../../../src/state/run-state";
import { agentCounts, costCorrected, escalationText, needsHumanFindings, openHealthFindings, wallTimeMs } from "../../../src/state/run-state";
import { cacheHitRate, correctionTitle, formatShare, runCacheTitle, formatCost, formatCostOf, plural, formatDuration, formatTokens, runTitleOf, statusLabel, type DisplayStatus } from "../lib/format";
import { costBasis, costBasisNote } from "../lib/backends";
import { Popover } from "./Popover";
import { SimulatedTag, StatusText } from "./primitives";
import { InboxIcon, RequestIcon } from "./Icons";

interface PageHeaderProps {
  state: RunState;
  nowMs: number;
  simulated: boolean;
  actions?: ReactNode;
  /** Opens where health findings are listed (the Queue view). */
  onHealth?: () => void;
  /** Agents' unread messages to the human, and how to open the Inbox. */
  inbox?: { unread: number; onOpen: () => void };
  /** Open resource requests, and how to open the Requests view. */
  requests?: { open: number; onOpen: () => void };
}

export function runDisplayStatus(status: RunStatus): DisplayStatus {
  if (status === "completed") return "done";
  if (status === "stopped") return "blocked";
  return status;
}

export function PageHeader({ state, nowMs, simulated, actions, onHealth, inbox, requests }: PageHeaderProps) {
  const totals = state.totals;
  const counts = agentCounts(state);
  const tasks = Object.values(state.tasks);
  const doneTasks = tasks.filter((task) => task.status === "done").length;
  const wall = state.startedAt ? wallTimeMs(state, new Date(nowMs).toISOString()) : 0;
  const title = runTitleOf(state);
  const basis = costBasis(state);
  if (!state.runId) return <header className="page-head" />;
  const running = state.status === "running";
  const tokens = totals.usage.inputTokens + totals.usage.outputTokens;
  const cache = cacheHitRate(totals.usage);
  const corrected = costCorrected(totals.costCorrectionUsd);
  return (
    <header className="page-head">
      <div className="page-head-top">
        <div className="page-head-main">
          <h1 className="page-title" title={title}>
            {title}
          </h1>
          <div className="page-sub">
            <StatusText status={runDisplayStatus(state.status)}>{statusLabel(state.status)}</StatusText>
            {simulated && <SimulatedTag />}
            {running && <HealthBadge state={state} onOpen={onHealth} />}
            {inbox && inbox.unread > 0 && (
              <button type="button" className="inbox-badge" onClick={inbox.onOpen} title="Messages agents sent you; open the Inbox">
                <InboxIcon />
                {inbox.unread} unread
              </button>
            )}
            {requests && requests.open > 0 && (
              <button type="button" className="inbox-badge requests-badge" onClick={requests.onOpen} title="Resources agents asked you for; open Requests">
                <RequestIcon />
                {requests.open} request{requests.open === 1 ? "" : "s"}
              </button>
            )}
          </div>
        </div>
        {actions}
      </div>
      <div className="run-stats">
        {tasks.length > 0 && (
          <StatBlock label="Tasks done" value={`${doneTasks.toLocaleString()} / ${tasks.length.toLocaleString()}`}>
            <span className="stat-progress" role="progressbar" aria-label="Tasks done" aria-valuemin={0} aria-valuemax={tasks.length} aria-valuenow={doneTasks}>
              <span style={{ width: `${(doneTasks / tasks.length) * 100}%` }} />
            </span>
          </StatBlock>
        )}
        {running && <StatBlock label="Running" value={plural(totals.active, "agent")} tone={totals.active > 0 ? "running" : undefined} />}
        <StatBlock label={running ? "Cost so far" : "Cost"} value={formatCostOf(totals)} title={[costBasisNote(basis), correctionTitle(totals.costCorrectionUsd)].filter(Boolean).join("\n") || undefined} />
        <StatBlock label="Elapsed" value={formatDuration(wall)} />
        <ResourceStat state={state} />
        <Popover label="Details" className="run-details" panelClassName="run-details-panel">
          <dl className="detail-list">
            <dt>Tokens</dt>
            <dd title={`${formatTokens(totals.usage.inputTokens)} in, ${formatTokens(totals.usage.outputTokens)} out`}>{formatTokens(tokens)}</dd>
            {cache !== undefined && (
              <>
                <dt>Cache hits</dt>
                <dd title={runCacheTitle(totals)}>{formatShare(cache)}</dd>
              </>
            )}
            <dt>Attempts</dt>
            <dd title={`${counts.managed.toLocaleString()} managed, ${counts.inProcess.toLocaleString()} in-process${counts.planners > 0 ? `, ${plural(counts.planners, "planner")}` : ""}`}>{(counts.managed + counts.inProcess).toLocaleString()}</dd>
            {basis.reportedUsd >= 0.005 && (
              <>
                <dt>Reported</dt>
                <dd title={costBasisNote(basis)}>{formatCost(basis.reportedUsd)}</dd>
              </>
            )}
            {basis.estimatedUsd >= 0.005 && (
              <>
                <dt>Estimated</dt>
                <dd title={costBasisNote(basis)}>{formatCost(basis.estimatedUsd)}</dd>
              </>
            )}
            {corrected && (
              <>
                <dt>Corrected</dt>
                <dd title={correctionTitle(totals.costCorrectionUsd)}>{`${(totals.costCorrectionUsd ?? 0) > 0 ? "−" : "+"}${formatCost(Math.abs(totals.costCorrectionUsd ?? 0))}`}</dd>
              </>
            )}
          </dl>
        </Popover>
      </div>
    </header>
  );
}

/** The worst open run-health finding, with how many more there are. */
function HealthBadge({ state, onOpen }: { state: RunState; onOpen?: () => void }) {
  const findings = openHealthFindings(state);
  const human = needsHumanFindings(state);
  const worst = human[0] ?? findings[0];
  if (!worst) return null;
  const more = findings.length > 1 ? ` +${findings.length - 1}` : "";
  const escalations = state.health?.escalations ?? {};
  const title = findings.map((finding) => `${finding.severity}: ${finding.reason}${escalations[finding.id] ? `\n  escalation: ${escalationText(escalations[finding.id]!)}` : ""}`).join("\n");
  return (
    <button type="button" className={`health-badge is-${human.length > 0 ? "human" : worst.severity}`} onClick={onOpen} title={title}>
      {human.length > 0 ? `Needs a human: ${worst.reason}` : worst.reason}
      {more}
    </button>
  );
}

/** A labeled figure in the run header. */
function StatBlock({ label, value, sub, tone, title, children }: { label: string; value: ReactNode; sub?: ReactNode; tone?: DisplayStatus; title?: string; children?: ReactNode }) {
  return (
    <div className={`stat-block${tone ? ` is-${tone}` : ""}`} title={title}>
      <span className="stat-block-label">{label}</span>
      <span className="stat-block-value">{value}</span>
      {sub && <span className="stat-block-sub">{sub}</span>}
      {children}
    </div>
  );
}

function gb(bytes: number): string {
  const value = bytes / 1024 ** 3;
  return value >= 10 ? value.toFixed(0) : value.toFixed(1);
}

/** Memory against the run's real limit while it runs (free disk instead when that is low); amber when new agents wait, red at the hard mark. */
function ResourceStat({ state }: { state: RunState }) {
  const latest = state.resources?.latest;
  if (!latest || state.status !== "running" || latest.memory.limitBytes <= 0) return null;
  const { memory, pressure, cpu, pids, heavy, disk = [] } = latest;
  const percent = Math.round((memory.usedBytes / memory.limitBytes) * 100);
  const queued = latest.queuedTasks + latest.queuedSpawns;
  const kills = (state.resources?.oomKills ?? []).filter((kill) => !kill.agentId).reduce((sum, kill) => sum + kill.count, 0);
  // A level held by disk clears only with a quarter of the floor to spare.
  const lowDisk = disk.filter((item) => item.freeBytes < item.floorBytes * (latest.level === "ok" ? 1 : 1.25)).sort((a, b) => a.freeBytes / a.floorBytes - b.freeBytes / b.floorBytes)[0];
  const cause = lowDisk ? "disk space" : "memory";
  const title = [
    `Memory ${gb(memory.usedBytes)} of ${gb(memory.limitBytes)} GB (${latest.source === "cgroup" ? latest.cgroup ?? "cgroup" : "host"}; page cache not counted)`,
    memory.swapBytes ? `Swap in use ${gb(memory.swapBytes)} GB` : undefined,
    pressure ? `Memory pressure ${pressure.memorySome.toFixed(0)}% some, ${pressure.memoryFull.toFixed(0)}% full (10 s)` : undefined,
    `CPU load ${cpu.load1.toFixed(1)} on ${cpu.quotaCores !== undefined ? `${+cpu.quotaCores.toFixed(1)} cores (quota)` : `${cpu.cores} cores`}`,
    pids.current !== undefined ? `Processes ${pids.current.toLocaleString()}${pids.limit ? ` of ${pids.limit.toLocaleString()}` : ""}` : undefined,
    ...disk.map((item) => `Disk ${gb(item.freeBytes)} GB free of ${gb(item.totalBytes)} GB on ${item.path} (new agents wait under ${gb(item.floorBytes)} GB)`),
    latest.level === "ok" ? "New agents start normally" : `New agents and spawns wait for ${cause}${queued > 0 ? `: ${plural(latest.queuedTasks, "task")}, ${plural(latest.queuedSpawns, "spawn")} queued` : ""}`,
    heavy && heavy.running + heavy.waiting > 0 ? `Heavy commands: ${heavy.running} running, ${heavy.waiting} waiting` : undefined,
    kills > 0 ? `Out-of-memory kills this run: ${kills}` : undefined,
  ].filter(Boolean).join("\n");
  const value = lowDisk ? `${gb(lowDisk.freeBytes)} GB free` : `${percent}%`;
  const sub = latest.level === "ok" ? (lowDisk ? "disk" : `of ${gb(memory.limitBytes)} GB`) : queued > 0 ? `${queued.toLocaleString()} queued` : "Agents waiting";
  return <StatBlock label={lowDisk ? "Disk" : "Memory"} value={value} sub={sub} tone={latest.level === "hard" ? "failed" : latest.level === "soft" ? "blocked" : undefined} title={title} />;
}
