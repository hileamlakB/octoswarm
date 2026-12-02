import type { AgentNode } from "../../../src/state/run-state";
import { fixPlurals } from "../lib/activity";
import { agentDisplayStatus, elapsed, formatCostOf, formatDuration, formatTokens, roleLabel, totalTokens } from "../lib/format";
import { BackendMark, Stat, StatLine, StatusText } from "./primitives";

export interface HoverMessageLine {
  id: string;
  time: string;
  family: string;
  kind: string;
  text: string;
  status: string;
  state: string;
}

export type Hover = { x: number; y: number } & (
  | { kind: "agent"; agentId: string }
  | { kind: "edge"; text: string }
  | { kind: "messages"; title: string; count: string; lines: HoverMessageLine[]; more: number }
);

/** Floating detail card for the hovered node or edge, positioned inside the graph container. */
export function HoverCard({ hover, agent, nowMs }: { hover: Hover; agent?: AgentNode; nowMs: number }) {
  const style = { left: hover.x + 14, top: hover.y + 14 };
  if (hover.kind === "edge") {
    return (
      <div className="hover-card is-edge" style={style}>
        {hover.text}
      </div>
    );
  }
  if (hover.kind === "messages") {
    return (
      <div className="hover-card is-messages" style={style}>
        <div className="hover-title">{hover.title}</div>
        <div className="hover-sub">{hover.count}</div>
        <ol className="hover-messages">
          {hover.lines.map((line) => (
            <li key={line.id} className={`fam-${line.family}`}>
              <span className="msg-time">{line.time}</span>
              <span className="msg-kind">{line.kind}</span>
              <span className="hover-message-text">{line.text}</span>
              <span className={`msg-status is-${line.state}`}>{line.status}</span>
            </li>
          ))}
        </ol>
        <div className="hover-hint">{hover.more > 0 ? `${hover.more} earlier. ` : ""}Click to open the conversation.</div>
      </div>
    );
  }
  if (!agent) return null;
  const tokens = totalTokens(agent.usage);
  const running = agent.status === "running";
  const detail = running ? agent.activity : agent.summary?.split("\n").find((line) => line.trim() && !line.startsWith("#"));
  return (
    <div className="hover-card" style={style}>
      <div className="hover-title">{agent.title}</div>
      <div className="hover-sub">
        <StatusText status={agentDisplayStatus(agent.status)} />
        {agent.role === "orchestrator" ? <span>{roleLabel(agent.role)}</span> : <BackendMark backend={agent.backend} model={agent.model} />}
      </div>
      <StatLine>
        <Stat value={formatDuration(elapsed(agent.spawnedAt, agent.finishedAt, nowMs))} />
        {tokens > 0 && <Stat value={formatTokens(tokens)} label="tokens" />}
        {agent.contextTokens !== undefined && <Stat value={formatTokens(agent.contextTokens)} label="in context" />}
        {(agent.costUsd > 0 || agent.costUnpriced) && <Stat value={formatCostOf(agent)} label={agent.costUnpriced ? "cost" : undefined} />}
        {agent.toolCalls > 0 && <Stat value={agent.toolCalls} label={agent.toolCalls === 1 ? "tool call" : "tool calls"} />}
      </StatLine>
      {detail && <div className={`hover-detail${running ? " is-live" : ""}`}>{fixPlurals(detail.replace(/^[-*]\s+/, ""))}</div>}
    </div>
  );
}
