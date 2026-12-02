import type { AgentNode, RunState } from "../../../src/state/run-state.js";
import { ORCHESTRATOR_ID } from "../../../src/events/types.js";
import { coordinationOf, messageLinkInfo, messageLinks } from "./coordination.js";
import { agentDisplayStatus, type DisplayStatus } from "./format.js";

/** Kinds of directed edges in the agent graph. */
export type FlowKind = "goal" | "spawn" | "return" | "dependency" | "memory" | "memory-trunk" | "merge" | "conflict" | "message";

export const MEMORY_NODE_ID = "__memory";
export const INTEGRATION_NODE_ID = "__integration";
export const GOAL_NODE_ID = "__goal";

export interface FlowEdgeData extends Record<string, unknown> {
  kind: FlowKind;
  /** One line describing what flowed along the edge, shown on hover. */
  info: string;
  /** Seq of the event that last sent information along this edge; a change animates the edge. */
  flowSeq?: number;
  /** True when that event is among the latest in the log, so a freshly mounted edge animates once. */
  recent: boolean;
  status?: DisplayStatus;
  /** Merge edges: what happened to the branch. */
  merge?: "merging" | "merged" | "conflict" | "skipped";
  /** Memory edges: entries written and memory files read. */
  writes?: number;
  reads?: number;
  /** Memory edges: the latest memory flow was a write (toward memory), not a read. */
  wroteLast?: boolean;
  /** Message edges: who the messages come from, for their colour. */
  family?: "agents" | "planner" | "system";
  /** Message edges: how many messages went along it. */
  count?: number;
}

export interface FlowEdgeSpec {
  id: string;
  source: string;
  target: string;
  sourceHandle: string;
  targetHandle: string;
  data: FlowEdgeData;
}

export interface FlowOptions {
  dependencies: boolean;
  memory: boolean;
  /** Coordination messages between agents; on unless set to false. */
  messages?: boolean;
  /** Draw the goal node's edge into the orchestrator. */
  goal?: boolean;
  /** Folded earlier attempts to the attempt drawn in their place: their edges attach to it. */
  fold?: ReadonlyMap<string, string>;
}

/** How many of the latest events count as "just happened" for edges that mount mid-stream. */
const RECENT_EVENTS = 12;

