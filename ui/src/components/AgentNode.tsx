import { memo, type KeyboardEvent } from "react";
import { Handle, Position, type Node, type NodeProps } from "@xyflow/react";
import type { AgentNode as AgentState, MergeRecord } from "../../../src/state/run-state";
import { nodeActivity } from "../lib/activity";
import { FORK_LABEL, agentDisplayStatus, agentKind, cacheTitle, formatCostOf, formatTokens, plural, statusLabel } from "../lib/format";
import type { GraphDirection } from "../lib/graphPrefs";
import { SIZES } from "../lib/graphModel";
import { AgentAvatar } from "./AgentAvatar";
import { RunningCardActivity } from "./LiveStatus";
import { shortModel } from "../lib/backends";

/**
 * Edges enter on the side facing the parent and leave on the side facing the children. A card in a
 * wrapped fan-out (`fromSide`) is entered from the left, off its column's spine.
 */
function FlowHandles({ direction, source = true, target = true, fromSide = false }: { direction: GraphDirection; source?: boolean; target?: boolean; fromSide?: boolean }) {
  const lr = direction === "LR";
  return (
    <>
      {target && <Handle id="in" type="target" position={lr || fromSide ? Position.Left : Position.Top} isConnectable={false} />}
      {source && <Handle id="out" type="source" position={lr ? Position.Right : Position.Bottom} isConnectable={false} />}
    </>
  );
}

function pressToSelect(id: string, onSelect: (id: string) => void) {
  return (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      onSelect(id);
    }
  };
}

export interface AgentNodeData extends Record<string, unknown> {
  agent: AgentState;
  rev: number;
  selected: boolean;
  /** Faded because a backend filter highlights other backends. */
  dimmed: boolean;
  direction: GraphDirection;
  /** Entered from the left, off a wrapped fan-out's spine. */
  fromSide?: boolean;
  /** Works on a task the user added from the dashboard. */
  requested?: boolean;
  /** Screenshots, videos and reports it recorded, and whether some arrived since the user last looked. */
  media?: number;
  mediaFresh?: boolean;
  onSelect: (id: string) => void;
}

export type AgentFlowNode = Node<AgentNodeData, "agent" | "member">;

function sameAgent(prev: { data: AgentNodeData }, next: { data: AgentNodeData }): boolean {
  return (
    prev.data.rev === next.data.rev &&
    prev.data.selected === next.data.selected &&
    prev.data.dimmed === next.data.dimmed &&
    prev.data.direction === next.data.direction &&
    prev.data.fromSide === next.data.fromSide &&
    prev.data.requested === next.data.requested &&
    prev.data.media === next.data.media &&
    prev.data.mediaFresh === next.data.mediaFresh
  );
}

function AgentCardView({ data, type }: NodeProps<AgentFlowNode>) {
  const { agent, selected, dimmed, direction, fromSide, requested, media, mediaFresh, onSelect } = data;
  const status = agentDisplayStatus(agent.status);
  const member = type === "member";
  const running = agent.status === "running";
  const kind = member ? undefined : agentKind(agent);
  const classes = ["agent-card", member ? "is-member" : "", `is-${status}`, `role-${agent.role}`, selected ? "is-selected" : "", dimmed ? "is-dimmed" : ""];
  return (
    <div
      className={classes.filter(Boolean).join(" ")}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`${agent.title}, ${statusLabel(agent.status)}`}
      onKeyDown={pressToSelect(agent.id, onSelect)}
    >
      <FlowHandles direction={direction} fromSide={fromSide} />
      <AgentAvatar backend={agent.backend} status={status} size={member ? "sm" : "md"} />
      <div className="agent-card-text">
        <span className="agent-card-title">{agent.title}</span>
        <span className="agent-card-activity">
          {running && !member ? <RunningCardActivity agent={agent} /> : <span className="agent-card-doing">{nodeActivity(agent)}</span>}
        </span>
      </div>
      {kind && <span className={`kind-badge kind-${kind}`}>{kind}</span>}
      {!member && media !== undefined && media > 0 && (
        <span className={`media-chip${mediaFresh ? " is-fresh" : ""}${requested ? " is-shifted" : ""}`} title={`${plural(media, "screenshot, video or report", "screenshots, videos and reports")}${mediaFresh ? ", some new" : ""}`}>
          <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="2" y="3" width="12" height="10" rx="1.5" />
            <path d="m2.5 11.5 3.6-3.3 2.6 2.4 1.8-1.6 3 2.6" />
          </svg>
          {media}
        </span>
      )}
      {requested && !member && <span className="request-chip" title="A task you added">Added by you</span>}
      {!agent.rolledUp && agent.role !== "subagent" && (agent.costUsd >= 0.01 || agent.costUnpriced) && <span className="cost-chip" title={cacheTitle(agent)}>{`${agent.costEstimated ? "~" : ""}${formatCostOf(agent)}`}</span>}
      {!member && (agent.contextTokens !== undefined || agent.fork) && (
        <span
          className={`context-chip${agent.fork ? " is-forked" : ""}`}
          title={[
            agent.contextTokens !== undefined ? `Context: ${agent.contextTokens.toLocaleString("en-US")} tokens on its latest turn, ${(agent.maxContextTokens ?? agent.contextTokens).toLocaleString("en-US")} at most${agent.contextResets ? `; reset ${agent.contextResets}×` : ""}` : "",
            agent.fork ? `Started ${FORK_LABEL[agent.fork.kind]}.` : "",
          ].filter(Boolean).join("\n")}
        >
          {agent.fork && <span aria-hidden="true">⑂ </span>}
          {agent.contextTokens !== undefined ? `ctx ${formatTokens(agent.contextTokens)}` : agent.fork?.kind}
        </span>
      )}
      {!member && agent.model && (
        <span className={`model-chip${agent.escalatedFrom ? " is-escalated" : ""}`} title={`${agent.backend} / ${agent.model}${agent.escalatedFrom ? `, escalated from ${agent.escalatedFrom}` : ""}`}>
          {agent.escalatedFrom && <span aria-hidden="true">↑ </span>}
          {shortModel(agent.model)}
        </span>
      )}
    </div>
  );
}

