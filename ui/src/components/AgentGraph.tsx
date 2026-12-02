import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Background, BackgroundVariant, ControlButton, Controls, MarkerType, MiniMap, Position, ReactFlow, useReactFlow, useStore, useStoreApi, useUpdateNodeInternals, type Node, type NodeHandle } from "@xyflow/react";
import type { RunState } from "../../../src/state/run-state";
import { cameraMove, hubRing, hubViewport, intersectsViewport, type Box, type CameraFrame, type Viewport } from "../lib/camera";
import { buildGeometry, memoryPosition, memoryTrunkRoute, routeBetween, routeToTrunk, type NodeBox } from "../lib/edgeRoutes";
import { MEMORY_NODE_ID, buildFlowEdges, conversationOf, recentConversations, type FlowEdgeSpec } from "../lib/flows";
import { agentDisplayStatus, kindDimmed, plural, runTitleOf, timeOfDay, type DisplayStatus, type KindFilter } from "../lib/format";
import { GOAL_ID, SIZES, TRUNK_ID, buildGraphModel, cameraFocus, groupSize, isGroupId, layoutGraph, lineageOf, memberOffset, memoryFocus, nodeHandles, trunkHandles, type GraphModel, type HandleSpec } from "../lib/graphModel";
import { useAbandoned } from "../lib/abandoned";
import { useFollowAgents, useGraphDirection, useMotion, type GraphDirection } from "../lib/graphPrefs";
import { NowContext } from "../lib/now";
import { artifactCount, seenCount, useArtifactsSeen } from "../lib/artifacts";
import {
  AgentCardNode,
  GoalNode,
  GroupNode,
  MemoryNode,
  OrchestratorNode,
  TrunkNode,
  trunkSize,
  type AgentFlowNode,
  type GoalFlowNode,
  type GroupFlowNode,
  type MemoryFlowNode,
  type TrunkFlowNode,
} from "./AgentNode";
import { FlowEdge, LateralEdge, type FlowEdgeType, type GraphEdgeData } from "./FlowEdge";
import { HoverCard, type Hover } from "./HoverCard";
import { KINDS, messagesBetween, participantName, previewOf, type MessageFeed } from "../lib/messages";

const NODE_TYPES = { agent: AgentCardNode, member: AgentCardNode, orchestrator: OrchestratorNode, subagents: GroupNode, goal: GoalNode, trunk: TrunkNode, memory: MemoryNode };
const EDGE_TYPES = { flow: FlowEdge, lateral: LateralEdge };
const LATERAL = new Set(["message", "dependency", "memory", "memory-trunk", "conflict"]);

interface AgentGraphProps {
  state: RunState;
  version: string;
  nowMs: number;
  selectedId?: string;
  onSelect: (agentId: string | undefined) => void;
  showDependencies: boolean;
  showMemory: boolean;
  /** When set, agents of other backends are faded. */
  highlightBackend?: string;
  /** When set, agents of the other kind are faded. */
  kindFilter?: KindFilter;
  /** Show the run's goal as the root node; clicking it selects GOAL_ID. */
  showGoal?: boolean;
  /** Messages for edge hover cards. */
  feed?: MessageFeed;
  /** Fade everything that is not a message or an agent that sent or received one. */
  messagesOnly?: boolean;
  /** Agents to bring forward, such as the sender and recipients of a message picked elsewhere. */
  highlight?: readonly string[];
  /** A message edge was clicked. */
  onOpenMessages?: (a: string, b: string) => void;
  /** The run's history is still arriving. */
  loading?: boolean;
}

/** Message edges hover with at most this many of their latest messages. */
const HOVER_MESSAGES = 4;

/**
 * Where the camera was in each run, so switching to another view and back keeps it there. The graph
 * unmounts while another view is open.
 */
const cameras = new Map<string, { direction: GraphDirection; viewport: Viewport; moved: boolean }>();

/**
 * Above this many nodes, a fit while following new agents that would drop below OVERVIEW_ZOOM zooms
 * to active or selected work instead, and a minimap appears while part of the graph is out of view.
 */
const FOCUS_THRESHOLD = 12;
const MINIMAP_THRESHOLD = 14;
/** Below this zoom the activity line is unreadable, so nodes show only their title. */
const COMPACT_ZOOM = 0.55;
/** Following new agents shows the whole graph down to this zoom, then zooms to active work instead. */
const OVERVIEW_ZOOM = 0.4;
/** Framing active work with the orchestrator is worth it down to this zoom; below it, the work alone. */
const FOCUS_ZOOM = 0.5;
/** A fit on active work stops here, so a single card never fills the frame. */
const FOCUS_MAX_ZOOM = 0.8;
const RECENT_EVENTS = 12;
/** A state change of more events than this is a scrub, not playback. */
const JUMP_EVENTS = 60;
const ENTER_MS = 450;
const FIT_DEBOUNCE_MS = 500;
const FIT_PADDING = 0.12;

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

const SIDES = { left: Position.Left, right: Position.Right, top: Position.Top, bottom: Position.Bottom } as const;

function handles(specs: HandleSpec[]): NodeHandle[] {
  return specs.map((spec) => ({ ...spec, position: SIDES[spec.position] }));
}

/** Whether flow-space `bounds` lie inside the visible part of a viewport of `screen` size. */
function inViewport(bounds: Rect, viewport: { x: number; y: number; zoom: number }, screen: { width: number; height: number }): boolean {
  const left = -viewport.x / viewport.zoom;
  const top = -viewport.y / viewport.zoom;
  return bounds.x >= left && bounds.y >= top && bounds.x + bounds.width <= left + screen.width / viewport.zoom && bounds.y + bounds.height <= top + screen.height / viewport.zoom;
}