function plural(count: number, word: string, many = `${word}s`): string {
  return `${count} ${count === 1 ? word : many}`;
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

function formatChars(chars: number): string {
  return chars < 1000 ? `${chars} characters` : `${(chars / 1000).toFixed(1)}k characters`;
}

function spawnInfo(agent: AgentNode): string {
  if (agent.role === "subagent") return agent.brief ? `Asked: ${clip(agent.brief, 90)}` : "Started by its parent";
  const slices = agent.memoryGiven.length;
  const chars = agent.memoryGiven.reduce((sum, slice) => sum + slice.chars, 0);
  const brief = agent.role === "planner" ? "Sent the planning brief" : "Sent the task brief";
  return slices > 0 ? `${brief} and ${plural(slices, "memory file")} (${formatChars(chars)})` : brief;
}

function returnInfo(agent: AgentNode): string {
  if (agent.planResult) {
    const { added, cancelled, goalComplete } = agent.planResult;
    const parts = [`${plural(added.length, "task")} added`];
    if (cancelled.length > 0) parts.push(`${cancelled.length} cancelled`);
    if (goalComplete) parts.push("goal complete");
    return `Returned a plan: ${parts.join(", ")}`;
  }
  if (agent.handoff?.kind === "blocked") return `Blocked: ${clip(agent.summary ?? agent.handoff.content, 80)}`;
  if (agent.handoff) {
    const files = agent.diffStat?.files.length;
    return files === undefined ? "Returned a handoff note" : `Returned a handoff note, ${plural(files, "file")} changed`;
  }
  return agent.summary ? `Returned: ${clip(agent.summary, 90)}` : "Returned its result";
}

function memoryReadInfo(agent: AgentNode): string {
  const sources = agent.memoryGiven.map((slice) => slice.source);
  const shown = sources.slice(0, 3).join(", ");
  return `Read ${plural(sources.length, "memory file")}: ${shown}${sources.length > 3 ? `, +${sources.length - 3}` : ""}`;
}

function memoryWriteInfo(agent: AgentNode): string {
  const counts = new Map<string, number>();
  for (const entry of agent.memoryAdded) counts.set(entry.kind, (counts.get(entry.kind) ?? 0) + 1);
  const parts = [...counts.entries()].map(([kind, count]) => `${count} ${kind}`);
  return `Wrote ${plural(agent.memoryAdded.length, "entry", "entries")}: ${parts.join(", ")}`;
}

/**
 * One edge per agent that touched shared memory, however many entries it wrote: the count is in
 * the data, not in the number of lines. Reads are the memory slices sent with its brief.
 */
export function memoryEdge(state: RunState, agent: AgentNode): FlowEdgeSpec | undefined {
  const reads = agent.flows.memoryRead !== undefined ? agent.memoryGiven.length : 0;
  const writes = agent.memoryAdded.length;
  if (reads === 0 && writes === 0) return undefined;
  const readSeq = reads > 0 ? agent.flows.memoryRead : undefined;
  const writeSeq = writes > 0 ? agent.flows.memoryWrite : undefined;
  const seq = Math.max(readSeq ?? 0, writeSeq ?? 0) || undefined;
  const info = [writes > 0 ? memoryWriteInfo(agent) : "", reads > 0 ? memoryReadInfo(agent) : ""].filter(Boolean).join(" \u00b7 ");
  return {
    id: `memory:${agent.id}`,
    source: agent.id,
    target: MEMORY_NODE_ID,
    sourceHandle: "out",
    targetHandle: "in",
    data: { kind: "memory", info, flowSeq: seq, recent: seq !== undefined && seq > state.lastSeq - RECENT_EVENTS, reads, writes, wroteLast: writeSeq !== undefined && writeSeq === seq },
  };
}

/** The one line always drawn between shared memory and the orchestrator, summing every agent's traffic. */
export function memoryTrunk(state: RunState, root: string): FlowEdgeSpec {
  const writers = new Set(state.memory.map((entry) => entry.agentId));
  const files = new Set(state.memory.map((entry) => entry.file)).size;
  const briefs = state.agentOrder.filter((id) => (state.agents[id]?.memoryGiven.length ?? 0) > 0).length;
  const last = state.memory.at(-1)?.seq;
  const parts = [`${plural(state.memory.length, "entry", "entries")} in ${plural(files, "file")} from ${plural(writers.size, "agent")}`];
  if (briefs > 0) parts.push(`sent with ${plural(briefs, "brief")}`);
  return {
    id: "memory-trunk",
    source: MEMORY_NODE_ID,
    target: root,
    sourceHandle: "out",
    targetHandle: "in",
    data: { kind: "memory-trunk", info: `Shared memory: ${parts.join(", ")}`, flowSeq: last, recent: last !== undefined && last > state.lastSeq - RECENT_EVENTS, writes: state.memory.length },
  };
}

/** True when `ancestorId` is `agentId`'s parent, grandparent, and so on. */
function isAncestor(state: RunState, ancestorId: string, agentId: string): boolean {
  for (let id = state.agents[agentId]?.parentId; id; id = state.agents[id]?.parentId) if (id === ancestorId) return true;
  return false;
}

/**
 * One directed edge per sender/recipient pair of coordination messages (message_sent events, not
 * transcript messages). Broadcasts fan out to the recipients recorded when they were sent.
 */
export function buildMessageEdges(state: RunState, visibleIds: readonly string[], fold?: ReadonlyMap<string, string>): FlowEdgeSpec[] {
  const visible = new Set(visibleIds);
  const drawn = (id: string): string => fold?.get(id) ?? id;
  const recent = (seq: number): boolean => seq > state.lastSeq - RECENT_EVENTS;
  const edges: FlowEdgeSpec[] = [];
  const byPair = new Map<string, FlowEdgeSpec>();
  for (const link of messageLinks(coordinationOf(state))) {
    const source = drawn(link.source);
    const target = drawn(link.target);
    if (source === target || !visible.has(source) || !visible.has(target)) continue;
    const id = `message:${source}->${target}`;
    const existing = byPair.get(id);
    if (existing) {
      // Folded attempts' mail joins the line of the attempt that continued them.
      const latest = link.lastSeq > (existing.data.flowSeq ?? 0);
      existing.data = { ...existing.data, info: latest ? messageLinkInfo(link) : existing.data.info, flowSeq: Math.max(existing.data.flowSeq ?? 0, link.lastSeq), recent: existing.data.recent || recent(link.lastSeq), count: (existing.data.count ?? 0) + link.messages.length };
      continue;
    }
    // Messages up the tree leave from the left like results do; others go out like spawns.
    const upward = isAncestor(state, target, source);
    const edge: FlowEdgeSpec = {
      id,
      source,
      target,
      sourceHandle: upward ? "return-out" : "spawn-out",
      targetHandle: upward ? "return-in" : "spawn-in",
      data: { kind: "message", info: messageLinkInfo(link), flowSeq: link.lastSeq, recent: recent(link.lastSeq), family: source === ORCHESTRATOR_ID ? "system" : "agents", count: link.messages.length },
    };
    byPair.set(id, edge);
    edges.push(edge);
  }
  // The planner passing the user's feedback on to running agents, one edge per planner/recipient pair.
  const forwards = new Map<string, { source: string; target: string; count: number; lastSeq: number; text: string }>();
  for (const steer of state.steers) {
    if (steer.source !== "planner" || !steer.from) continue;
    const target = drawn(steer.deliveredTo ?? steer.agentId);
    if (!visible.has(steer.from) || !visible.has(target)) continue;
    const key = `${steer.from}->${target}`;
    const link = forwards.get(key) ?? { source: steer.from, target, count: 0, lastSeq: steer.seq, text: steer.text };
    link.count++;
    if (steer.seq >= link.lastSeq) Object.assign(link, { lastSeq: steer.seq, text: steer.text });
    forwards.set(key, link);
  }
  for (const link of forwards.values()) {
    const info = `Planner passed on your feedback${link.count > 1 ? ` (${link.count} messages)` : ""}: ${link.text.slice(0, 120)}`;
    const existing = edges.find((edge) => edge.source === link.source && edge.target === link.target);
    if (existing) {
      existing.data = { ...existing.data, info: `${existing.data.info}\n${info}`, flowSeq: Math.max(existing.data.flowSeq ?? 0, link.lastSeq), recent: existing.data.recent || recent(link.lastSeq), count: (existing.data.count ?? 0) + link.count };
      continue;
    }
    edges.push({
      id: `forward:${link.source}->${link.target}`,
      source: link.source,
      target: link.target,
      sourceHandle: "spawn-out",
      targetHandle: "spawn-in",
      data: { kind: "message", info, flowSeq: link.lastSeq, recent: recent(link.lastSeq), family: "planner", count: link.count },
    });
  }
  return edges;
}

/** Builds the directed edges for the visible agents: spawn, result return, dependencies, memory and messages. */
export function buildFlowEdges(state: RunState, visibleIds: readonly string[], options: FlowOptions): FlowEdgeSpec[] {
  const visible = new Set(visibleIds);
  const drawn = (id: string): string => options.fold?.get(id) ?? id;
  const recent = (seq: number | undefined): boolean => seq !== undefined && seq > state.lastSeq - RECENT_EVENTS;
  const edges: FlowEdgeSpec[] = [];
  const latestWorker = new Map<string, string>();
  const root = state.agentOrder[0];
  if (options.goal && root && visible.has(root)) {
    const first = state.plans[0]?.seq;
    edges.push({
      id: `goal:${root}`,
      source: GOAL_NODE_ID,
      target: root,
      sourceHandle: "goal-out",
      targetHandle: "spawn-in",
      data: { kind: "goal", info: state.plans.length > 0 ? `Planned in ${plural(state.plans.length, "revision")}` : "The goal the run works toward", flowSeq: first, recent: false },
    });
  }

  for (const id of visibleIds) {
    const agent = state.agents[id];
    if (!agent) continue;
    if (agent.role === "worker" && agent.taskId) latestWorker.set(agent.taskId, id);
    const parentId = agent.parentId === undefined ? undefined : drawn(agent.parentId);
    if (parentId && visible.has(parentId)) {
      edges.push({
        id: `spawn:${id}`,
        source: parentId,
        target: id,
        sourceHandle: "spawn-out",
        targetHandle: "spawn-in",
        data: { kind: "spawn", info: spawnInfo(agent), flowSeq: agent.flows.spawned, recent: recent(agent.flows.spawned), status: agentDisplayStatus(agent.status) },
      });
      if (agent.flows.returned !== undefined) {
        edges.push({
          id: `return:${id}`,
          source: id,
          target: parentId,
          sourceHandle: "return-out",
          targetHandle: "return-in",
          data: { kind: "return", info: returnInfo(agent), flowSeq: agent.flows.returned, recent: recent(agent.flows.returned) },
        });
      }
    }
    if (!options.memory || agent.role === "orchestrator") continue;
    const memory = memoryEdge(state, agent);
    if (memory) edges.push(memory);
  }
  if (options.memory && root && visible.has(root)) edges.push(memoryTrunk(state, root));

  for (const record of state.merges) {
    // A managed agent's merge into its caller's branch shows as its return to the caller.
    if (record.into) continue;
    const recorded = record.agentId ?? state.tasks[record.taskId]?.agentIds.at(-1);
    const worker = recorded === undefined ? undefined : drawn(recorded);
    if (!worker || !visible.has(worker)) continue;
    const files = record.files.length > 0 ? `, ${plural(record.files.length, "file")}` : "";
    const sha = record.sha ? ` as ${record.sha.slice(0, 7)}` : "";
    const info =
      record.status === "merged"
        ? `Merged ${record.taskId}${sha}${files}`
        : record.status === "conflict"
          ? `Conflict merging ${record.taskId}: ${record.detail ?? "conflicting files"}`
          : record.status === "skipped"
            ? `Skipped ${record.taskId}: ${record.detail ?? "already merged"}`
            : `Merging ${record.taskId}${files}`;
    const seq = record.finishedSeq ?? record.seq;
    edges.push({
      id: `merge:${record.seq}`,
      source: worker,
      target: INTEGRATION_NODE_ID,
      sourceHandle: "spawn-out",
      targetHandle: "merge-in",
      data: { kind: "merge", info, flowSeq: seq, recent: recent(seq), merge: record.status },
    });
    if (record.status !== "conflict") continue;
    const planner = state.agentOrder.map((id) => state.agents[id]).find((agent) => agent?.role === "planner" && agent.flows.spawned > seq);
    if (!planner || !visible.has(planner.id)) continue;
    edges.push({
      id: `conflict:${record.seq}`,
      source: INTEGRATION_NODE_ID,
      target: planner.id,
      sourceHandle: "conflict-out",
      targetHandle: "return-in",
      data: { kind: "conflict", info: `Conflict in ${record.detail ?? record.taskId} routed to ${planner.title}`, flowSeq: planner.flows.spawned, recent: recent(planner.flows.spawned) },
    });
  }

  if (options.dependencies) {
    for (const [taskId, target] of latestWorker) {
      for (const dep of state.tasks[taskId]?.spec.dependsOn ?? []) {
        const source = latestWorker.get(dep);
        const upstream = state.tasks[dep];
        if (!source || !upstream) continue;
        const stated = state.tasks[taskId]?.spec.dependencyReasons?.[dep];
        const why = stated?.reason ? `: ${stated.reason}${stated.kind ? ` (${stated.kind})` : ""}` : "";
        const info = `${upstream.mergeSha ? `${upstream.spec.title} was merged before this started` : `Waits for ${upstream.spec.title}`}${why}`;
        edges.push({
          id: `dependency:${dep}->${taskId}`,
          source,
          target,
          sourceHandle: "spawn-out",
          targetHandle: "spawn-in",
          data: { kind: "dependency", info, flowSeq: upstream.mergeSeq, recent: recent(upstream.mergeSeq) },
        });
      }
    }
  }
  if (options.messages !== false) edges.push(...buildMessageEdges(state, visibleIds, options.fold));
  return edges;
}

/** Message lines the graph draws at most; past this only the most recent conversations are kept. */
export const MAX_CONVERSATION_EDGES = 300;

/** One key for both directions of a conversation. */
export function conversationOf(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

/**
 * Past `limit` conversations, the `limit` with the latest messages (keys from conversationOf);
 * undefined when every conversation fits.
 */
export function recentConversations(specs: readonly FlowEdgeSpec[], limit = MAX_CONVERSATION_EDGES): { keep?: Set<string>; total: number } {
  const latest = new Map<string, number>();
  for (const spec of specs) {
    if (spec.data.kind !== "message") continue;
    const key = conversationOf(spec.source, spec.target);
    latest.set(key, Math.max(latest.get(key) ?? 0, spec.data.flowSeq ?? 0));
  }
  if (latest.size <= limit) return { total: latest.size };
  const keep = new Set(
    [...latest]
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([key]) => key),
  );
  return { keep, total: latest.size };
}