export const AgentCardNode = memo(AgentCardView, sameAgent);

function OrchestratorView({ data }: NodeProps<AgentFlowNode>) {
  const { agent, selected, direction, onSelect } = data;
  const status = agentDisplayStatus(agent.status);
  const activity = agent.status === "running" ? nodeActivity(agent) : agent.children.length > 0 ? `Started ${plural(agent.children.length, "agent")}` : nodeActivity(agent);
  // The node is the hub alone, so edges meet the circle; the label hangs beside it, clear of them.
  return (
    <div
      className={`orchestrator-node is-${status} is-${direction.toLowerCase()}${selected ? " is-selected" : ""}`}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      aria-label={`Orchestrator, ${statusLabel(agent.status)}`}
      onKeyDown={pressToSelect(agent.id, onSelect)}
    >
      <FlowHandles direction={direction} />
      <span className={`hub is-${status}`} aria-hidden="true">
        <svg viewBox="0 0 32 32">
          <circle className="hub-core" cx="16" cy="16" r="4.2" />
          {Array.from({ length: 8 }, (_, index) => {
            const angle = (index / 8) * Math.PI * 2;
            return <circle key={index} className="hub-dot" cx={16 + Math.cos(angle) * 11} cy={16 + Math.sin(angle) * 11} r="2" style={{ animationDelay: `${index * 0.15}s` }} />;
          })}
        </svg>
      </span>
      <div className="orchestrator-label">
        <span className="agent-card-title">{agent.title}</span>
        <span className="agent-card-activity">
          <span className="agent-card-doing">{activity}</span>
        </span>
      </div>
    </div>
  );
}

export const OrchestratorNode = memo(OrchestratorView, sameAgent);

export interface GroupNodeData extends Record<string, unknown> {
  groupId: string;
  members: AgentState[];
  /** Sum of member revs, so the group re-renders only when a member changed. */
  rev: number;
  collapsed: boolean;
  direction: GraphDirection;
  onToggle: (groupId: string) => void;
}

export type GroupFlowNode = Node<GroupNodeData, "subagents">;

function GroupView({ data }: NodeProps<GroupFlowNode>) {
  const { groupId, members, collapsed, direction, onToggle } = data;
  const running = members.filter((agent) => agent.status === "running").length;
  const done = members.filter((agent) => agent.status === "done").length;
  const cutOff = members.filter((agent) => agent.status === "cut_off").length;
  const summary = running > 0 ? `${running} running` : done === members.length ? "all done" : cutOff > 0 && done === 0 ? `${cutOff} cut off` : `${done} done`;
  const label = plural(members.length, "subagent");
  return (
    <div className={`subagent-group${collapsed ? " is-collapsed" : ""}${running > 0 ? " is-live" : ""}`}>
      <FlowHandles direction={direction} source={false} />
      <button
        type="button"
        className="group-head"
        aria-expanded={!collapsed}
        aria-label={collapsed ? `Show ${label}` : `Hide ${label}`}
        onClick={(event) => {
          event.stopPropagation();
          onToggle(groupId);
        }}
      >
        <svg className="group-chevron" viewBox="0 0 16 16" aria-hidden="true">
          <path d="m6 4.5 3.5 3.5L6 11.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {collapsed && (
          <span className="group-stack" aria-hidden="true">
            {members.slice(0, 4).map((agent) => (
              <AgentAvatar key={agent.id} backend={agent.backend} status={agentDisplayStatus(agent.status)} size="sm" />
            ))}
          </span>
        )}
        <span className="group-label">{label}</span>
        <span className={`group-count${running > 0 ? " is-running" : ""}`}>{collapsed ? members.length : summary}</span>
      </button>
    </div>
  );
}

export const GroupNode = memo(GroupView, (prev, next) => prev.data.rev === next.data.rev && prev.data.collapsed === next.data.collapsed && prev.data.direction === next.data.direction && prev.data.members.length === next.data.members.length);

