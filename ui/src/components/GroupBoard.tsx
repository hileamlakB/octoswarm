import { memo, useState } from "react";
import type { AgentNode, RunState } from "../../../src/state/run-state";
import { backendIdentity } from "../lib/backends";
import { agentDisplayStatus, elapsed, formatCost, formatDuration, plural, roleLabel, statusLabel } from "../lib/format";
import { statusBucket, type AgentGroup, type StatusBucket } from "../lib/grouping";
import { AgentAvatar } from "./AgentAvatar";
import { EmptyState } from "./primitives";

const BUCKETS: { id: StatusBucket; label: string }[] = [
  { id: "running", label: "running" },
  { id: "attention", label: "need attention" },
  { id: "done", label: "done" },
  { id: "stopped", label: "cancelled or interrupted" },
];

/** A thin bar split by status: running, needs attention, done, stopped. */
export function StatusMix({ counts }: { counts: AgentGroup["counts"] }) {
  const total = counts.running + counts.attention + counts.done + counts.stopped;
  const title = BUCKETS.filter((bucket) => counts[bucket.id] > 0)
    .map((bucket) => `${counts[bucket.id].toLocaleString()} ${bucket.label}`)
    .join(", ");
  return (
    <span className="status-mix" title={title} role="img" aria-label={title}>
      {BUCKETS.map((bucket) => (counts[bucket.id] > 0 ? <span key={bucket.id} className={`status-mix-part is-${bucket.id}`} style={{ flexGrow: counts[bucket.id] / Math.max(1, total) }} /> : null))}
    </span>
  );
}

const BUCKET_ORDER: Record<StatusBucket, number> = { running: 0, attention: 1, done: 2, stopped: 3 };
/** Members shown before "Show all". */
const MEMBER_LIMIT = 24;
/** An open group with more members than this takes the board's whole width. */
const WIDE_FROM = 4;

function groupDuration(group: AgentGroup, nowMs: number): number {
  return elapsed(group.startedAt, group.endedAt, nowMs);
}

interface GroupBoardProps {
  state: RunState;
  nowMs: number;
  groups: AgentGroup[];
  isOpen: (group: AgentGroup) => boolean;
  onToggle: (groupId: string) => void;
  selectedId?: string;
  onSelect: (agentId: string) => void;
  dimmed: (agent: AgentNode) => boolean;
  runningOnly: boolean;
}

/** The graph view with grouping on: one card per group, opening into its agents. */
export function GroupBoard({ state, nowMs, groups, isOpen, onToggle, selectedId, onSelect, dimmed, runningOnly }: GroupBoardProps) {
  if (groups.length === 0) return <EmptyState title={runningOnly ? "Nothing running" : "No agents yet"} />;
  const agents = groups.reduce((sum, group) => sum + group.agentIds.length, 0);
  return (
    <div className="group-board">
      <div className="group-board-meta">
        {plural(groups.length, "group")} · {plural(agents, "agent")}
      </div>
      <div className="group-grid">
        {groups.map((group) => (
          <GroupCard key={group.id} state={state} nowMs={nowMs} group={group} open={isOpen(group)} onToggle={onToggle} selectedId={selectedId} onSelect={onSelect} dimmed={dimmed} />
        ))}
      </div>
    </div>
  );
}

interface GroupCardProps {
  state: RunState;
  nowMs: number;
  group: AgentGroup;
  open: boolean;
  onToggle: (groupId: string) => void;
  selectedId?: string;
  onSelect: (agentId: string) => void;
  dimmed: (agent: AgentNode) => boolean;
}

const GroupCard = memo(function GroupCard({ state, nowMs, group, open, onToggle, selectedId, onSelect, dimmed }: GroupCardProps) {
  const [all, setAll] = useState(false);
  const running = group.counts.running;
  return (
    <section className={`group-card${open ? " is-open" : ""}${open && group.agentIds.length > WIDE_FROM ? " is-wide" : ""}${running > 0 ? " is-running" : ""}`}>
      <button type="button" className="group-card-head" aria-expanded={open} onClick={() => onToggle(group.id)}>
        <span className="group-card-title">
          <span className="group-card-name" title={group.label}>
            {group.label}
          </span>
          {group.detail && <span className="group-card-detail">{group.detail}</span>}
        </span>
        <StatusMix counts={group.counts} />
        <span className="group-card-stats">
          <span>{plural(group.agentIds.length, "agent")}</span>
          {running > 0 && <span className="group-card-running">{running.toLocaleString()} running</span>}
          {group.counts.attention > 0 && <span className="group-card-attention">{group.counts.attention.toLocaleString()} need attention</span>}
          <span className="group-card-spacer" />
          <span>{formatDuration(groupDuration(group, nowMs))}</span>
          <span>{formatCost(group.costUsd)}</span>
        </span>
        <span className="group-card-chevron" aria-hidden="true" />
      </button>
      {open && <Members state={state} nowMs={nowMs} group={group} all={all} onAll={() => setAll(true)} selectedId={selectedId} onSelect={onSelect} dimmed={dimmed} />}
    </section>
  );
});

function Members({ state, nowMs, group, all, onAll, selectedId, onSelect, dimmed }: { state: RunState; nowMs: number; group: AgentGroup; all: boolean; onAll: () => void; selectedId?: string; onSelect: (agentId: string) => void; dimmed: (agent: AgentNode) => boolean }) {
  const members = group.agentIds
    .map((id) => state.agents[id])
    .filter((agent): agent is AgentNode => agent !== undefined)
    .sort((a, b) => BUCKET_ORDER[statusBucket(a.status)] - BUCKET_ORDER[statusBucket(b.status)] || b.spawnedAt.localeCompare(a.spawnedAt));
  const shown = all ? members : members.slice(0, MEMBER_LIMIT);
  return (
    <div className="group-members">
      {shown.map((agent) => (
        <button
          key={agent.id}
          type="button"
          className={`group-member${agent.id === selectedId ? " is-selected" : ""}${dimmed(agent) ? " is-dimmed" : ""}`}
          aria-pressed={agent.id === selectedId}
          onClick={() => onSelect(agent.id)}
          title={`${agent.title}: ${roleLabel(agent.role).toLowerCase()} on ${backendIdentity(agent.backend).label}, ${agent.model}`}
        >
          <AgentAvatar backend={agent.backend} status={agentDisplayStatus(agent.status)} size="sm" />
          <span className="group-member-text">
            <span className="group-member-name">{agent.title}</span>
            <span className="group-member-meta">
              {statusLabel(agent.status)} · {formatDuration(elapsed(agent.spawnedAt, agent.finishedAt, nowMs))}
              {agent.costUsd > 0 ? ` · ${formatCost(agent.costUsd)}` : ""}
            </span>
          </span>
        </button>
      ))}
      {shown.length < members.length && (
        <button type="button" className="group-members-more" onClick={onAll}>
          Show all {members.length.toLocaleString()}
        </button>
      )}
    </div>
  );
}