/** The node an agent is drawn in: itself, or its group when the group is collapsed. */
function drawnAs(model: GraphModel, visible: ReadonlySet<string>, agentId: string): string | undefined {
  const id = model.foldInto.get(agentId) ?? agentId;
  if (visible.has(id)) return id;
  const group = model.groupOf[id];
  return group && model.groups.some((item) => item.id === group && item.collapsed) ? group : undefined;
}

function groupStatus(state: RunState, members: readonly string[]): DisplayStatus {
  const statuses = members.map((id) => state.agents[id]?.status);
  if (statuses.includes("running")) return "running";
  if (statuses.every((status) => status === "failed" || status === "interrupted")) return "failed";
  if (statuses.every((status) => status === "cut_off")) return "cut_off";
  return "done";
}

export function AgentGraph({ state, version, nowMs, selectedId, onSelect, showDependencies, showMemory, highlightBackend, kindFilter, showGoal = false, feed, messagesOnly = false, highlight, onOpenMessages, loading = false }: AgentGraphProps) {
  const [direction] = useGraphDirection();
  const [motion] = useMotion();
  const [follow] = useFollowAgents();
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [hover, setHover] = useState<Hover>();
  const [hoverFocus, setHoverFocus] = useState<string>();
  const clearFocusTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const container = useRef<HTMLDivElement>(null);
  const { fitView, getViewport, getNodesBounds, setCenter } = useReactFlow();
  const flowStore = useStoreApi();
  const updateNodeInternals = useUpdateNodeInternals();
  const lr = direction === "LR";
  const artifactsSeen = useArtifactsSeen();
  const mediaOf = (id: string): { media?: number; mediaFresh?: boolean } => {
    const media = artifactCount(state, id);
    return media > 0 ? { media, mediaFresh: id !== selectedId && media > seenCount(artifactsSeen, state.runId, id) } : {};
  };

  const toggleGroup = useCallback((id: string) => {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const collapsedKey = [...collapsed].sort().join("|");
  const { hidden, folded } = useAbandoned(state, version);
  const model = useMemo(() => buildGraphModel(state, collapsed, hidden, folded), [state.agentOrder.length, collapsedKey, hidden, folded]);
  const visibleSet = useMemo(() => new Set(model.visible), [model]);
  const root = state.agentOrder[0];
  const withGoal = showGoal && root !== undefined;
  const layout = useMemo(() => layoutGraph(state, model, { direction, goal: withGoal }), [model, direction, withGoal]);
  const hasWorkers = model.cards.some((id) => state.agents[id]?.role === "worker");
  const merges = state.merges.filter((record) => !record.into);

  // A scrub jump changes many flows at once: move without sending packets.
  const lastSeqSeen = useRef(state.lastSeq);
  const quiet = state.lastSeq < lastSeqSeen.current || state.lastSeq - lastSeqSeen.current > JUMP_EVENTS;
  useEffect(() => {
    lastSeqSeen.current = state.lastSeq;
  });

  // Nodes play their enter animation once, when they first appear; re-renders never replay it.
  const firstSeen = useRef(new Map<string, number>());
  const isNew = (id: string, now: number): boolean => {
    const seen = firstSeen.current.get(id);
    if (seen === undefined) {
      firstSeen.current.set(id, now);
      return !quiet;
    }
    return now - seen < ENTER_MS;
  };
  // React Flow measures a node's handles when it mounts, mid enter animation while it is scaled down, and
  // keeps them until the node object is next replaced. Measure again once the animation is over.
  const entering = useRef(new Set<string>());
  const enterTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

  const focusId = hoverFocus ?? (selectedId && (state.agents[selectedId] || selectedId === GOAL_ID) ? selectedId : undefined);
  const highlightKey = highlight?.join("|") ?? "";
  const highlighted = useMemo(() => {
    if (!highlight || highlight.length === 0) return undefined;
    const ids = new Set<string>();
    for (const id of highlight) {
      const drawn = drawnAs(model, visibleSet, id);
      if (drawn) ids.add(drawn);
    }
    return ids.size > 0 ? ids : undefined;
  }, [highlightKey, model, visibleSet]);
  const messaging = useMemo(() => {
    if (!messagesOnly) return undefined;
    const ids = new Set<string>(root ? [root] : []);
    for (const item of feed?.items ?? []) {
      if (item.family !== "agents" && item.family !== "planner" && item.family !== "system") continue;
      for (const id of item.agents) {
        const drawn = drawnAs(model, visibleSet, id);
        if (drawn) ids.add(drawn);
      }
    }
    return ids;
  }, [messagesOnly, feed, model, visibleSet, root]);
  const focus = useMemo(() => {
    if (!focusId) return highlighted ?? messaging;
    if (focusId === MEMORY_NODE_ID) return memoryFocus(state, model);
    const lineage = lineageOf(state, model, focusId);
    const agent = state.agents[focusId];
    if (showMemory && agent && (agent.memoryAdded.length > 0 || agent.memoryGiven.length > 0)) lineage.add(MEMORY_NODE_ID);
    return lineage;
  }, [focusId, model, version, showMemory, highlighted, messaging]);
  const faded = (id: string): string => (focus ? (focus.has(id) ? "in-focus" : "is-faded") : "");

  const nodes = useMemo(() => {
    const { positions, bounds } = layout;
    const list: Node[] = [];
    if (withGoal) {
      const goal: GoalFlowNode = {
        id: GOAL_ID,
        type: "goal",
        position: positions[GOAL_ID] ?? { x: 0, y: 0 },
        initialWidth: SIZES.goal.width,
        initialHeight: SIZES.goal.height,
        handles: handles(nodeHandles(SIZES.goal, direction, { target: false })),
        data: { title: runTitleOf(state), revisions: state.plans.length, met: state.goalComplete, selected: selectedId === GOAL_ID, direction },
        className: faded(GOAL_ID),
      };
      list.push(goal);
    }
    const agentNode = (id: string, type: "agent" | "member" | "orchestrator", position: { x: number; y: number }, parentId?: string): AgentFlowNode => {
      const agent = state.agents[id];
      if (!agent) throw new Error(`Missing agent ${id}`);
      const size = type === "member" ? { width: SIZES.group.width - 2 * SIZES.group.pad, height: SIZES.group.row } : type === "orchestrator" ? SIZES.orchestrator : SIZES.card;
      const fromSide = layout.combs[id] !== undefined;
      return {
        id,
        type: type as "agent",
        position,
        initialWidth: size.width,
        initialHeight: size.height,
        handles: handles(nodeHandles(size, direction, { fromSide })),
        ...(parentId ? { parentId, extent: "parent" as const } : {}),
        data: {
          agent,
          rev: agent.rev,
          selected: id === selectedId || (selectedId !== undefined && model.foldInto.get(selectedId) === id),
          dimmed: (highlightBackend !== undefined && agent.backend !== highlightBackend && agent.role !== "orchestrator") || kindDimmed(agent, kindFilter),
          direction,
          fromSide,
          requested: agent.role === "worker" && agent.taskId !== undefined && state.tasks[agent.taskId]?.spec.request !== undefined,
          ...mediaOf(id),
          onSelect,
        },
        className: faded(id),
      };
    };
    for (const id of model.cards) {
      const role = state.agents[id]?.role;
      list.push(agentNode(id, role === "orchestrator" ? "orchestrator" : "agent", positions[id] ?? { x: 0, y: 0 }));
    }
    for (const group of model.groups) {
      const members = group.members.map((id) => state.agents[id]).filter((agent) => agent !== undefined);
      const size = groupSize(group);
      const node: GroupFlowNode = {
        id: group.id,
        type: "subagents",
        position: positions[group.id] ?? { x: 0, y: 0 },
        ...size,
        handles: handles(nodeHandles(size, direction, { source: false })),
        data: { groupId: group.id, members, rev: members.reduce((sum, agent) => sum + agent.rev, 0), collapsed: group.collapsed, direction, onToggle: toggleGroup },
        className: `${faded(group.id)} group-wrapper${kindFilter === "managed" ? " is-dimmed" : ""}`,
        selectable: false,
      };
      list.push(node);
      if (group.collapsed) continue;
      group.members.forEach((id, index) => list.push(agentNode(id, "member", memberOffset(index), group.id)));
    }
    if (hasWorkers || merges.length > 0) {
      const size = trunkSize(merges.length, direction);
      const position = lr
        ? { x: bounds.maxX + 110, y: Math.max(bounds.minY, (bounds.minY + bounds.maxY) / 2 - size.height / 2) }
        : { x: Math.max(bounds.minX, (bounds.minX + bounds.maxX) / 2 - size.width / 2), y: bounds.maxY + 90 };
      const trunk: TrunkFlowNode = {
        id: TRUNK_ID,
        type: "trunk",
        position,
        ...size,
        handles: handles(trunkHandles(size, direction, merges.map((record) => record.seq))),
        data: { merges: [...merges], branch: state.integrationBranch, landedOn: state.landed?.branch, direction },
        className: faded(TRUNK_ID),
        selectable: false,
      };
      list.push(trunk);
    }
    const now = performance.now();
    const present = new Set(list.map((node) => node.id));
    for (const id of firstSeen.current.keys()) if (!present.has(id)) firstSeen.current.delete(id);
    for (const node of list) {
      if (!isNew(node.id, now)) continue;
      node.className = `${node.className ?? ""} is-new`;
      entering.current.add(node.id);
    }
    if (showMemory) {
      const anchor = positions[root ?? ""] ?? { x: 0, y: 0 };
      const memory: MemoryFlowNode = {
        id: MEMORY_NODE_ID,
        type: "memory",
        position: memoryPosition({ ...anchor, ...SIZES.orchestrator }, direction),
        initialWidth: SIZES.memory.width,
        initialHeight: SIZES.memory.height,
        handles: handles(nodeHandles(SIZES.memory, direction)),
        data: { entries: state.memory.length, files: new Set(state.memory.map((entry) => entry.file)).size, writers: new Set(state.memory.map((entry) => entry.agentId)).size, direction },
        className: faded(MEMORY_NODE_ID),
        selectable: false,
      };
      list.push(memory);
    }
    // With a size and handles on every node React Flow never waits on the DOM: it resolves a queued
    // fitView only once every node it was given has a measured size, or after it measures one again.
    for (const node of list) node.measured = { width: node.width ?? node.initialWidth, height: node.height ?? node.initialHeight };
    return list;
  }, [version, layout, model, selectedId, toggleGroup, onSelect, showMemory, highlightBackend, kindFilter, withGoal, direction, focus, artifactsSeen]);

  // Edge routes depend only on where nodes are, so they are recomputed when the layout moves, not per event.
  const boxes: NodeBox[] = nodes.map((node) => ({
    id: node.id,
    type: node.type,
    x: node.position.x,
    y: node.position.y,
    width: node.width ?? node.initialWidth ?? 0,
    height: node.height ?? node.initialHeight ?? 0,
    parentId: node.parentId,
  }));
  const boxesKey = boxes.map((box) => `${box.id}:${Math.round(box.x)},${Math.round(box.y)},${box.width},${box.height}`).join("|");
  const geometry = useMemo(() => buildGeometry(boxes, direction), [boxesKey, direction]);

  const specs = useMemo(
    () => buildFlowEdges(state, model.visible, { dependencies: showDependencies, memory: showMemory, goal: withGoal, fold: model.foldInto }),
    [version, model, showDependencies, showMemory, withGoal],
  );
  const previousEdges = useRef(new Map<string, FlowEdgeType>());
  const edgeSet = useMemo((): { list: FlowEdgeType[]; capped?: { shown: number; total: number } } => {
    const recent = (seq: number | undefined): boolean => seq !== undefined && seq > state.lastSeq - RECENT_EVENTS;
    const byId = new Map(specs.map((spec) => [spec.id, spec]));
    const list: FlowEdgeType[] = [];
    const classes = (base: string, source: string, target: string, message = false): string => {
      if (messagesOnly && !message) return `${base} is-faded`;
      const inFocus = focus ? focus.has(source) && focus.has(target) : false;
      return `${base}${focus ? (inFocus ? " in-focus" : " is-faded") : ""}`;
    };
    const tree = (id: string, source: string, target: string, data: GraphEdgeData): void => {
      const status = data.status ? ` edge-${data.status}` : "";
      const color = data.live ? "var(--running)" : data.status === "failed" ? "var(--failed)" : "var(--edge-arrow)";
      list.push({
        id,
        source,
        target,
        sourceHandle: "out",
        targetHandle: "in",
        type: "flow",
        data,
        markerEnd: { type: MarkerType.ArrowClosed, width: 11, height: 11, color },
        className: classes(`flow-${data.kind}${status}${data.live ? " is-live" : ""}`, source, target),
      });
    };

    if (withGoal && root && visibleSet.has(root)) {
      const goal = byId.get(`goal:${root}`);
      if (goal) tree(goal.id, GOAL_ID, root, { ...goal.data, pulseDir: "forward" });
    }
    for (const id of model.cards) {
      const agent = state.agents[id];
      if (!agent?.parentId) continue;
      const source = drawnAs(model, visibleSet, agent.parentId);
      if (!source) continue;
      const spawn = byId.get(`spawn:${id}`);
      const back = byId.get(`return:${id}`);
      const returned = agent.flows.returned;
      const backLatest = returned !== undefined && returned > agent.flows.spawned;
      const info = [spawn?.data.info, back?.data.info].filter(Boolean).join(" \u00b7 ");
      tree(`tree:${id}`, source, id, {
        kind: "spawn",
        info,
        status: agentDisplayStatus(agent.status),
        flowSeq: backLatest ? returned : agent.flows.spawned,
        recent: recent(backLatest ? returned : agent.flows.spawned),
        pulseDir: backLatest ? "back" : "forward",
        live: agent.status === "running",
        points: layout.combs[id],
      });
    }
    for (const group of model.groups) {
      const source = drawnAs(model, visibleSet, group.parentId);
      if (!source) continue;
      let seq = 0;
      let dir: "forward" | "back" = "forward";
      for (const id of group.members) {
        const flows = state.agents[id]?.flows;
        if (!flows) continue;
        if (flows.spawned > seq) [seq, dir] = [flows.spawned, "forward"];
        if (flows.returned !== undefined && flows.returned > seq) [seq, dir] = [flows.returned, "back"];
      }
      const status = groupStatus(state, group.members);
      const running = group.members.filter((id) => state.agents[id]?.status === "running").length;
      tree(`tree:${group.id}`, source, group.id, {
        kind: "spawn",
        info: `Started ${plural(group.members.length, "subagent")}${running > 0 ? `, ${running} running` : ""}`,
        status,
        flowSeq: seq || undefined,
        recent: recent(seq),
        pulseDir: dir,
        live: running > 0,
        points: layout.combs[group.id],
      });
    }
    // Shared memory is one line into the orchestrator; each agent's own memory line appears only while
    // that agent, or the memory node, is in focus.
    const memoryShown = (agentId: string): boolean => focusId === MEMORY_NODE_ID || focusId === agentId || (focusId !== undefined && model.groupOf[agentId] === focusId);
    const pairs = new Map<string, FlowEdgeSpec>();
    for (const spec of specs) if (spec.data.kind === "message") pairs.set(`${spec.source}>${spec.target}`, spec);
    // Past a few hundred conversations the lines are a tangle that is slow to draw: keep the most
    // recent ones, and every conversation of the agent in focus.
    const { keep: recentKeys, total: conversationCount } = recentConversations(specs);
    let conversationsShown = 0;
    const merges = new Map(state.merges.map((record, index) => [String(record.seq), index]));
    for (const spec of specs) {
      const kind = spec.data.kind;
      if (kind === "spawn" || kind === "return" || kind === "goal") continue;
      if (kind === "memory" && !memoryShown(spec.source)) continue;
      const source = spec.source === MEMORY_NODE_ID || spec.source === TRUNK_ID ? spec.source : drawnAs(model, visibleSet, spec.source);
      const target = spec.target === MEMORY_NODE_ID ? spec.target : drawnAs(model, visibleSet, spec.target);
      if (!source || !target || source === target) continue;
      if (kind === "merge") {
        const seq = spec.id.slice("merge:".length);
        const active = spec.data.merge === "merging" || spec.data.merge === "conflict";
        const ghost = active ? "" : " is-ghost";
        list.push({
          ...edgeBase(spec),
          source,
          sourceHandle: "out",
          targetHandle: `m-${seq}`,
          type: "lateral",
          data: { ...spec.data, pulseDir: "forward", live: spec.data.merge === "merging", points: routeToTrunk(geometry, source, TRUNK_ID, merges.get(seq) ?? 0) },
          markerEnd: { type: MarkerType.ArrowClosed, width: 10, height: 10, color: spec.data.merge === "conflict" ? "var(--failed)" : "var(--trunk)" },
          className: classes(`flow-merge merge-${spec.data.merge ?? "merged"}${ghost}`, source, TRUNK_ID),
        });
        continue;
      }
      if (!LATERAL.has(kind)) continue;
      let data: GraphEdgeData = { ...spec.data, pulseDir: "forward" };
      let both = false;
      if (kind === "message" && recentKeys && !recentKeys.has(conversationOf(spec.source, spec.target))) {
        const touchesFocus = (focusId !== undefined && (source === focusId || target === focusId)) || (highlighted?.has(source) && highlighted.has(target));
        if (!touchesFocus) continue;
      }
      if (kind === "message") {
        const reverse = pairs.get(`${spec.target}>${spec.source}`);
        if (reverse) {
          // A conversation is one line with an arrowhead at each end, drawn once.
          if (spec.source > spec.target) continue;
          both = true;
          const back = (reverse.data.flowSeq ?? 0) > (spec.data.flowSeq ?? 0);
          data = { ...data, info: `${spec.data.info} \u00b7 ${reverse.data.info}`, flowSeq: Math.max(spec.data.flowSeq ?? 0, reverse.data.flowSeq ?? 0) || undefined, recent: spec.data.recent || reverse.data.recent, pulseDir: back ? "back" : "forward" };
        }
      }
      if (kind === "memory") {
        data = { ...data, pulseDir: spec.data.wroteLast ? "forward" : "back", label: focusId === MEMORY_NODE_ID ? undefined : memoryLabel(spec.data.writes ?? 0, spec.data.reads ?? 0) };
      }
      if (kind === "message") {
        conversationsShown++;
        const count = (spec.data.count ?? 0) + (both ? (pairs.get(`${spec.target}>${spec.source}`)?.data.count ?? 0) : 0);
        const labelled = messagesOnly || (focus !== undefined && focus.has(source) && focus.has(target));
        data = { ...data, count, label: labelled && count > 0 ? String(count) : undefined };
      }
      const points = kind === "memory-trunk" ? memoryTrunkRoute(geometry, MEMORY_NODE_ID, target) : routeBetween(geometry, source, target);
      const arrow = kind !== "memory" && kind !== "memory-trunk";
      const marker = { type: MarkerType.ArrowClosed, width: 12, height: 12, color: markerColor(kind) };
      list.push({
        ...edgeBase(spec),
        source,
        target,
        sourceHandle: "out",
        targetHandle: "in",
        type: "lateral",
        data: { ...data, points },
        markerEnd: arrow ? marker : undefined,
        markerStart: arrow && both ? marker : undefined,
        className: classes(`flow-${kind}${kind === "message" ? ` fam-${spec.data.family ?? "agents"}` : ""}`, source, target, kind === "message"),
      });
    }
    const capped = recentKeys ? { shown: conversationsShown, total: conversationCount } : undefined;
    const final = quiet ? list.map((edge) => ({ ...edge, data: edge.data && { ...edge.data, quiet: true } })) : list;
    return { list: reuseUnchanged(final, previousEdges.current), capped };
  }, [specs, version, model, withGoal, focus, focusId, highlighted, geometry, layout, messagesOnly]);
  const { list: edges, capped: conversationCap } = edgeSet;

  // The camera stays where the user left it while agents appear (see cameraMove). It centres on the
  // hub when the run loads, a replay starts or the direction flips, and follows new agents only when
  // asked to: coalesced so a fast replay does not chase every node, and never after the user panned or
  // zoomed until the fit button is pressed.
  const userMoved = useRef(false);
  const cameraFrame = useRef<CameraFrame>(undefined);
  const [cameraPending, setCameraPending] = useState(true);
  const hubId = root !== undefined && model.cards.includes(root) ? root : undefined;
  const cameraKey = state.runId ?? "";
  const [overflow, setOverflow] = useState(false);
  /** After a pan by the user the minimap only appears, so it never vanishes under the pointer. */
  const checkOverflow = (byUser: boolean): void => {
    const rect = container.current?.getBoundingClientRect();
    if (!rect) return;
    const out = !inViewport(getNodesBounds(nodes.map((node) => node.id)), getViewport(), rect);
    if (out || !byUser) setOverflow(out);
  };
  // React Flow takes in new nodes after this render's effects, so their bounds are read a little later.
  const overflowTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const scheduleOverflow = (byUser: boolean): void => {
    clearTimeout(overflowTimer.current);
    overflowTimer.current = setTimeout(() => checkOverflowRef.current(byUser), FIT_DEBOUNCE_MS);
  };
  const checkOverflowRef = useRef(checkOverflow);
  checkOverflowRef.current = checkOverflow;
  useEffect(() => () => clearTimeout(overflowTimer.current), []);
  // One pending fit at a time, read against the latest render when it fires. Effects schedule it
  // but do not cancel it on re-run: `fitView` changes identity between renders.
  const fitTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const latest = useRef({ nodes, state, model, selectedId, withGoal, direction, layout });
  latest.current = { nodes, state, model, selectedId, withGoal, direction, layout };
  const scheduleFit = (run: () => void, ms: number): void => {
    clearTimeout(fitTimer.current);
    fitTimer.current = setTimeout(run, ms);
  };
  useEffect(() => () => clearTimeout(fitTimer.current), []);

  /** Zoom at which `ids` fill the graph frame. */
  const zoomToFit = (ids: string[]): number => {
    const rect = container.current?.getBoundingClientRect();
    if (!rect || ids.length === 0) return 1;
    const bounds = getNodesBounds(ids);
    return Math.min(rect.width / Math.max(1, bounds.width), rect.height / Math.max(1, bounds.height)) / (1 + 2 * FIT_PADDING);
  };

  /**
   * What an automatic fit frames: the whole graph while it stays readable; otherwise the running
   * (or selected) agents with the orchestrator and their neighbours in the same rank, so the work
   * is seen in context; otherwise just that work and its neighbours. The minimap shows the rest.
   */
  const fitTarget = (): { ids: string[]; maxZoom: number } => {
    const { nodes, state, model, selectedId, direction, layout } = latest.current;
    const all = nodes.map((node) => node.id);
    if (nodes.length <= FOCUS_THRESHOLD || zoomToFit(all) >= OVERVIEW_ZOOM) return { ids: all, maxZoom: 1.1 };
    const present = new Set(all);
    const keep = (ids: string[]): string[] => ids.filter((id) => present.has(id));
    const { withRoot, work } = cameraFocus(state, model, selectedId, { positions: layout.positions, direction });
    const context = keep(withRoot);
    if (context.length > 0 && zoomToFit(context) >= FOCUS_ZOOM) return { ids: context, maxZoom: FOCUS_MAX_ZOOM };
    const near = keep(work);
    if (near.length > 0) return { ids: near, maxZoom: FOCUS_MAX_ZOOM };
    return { ids: all, maxZoom: 1.1 };
  };

  const fitAuto = (duration: number): void => {
    const { ids, maxZoom } = fitTarget();
    // Never zoom the camera below what the overview would use, nor so far in that one card fills it.
    void fitView({ duration, padding: FIT_PADDING, maxZoom, minZoom: Math.min(maxZoom, Math.max(OVERVIEW_ZOOM, Math.min(zoomToFit(ids), FOCUS_ZOOM))), nodes: ids.map((id) => ({ id })) });
  };

  const fitGrowth = (): void => {
    const rect = container.current?.getBoundingClientRect();
    const { ids } = fitTarget();
    if (rect && (cameraFrame.current?.nodes ?? 0) > 1 && inViewport(getNodesBounds(ids), getViewport(), rect)) return checkOverflowRef.current(false);
    fitAuto(450);
  };

  /** The opening view: the hub centred with the goal and its first ring, at a readable zoom. */
  const hubView = (): Viewport | undefined => {
    const { nodes, state, model, layout, withGoal, direction } = latest.current;
    const hub = state.agentOrder[0];
    const rect = container.current?.getBoundingClientRect();
    if (!hub || !rect) return undefined;
    const byId = new Map(nodes.map((node) => [node.id, node]));
    const boxOf = (id: string): Box | undefined => {
      const node = byId.get(id);
      const at = layout.positions[id];
      if (!node || node.parentId || !at) return undefined;
      return { ...at, width: node.width ?? node.initialWidth ?? 0, height: node.height ?? node.initialHeight ?? 0 };
    };
    const hubBox = boxOf(hub);
    if (!hubBox) return undefined;
    const ring = hubRing(state, model, hub)
      .map(boxOf)
      .filter((box) => box !== undefined);
    return hubViewport({ hub: hubBox, goal: withGoal ? boxOf(GOAL_ID) : undefined, ring }, direction, rect);
  };

  /** Moves the camera at once (without a duration) rather than on React Flow's next frame. */
  const placeCamera = (viewport: Viewport, duration?: number): void => {
    void flowStore.getState().panZoom?.setViewport(viewport, duration ? { duration } : undefined);
  };

  const updateCamera = (): void => {
    const before = cameraFrame.current;
    const now: CameraFrame = { runId: state.runId, hub: hubId, direction, nodes: nodes.length, loading };
    const move = cameraMove(before, now, { follow, userMoved: userMoved.current });
    if (move === "hub") {
      if (!flowStore.getState().panZoom) return;
      const saved = !before || before.runId !== now.runId ? cameras.get(cameraKey) : undefined;
      const restore = saved?.direction === direction ? saved : undefined;
      const viewport = restore?.viewport ?? hubView();
      if (viewport) placeCamera(viewport);
      userMoved.current = restore?.moved ?? false;
    } else if (move === "follow") {
      scheduleFit(fitGrowth, FIT_DEBOUNCE_MS);
    }
    if (before?.nodes !== now.nodes || move) scheduleOverflow(move === undefined);
    cameraFrame.current = now;
    setCameraPending(false);
  };
  // Before paint, so a replay starting or a direction flip never shows a frame at the old camera.
  useLayoutEffect(updateCamera, [state.runId, hubId, direction, nodes.length, loading]);
  // On mount React Flow's pane is ready only after the layout effects; the frame stays hidden until then.
  useEffect(() => {
    if (cameraPending) updateCamera();
  });

  const firstFollow = useRef(true);
  useEffect(() => {
    if (firstFollow.current) {
      firstFollow.current = false;
      return;
    }
    if (!follow) return;
    userMoved.current = false;
    scheduleFit(() => fitAuto(450), 80);
  }, [follow]);

  const finished = state.status !== "running";
  const wasFinished = useRef(finished);
  useEffect(() => {
    const ended = finished && !wasFinished.current;
    wasFinished.current = finished;
    if (!ended || !follow || userMoved.current) return;
    scheduleFit(() => fitAuto(600), FIT_DEBOUNCE_MS);
  }, [finished]);

  // Selecting an agent elsewhere (the side panel, a list) brings it into view if it is off screen,
  // at the current zoom. A click on the graph selects what is already in view, so nothing moves.
  useEffect(() => {
    if (cameraPending || !selectedId) return undefined;
    const timer = setTimeout(() => {
      const { nodes, model } = latest.current;
      const id = selectedId === GOAL_ID ? GOAL_ID : drawnAs(model, new Set(model.visible), selectedId);
      const rect = container.current?.getBoundingClientRect();
      if (!id || !rect || !nodes.some((node) => node.id === id)) return;
      const box = getNodesBounds([id]);
      const viewport = getViewport();
      if (intersectsViewport(box, viewport, rect)) return;
      userMoved.current = true;
      void setCenter(box.x + box.width / 2, box.y + box.height / 2, { zoom: viewport.zoom, duration: 400 });
    }, 60);
    return () => clearTimeout(timer);
  }, [selectedId, cameraPending]);

  useEffect(() => {
    if (entering.current.size === 0) return;
    clearTimeout(enterTimer.current);
    enterTimer.current = setTimeout(() => {
      const ids = [...entering.current];
      entering.current.clear();
      updateNodeInternals(ids);
    }, ENTER_MS);
  }, [nodes]);
  useEffect(() => () => clearTimeout(enterTimer.current), []);

  useEffect(() => {
    updateNodeInternals(nodes.map((node) => node.id));
  }, [direction]);

  const pointer = (event: ReactMouseEvent): { x: number; y: number } => {
    const rect = container.current?.getBoundingClientRect();
    return { x: event.clientX - (rect?.left ?? 0), y: event.clientY - (rect?.top ?? 0) };
  };
  const hoverEdge = (event: ReactMouseEvent, edge: FlowEdgeType): void => {
    if (edge.data?.kind === "message" && feed) {
      const items = messagesBetween(state, feed, edge.source, edge.target);
      if (items.length > 0) {
        const both = items.some((item) => item.from === edge.target);
        const latest = items.slice(-HOVER_MESSAGES).reverse();
        setHover({
          kind: "messages",
          title: `${participantName(state, edge.source)} ${both ? "\u2194" : "\u2192"} ${participantName(state, edge.target)}`,
          count: plural(items.length, "message"),
          lines: latest.map((item) => ({
            id: item.id,
            time: timeOfDay(item.ts),
            family: item.family,
            kind: KINDS[item.kind].label,
            text: `${both ? `${participantName(state, item.from)}: ` : ""}${item.subject ?? previewOf(item.body, 90)}`,
            status: item.status.text,
            state: item.status.state,
          })),
          more: items.length - latest.length,
          ...pointer(event),
        });
        return;
      }
    }
    if (edge.data?.info) setHover({ kind: "edge", text: edge.data.info, ...pointer(event) });
  };
  const hoverNode = (event: ReactMouseEvent, node: Node): void => {
    clearTimeout(clearFocusTimer.current);
    if (hoverFocus !== node.id) setHoverFocus(node.id);
    const trunkInfo = node.id === MEMORY_NODE_ID ? edges.find((edge) => edge.data?.kind === "memory-trunk")?.data?.info : undefined;
    if (state.agents[node.id]) setHover({ kind: "agent", agentId: node.id, ...pointer(event) });
    else if (trunkInfo) setHover({ kind: "edge", text: trunkInfo, ...pointer(event) });
    else setHover(undefined);
  };
  const leaveNode = (): void => {
    setHover(undefined);
    clearTimeout(clearFocusTimer.current);
    clearFocusTimer.current = setTimeout(() => setHoverFocus(undefined), 90);
  };
  useEffect(() => () => clearTimeout(clearFocusTimer.current), []);
  const compact = useStore((store) => store.transform[2] < COMPACT_ZOOM);

  // Bring highlighted agents into view when they change.
  useEffect(() => {
    if (!highlighted) return;
    userMoved.current = true;
    const ids = [...highlighted];
    const timer = setTimeout(() => void fitView({ duration: 450, padding: 0.35, maxZoom: 1, nodes: ids.map((id) => ({ id })) }), 60);
    return () => clearTimeout(timer);
  }, [highlighted]);

  const frameClass = ["graph-frame", `is-${direction.toLowerCase()}`, compact ? "is-compact" : "", focus ? "has-focus" : "", messagesOnly ? "messages-only" : "", motion ? "" : "motion-off", cameraPending ? "camera-pending" : ""].filter(Boolean).join(" ");
  return (
    <NowContext.Provider value={nowMs}>
      <div className={frameClass} ref={container}>
        <ReactFlow
          nodes={nodes}
          edges={edges}
          nodeTypes={NODE_TYPES}
          edgeTypes={EDGE_TYPES}
          onNodeClick={(_, node) => {
            if (node.id === GOAL_ID || state.agents[node.id]) onSelect(node.id);
          }}
          onPaneClick={() => onSelect(undefined)}
          onEdgeClick={(_, edge) => {
            const kind = edge.data?.kind;
            if (kind === "message" && onOpenMessages && state.agents[edge.source] && state.agents[edge.target]) {
              onOpenMessages(edge.source, edge.target);
              return;
            }
            const agentId = edge.source === GOAL_ID ? GOAL_ID : kind === "memory" || kind === "merge" ? edge.source : edge.target;
            if (agentId === GOAL_ID || state.agents[agentId]) onSelect(agentId);
            else if (isGroupId(agentId)) toggleGroup(agentId);
          }}
          onNodeMouseEnter={hoverNode}
          onNodeMouseMove={hoverNode}
          onNodeMouseLeave={leaveNode}
          onEdgeMouseEnter={hoverEdge}
          onEdgeMouseMove={hoverEdge}
          onEdgeMouseLeave={() => setHover(undefined)}
          nodesDraggable={false}
          nodesConnectable={false}
          elementsSelectable={false}
          minZoom={0.12}
          maxZoom={1.6}
          onlyRenderVisibleElements={nodes.length > CULL_THRESHOLD}
          proOptions={{ hideAttribution: true }}
          onMoveStart={(event) => {
            if (event) userMoved.current = true;
          }}
          onMoveEnd={(event, viewport) => {
            if (!cameraPending) cameras.set(cameraKey, { direction, viewport, moved: userMoved.current });
            checkOverflow(event !== null);
          }}
        >
          <Background variant={BackgroundVariant.Dots} gap={22} size={1} />
          <Controls showInteractive={false} fitViewOptions={{ padding: 0.12, maxZoom: 1.1, duration: 400 }} onFitView={() => (userMoved.current = false)}>
            <ControlButton
              title="Centre on the orchestrator"
              aria-label="Centre on the orchestrator"
              disabled={!hubId}
              onClick={() => {
                const viewport = hubView();
                if (!viewport) return;
                userMoved.current = true;
                placeCamera(viewport, 400);
              }}
            >
              <svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                <circle cx="8" cy="8" r="4.5" />
                <circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none" />
                <path d="M8 1v2.5M8 12.5V15M1 8h2.5M12.5 8H15" />
              </svg>
            </ControlButton>
          </Controls>
          {nodes.length > MINIMAP_THRESHOLD && overflow && (
            <MiniMap pannable zoomable ariaLabel="Minimap" nodeBorderRadius={6} nodeColor={minimapFill} nodeStrokeColor={minimapStroke} nodeStrokeWidth={3} maskStrokeWidth={1} />
          )}
        </ReactFlow>
        {conversationCap && (
          <p className="graph-note">
            {`Latest ${conversationCap.shown.toLocaleString()} of ${conversationCap.total.toLocaleString()} conversations`}
          </p>
        )}
        {hover && <HoverCard hover={hover} agent={hover.kind === "agent" ? state.agents[hover.agentId] : undefined} nowMs={nowMs} />}
      </div>
    </NowContext.Provider>
  );
}

/** Above this many nodes, nodes and edges outside the viewport are not rendered. */
const CULL_THRESHOLD = 200;

/**
 * Keeps last render's edge objects (or their data) where nothing changed, so a hover that only
 * fades edges does not re-render every edge.
 */
function reuseUnchanged(list: FlowEdgeType[], previous: Map<string, FlowEdgeType>): FlowEdgeType[] {
  const out = list.map((edge) => {
    const before = previous.get(edge.id);
    if (!before) return edge;
    const data = before.data && edge.data && shallowEqual(before.data, edge.data) ? before.data : edge.data;
    const markerEnd = shallowEqual(before.markerEnd, edge.markerEnd) ? before.markerEnd : edge.markerEnd;
    const markerStart = shallowEqual(before.markerStart, edge.markerStart) ? before.markerStart : edge.markerStart;
    const next = { ...edge, data, markerEnd, markerStart };
    return shallowEqual(before, next) ? before : next;
  });
  previous.clear();
  for (const edge of out) previous.set(edge.id, edge);
  return out;
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => left[key] === right[key]);
}

function edgeBase(spec: FlowEdgeSpec): Pick<FlowEdgeType, "id" | "source" | "target"> {
  return { id: spec.id, source: spec.source, target: spec.target };
}

function memoryLabel(writes: number, reads: number): string {
  return [writes > 0 ? `${writes.toLocaleString()} written` : "", reads > 0 ? `${reads} read` : ""].filter(Boolean).join(" \u00b7 ");
}

function markerColor(kind: string | undefined): string {
  if (kind === "message") return "var(--packet-message)";
  if (kind === "conflict") return "var(--failed)";
  return "var(--text-3)";
}

const MINIMAP_FILL: Record<string, string> = {
  running: "var(--running)",
  blocked: "var(--blocked)",
  done: "color-mix(in srgb, var(--done) 60%, var(--surface-3))",
  failed: "var(--failed)",
  interrupted: "var(--failed)",
  cut_off: "var(--cut-off)",
};

function minimapFill(node: Node): string {
  if (node.type === "subagents") return "transparent";
  if (node.type === "trunk") return "color-mix(in srgb, var(--trunk) 45%, transparent)";
  if (node.type === "goal") return "var(--accent-soft)";
  const agent = (node.data as { agent?: { status: string } }).agent;
  return (agent && MINIMAP_FILL[agent.status]) ?? "var(--text-3)";
}

function minimapStroke(node: Node): string {
  return node.type === "subagents" ? "var(--border-strong)" : "transparent";
}