export interface GoalNodeData extends Record<string, unknown> {
  title: string;
  revisions: number;
  met: boolean;
  selected: boolean;
  direction: GraphDirection;
}

export type GoalFlowNode = Node<GoalNodeData, "goal">;

export const GoalNode = memo(function GoalView({ data }: NodeProps<GoalFlowNode>) {
  return (
    <div className={`goal-pill${data.met ? " is-met" : ""}${data.selected ? " is-selected" : ""}`} role="button" tabIndex={0} aria-pressed={data.selected} aria-label={`Goal: ${data.title}`}>
      <FlowHandles direction={data.direction} target={false} />
      <span className="goal-flag" aria-hidden="true">
        {data.met ? (
          <svg viewBox="0 0 16 16">
            <path d="m4 8.4 2.6 2.6L12 5.4" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : (
          <svg viewBox="0 0 16 16">
            <path d="M4.5 14V2.5M4.5 3h7l-1.6 2.6L11.5 8.2h-7" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        )}
      </span>
      <span className="goal-pill-title">{data.title}</span>
    </div>
  );
});

export interface TrunkNodeData extends Record<string, unknown> {
  merges: MergeRecord[];
  branch: string;
  landedOn?: string;
  direction: GraphDirection;
}

export type TrunkFlowNode = Node<TrunkNodeData, "trunk">;

export function trunkSize(count: number, direction: GraphDirection): { width: number; height: number } {
  const { header, step, width } = SIZES.trunk;
  const dots = Math.max(1, count);
  return direction === "LR" ? { width, height: header + dots * step + 8 } : { width: 168 + dots * step + 18, height: 40 };
}

function mergeLabel(record: MergeRecord): string {
  const outcome = record.status === "merged" ? (record.sha ? record.sha.slice(0, 7) : "merged") : record.status === "merging" ? "merging" : record.status;
  return `${record.taskId} \u00b7 ${outcome}`;
}

export const TrunkNode = memo(function TrunkView({ data }: NodeProps<TrunkFlowNode>) {
  const { merges, direction, branch, landedOn } = data;
  const lr = direction === "LR";
  const { header, step } = SIZES.trunk;
  const merged = merges.filter((record) => record.status === "merged").length;
  return (
    <div className={`trunk-node is-${direction.toLowerCase()}${merges.some((record) => record.status === "merging") ? " is-merging" : ""}`}>
      <Handle id="out" type="source" position={lr ? Position.Bottom : Position.Right} isConnectable={false} />
      <div className="trunk-head" title={landedOn ? `${branch}, landed on ${landedOn}` : branch}>
        <svg className="trunk-icon" viewBox="0 0 16 16" aria-hidden="true">
          <circle cx="4.5" cy="3.5" r="1.6" />
          <circle cx="4.5" cy="12.5" r="1.6" />
          <circle cx="11.5" cy="5.5" r="1.6" />
          <path d="M4.5 5.1v5.8M11.5 7.1c0 2.6-2.4 3.4-7 3.8" />
        </svg>
        <span className="trunk-title">Integration</span>
        <span className="trunk-count">{merged}</span>
      </div>
      <div className="trunk-line" aria-hidden="true" />
      {merges.length === 0 && <span className="trunk-empty">No merges yet</span>}
      {merges.map((record, index) => {
        const offset = (lr ? header : 168) + index * step + step / 2;
        const style = lr ? { top: offset } : { left: offset };
        return (
          <div key={record.seq} className={`trunk-dot merge-${record.status}`} style={style} title={mergeLabel(record)}>
            <Handle id={`m-${record.seq}`} type="target" position={lr ? Position.Left : Position.Top} isConnectable={false} className="trunk-handle" />
            <span className="trunk-dot-mark" />
            {lr && <span className="trunk-dot-label">{mergeLabel(record)}</span>}
          </div>
        );
      })}
    </div>
  );
});

export interface MemoryNodeData extends Record<string, unknown> {
  entries: number;
  files: number;
  /** Agents that wrote at least one entry. */
  writers: number;
  direction: GraphDirection;
}

export type MemoryFlowNode = Node<MemoryNodeData, "memory">;

export const MemoryNode = memo(function MemoryView({ data }: NodeProps<MemoryFlowNode>) {
  return (
    <div className="memory-pill">
      <FlowHandles direction={data.direction} />
      <svg className="memory-icon" viewBox="0 0 16 16" aria-hidden="true">
        <ellipse cx="8" cy="3.8" rx="5" ry="1.9" />
        <path d="M3 3.8v8.4c0 1 2.2 1.9 5 1.9s5-.9 5-1.9V3.8M3 8c0 1 2.2 1.9 5 1.9S13 9 13 8" />
      </svg>
      <span className="memory-title">Shared memory</span>
      <span className="memory-count" title={`${plural(data.entries, "entry", "entries")} in ${plural(data.files, "file")} from ${plural(data.writers, "agent")}`}>
        {data.entries.toLocaleString()}
      </span>
    </div>
  );
});
