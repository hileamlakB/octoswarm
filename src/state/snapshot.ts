/**
 * A folded run state small enough to send to the dashboard, and that the dashboard can keep
 * folding events onto. Only display text the fold never reads back is trimmed: each agent's
 * transcript keeps its latest items with long text clipped, briefs are clipped, and the paths a
 * rejected commit touched are capped. Memory entries an agent added are the same objects as in
 * `state.memory`; they are sent once and linked again by `restoreSnapshot`.
 *
 * Folding events onto a restored snapshot and trimming again gives the same snapshot as trimming
 * the full fold (see tests/snapshot.test.ts), so a snapshot plus the events after it is as good as
 * the whole log for everything the dashboard shows from the run state.
 */
import type { RunEvent } from "../events/types.js";
import { createArtifactState } from "../artifacts/kinds.js";
import { createCoordinationState, type AgentNode, type MemoryEntry, type RunState, type TaskNode, type TranscriptItem } from "./run-state.js";

export const SNAPSHOT_FORMAT = 1;
/** Transcript items kept per agent; the agent panel loads the full transcript separately. */
export const SNAPSHOT_TRANSCRIPT_ITEMS = 8;
/** Longest message text, tool input or tool output kept, in characters. */
export const SNAPSHOT_TEXT_CHARS = 400;
export const SNAPSHOT_BRIEF_CHARS = 1_200;
/** Paths kept per rejected commit (the dashboard shows only the conflicts). */
export const SNAPSHOT_REJECTED_PATHS = 20;
export const CLIP_MARK = "… [clipped]";

export interface RunSnapshot {
  format: typeof SNAPSHOT_FORMAT;
  /** Events folded into `state`; the next event's index. */
  events: number;
  /** Seq of the last folded event (0 before any). */
  seq: number;
  /** Timestamp of the first event, for the replay clock. */
  firstTs?: string;
  /** Agents' `memoryAdded` are empty here; see `memoryAdded`. */
  state: RunState;
  /** Per agent: indexes into `state.memory`, or the entry itself when it is not there. */
  memoryAdded: Record<string, (number | MemoryEntry)[]>;
  /** A first paint only (see `liteSnapshotOf`): not for folding events onto. */
  lite?: true;
}

/** `text` cut to at most `max` characters, ending with CLIP_MARK when cut. Clipping twice changes nothing. */
export function clipText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, Math.max(0, max - CLIP_MARK.length))}${CLIP_MARK}` : text;
}

export function wasClipped(text: string | undefined): boolean {
  return text !== undefined && text.endsWith(CLIP_MARK);
}

function slimItem(item: TranscriptItem): TranscriptItem {
  if (item.kind === "message") return item.text.length > SNAPSHOT_TEXT_CHARS ? { ...item, text: clipText(item.text, SNAPSHOT_TEXT_CHARS) } : item;
  if (item.kind !== "tool") return item;
  const long = item.input.length > SNAPSHOT_TEXT_CHARS || (item.output?.length ?? 0) > SNAPSHOT_TEXT_CHARS;
  if (!long) return item;
  return { ...item, input: clipText(item.input, SNAPSHOT_TEXT_CHARS), ...(item.output !== undefined ? { output: clipText(item.output, SNAPSHOT_TEXT_CHARS) } : {}) };
}

/**
 * The snapshot of `state` after `events` events. Shares unchanged objects with `state`, so
 * serialize it (or clone it) before folding more events into `state`.
 */
export function snapshotOf(state: RunState, position: { events: number; firstTs?: string }): RunSnapshot {
  const memoryIndex = new Map<MemoryEntry, number>();
  state.memory.forEach((entry, index) => memoryIndex.set(entry, index));
  const agents: Record<string, AgentNode> = {};
  const memoryAdded: Record<string, (number | MemoryEntry)[]> = {};
  for (const [id, agent] of Object.entries(state.agents)) {
    if (agent.memoryAdded.length > 0) memoryAdded[id] = agent.memoryAdded.map((entry) => memoryIndex.get(entry) ?? entry);
    agents[id] = {
      ...agent,
      transcript: agent.transcript.slice(-SNAPSHOT_TRANSCRIPT_ITEMS).map(slimItem),
      memoryAdded: [],
      ...(agent.brief !== undefined ? { brief: clipText(agent.brief, SNAPSHOT_BRIEF_CHARS) } : {}),
    };
  }
  const coordination = state.coordination.commitRejections.some((item) => item.paths.length > SNAPSHOT_REJECTED_PATHS)
    ? { ...state.coordination, commitRejections: state.coordination.commitRejections.map((item) => (item.paths.length > SNAPSHOT_REJECTED_PATHS ? { ...item, paths: item.paths.slice(0, SNAPSHOT_REJECTED_PATHS) } : item)) }
    : state.coordination;
  return {
    format: SNAPSHOT_FORMAT,
    events: position.events,
    seq: state.lastSeq,
    ...(position.firstTs ? { firstTs: position.firstTs } : {}),
    state: { ...state, agents, coordination },
    memoryAdded,
  };
}

/**
 * The first screen of a snapshot, a few percent of its size: agents, tasks and merges keep what the
 * header, groups, graph and timeline draw (ids, links, status, times, usage, cost), and drop text
 * (transcripts, briefs, handoffs, files, diffs, task objectives), memory, messages and artifacts.
 * Agents' messages to the human and resource requests stay whole: they are few, and the header's
 * Inbox and Requests badges count them.
 * The dashboard draws it while the full snapshot loads, then replaces it; it never folds onto it.
 */
export function liteSnapshotOf(snapshot: RunSnapshot): RunSnapshot {
  const { state } = snapshot;
  const agents: Record<string, AgentNode> = {};
  for (const [id, agent] of Object.entries(state.agents)) {
    const { brief: _brief, handoff: _handoff, diffStat: _diffStat, summary: _summary, firstRequest: _firstRequest, openTools: _openTools, worktree: _worktree, branch: _branch, sessionId: _sessionId, ...rest } = agent;
    agents[id] = { ...rest, transcript: [], files: [], memoryGiven: [], memoryAdded: [] };
  }
  const tasks: Record<string, TaskNode> = {};
  for (const [id, task] of Object.entries(state.tasks)) {
    const { handoff: _handoff, pruned: _pruned, ...rest } = task;
    const { id: taskId, title, dependsOn, budget, profile, backend, model, revision, parent, fork } = task.spec;
    tasks[id] = { ...rest, spec: { id: taskId, title, objective: "", ownedPaths: [], dependsOn, definitionOfDone: [], budget, profile, backend, model, revision, parent, fork } };
  }
  return {
    ...snapshot,
    lite: true,
    memoryAdded: {},
    state: {
      ...state,
      agents,
      tasks,
      merges: state.merges.map((record) => (record.files.length > 0 ? { ...record, files: [] } : record)),
      memory: [],
      coordination: createCoordinationState(),
      artifacts: createArtifactState(),
      plans: [],
      notes: [],
      steers: [],
      wip: [],
      continuations: [],
    },
  };
}

/** Trims `state` in place to what its snapshot keeps; folding on from it stays exact for snapshots. */
export function trimState(state: RunState): void {
  for (const agent of Object.values(state.agents)) {
    if (agent.transcript.length > SNAPSHOT_TRANSCRIPT_ITEMS) agent.transcript = agent.transcript.slice(-SNAPSHOT_TRANSCRIPT_ITEMS);
    agent.transcript = agent.transcript.map(slimItem);
    if (agent.brief !== undefined) agent.brief = clipText(agent.brief, SNAPSHOT_BRIEF_CHARS);
  }
  for (const item of state.coordination.commitRejections) if (item.paths.length > SNAPSHOT_REJECTED_PATHS) item.paths = item.paths.slice(0, SNAPSHOT_REJECTED_PATHS);
}

/** The run state in a snapshot (parsed from JSON), with agents' memory entries linked again. Mutates the snapshot. */
export function restoreSnapshot(snapshot: RunSnapshot): RunState {
  const { state } = snapshot;
  for (const [id, links] of Object.entries(snapshot.memoryAdded)) {
    const agent = state.agents[id];
    if (agent) agent.memoryAdded = links.map((link) => (typeof link === "number" ? (state.memory[link] as MemoryEntry) : link));
  }
  return state;
}

/**
 * The event with the text a snapshot would clip already clipped: what replay playback folds,
 * where the agent panel shows the snapshot's transcript anyway.
 */
export function slimEvent(event: RunEvent): RunEvent {
  switch (event.type) {
    case "tool_call":
      return event.input.length > SNAPSHOT_TEXT_CHARS ? { ...event, input: clipText(event.input, SNAPSHOT_TEXT_CHARS) } : event;
    case "tool_result":
      return event.output.length > SNAPSHOT_TEXT_CHARS ? { ...event, output: clipText(event.output, SNAPSHOT_TEXT_CHARS) } : event;
    case "message":
      return event.text.length > SNAPSHOT_TEXT_CHARS ? { ...event, text: clipText(event.text, SNAPSHOT_TEXT_CHARS) } : event;
    case "agent_spawned":
      return event.brief !== undefined && event.brief.length > SNAPSHOT_BRIEF_CHARS ? { ...event, brief: clipText(event.brief, SNAPSHOT_BRIEF_CHARS) } : event;
    case "commit_rejected":
      return event.paths.length > SNAPSHOT_REJECTED_PATHS ? { ...event, paths: event.paths.slice(0, SNAPSHOT_REJECTED_PATHS) } : event;
    default:
      return event;
  }
}
