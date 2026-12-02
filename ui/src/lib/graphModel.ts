import type { RunState } from "../../../src/state/run-state.js";
import type { GraphDirection } from "./graphPrefs.js";
import { layeredLayout, type LayoutEdge, type LayoutInput, type Positions } from "./layout.js";

export const GOAL_ID = "__goal";
export const TRUNK_ID = "__integration";

/** Node sizes shared by the layout and the node components. */
export const SIZES = {
  card: { width: 288, height: 52 },
  orchestrator: { width: 56, height: 56 },
  /** The orchestrator's label, drawn outside its hub: above it left to right, beside it top down. */
  orchestratorLabel: { width: 140, height: 34, wideWidth: 220, gap: 8 },
  memory: { width: 176, height: 34 },
  goal: { width: 288, height: 44 },
  group: { width: 284, header: 30, row: 40, gap: 4, pad: 6, collapsedHeight: 44 },
  trunk: { header: 34, step: 30, width: 196 },
} as const;

export type HandleSide = "left" | "right" | "top" | "bottom";

export interface HandleSpec {
  id: string;
  type: "source" | "target";
  position: HandleSide;
  /** Top-left of the handle, relative to its node. */
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Handles are 2px squares flush on the node's border (see styles.css). */
const HANDLE = 2;

function handleOn(id: string, type: HandleSpec["type"], side: HandleSide, size: { width: number; height: number }): HandleSpec {
  const x = side === "left" ? 0 : side === "right" ? size.width - HANDLE : size.width / 2 - HANDLE / 2;
  const y = side === "top" ? 0 : side === "bottom" ? size.height - HANDLE : size.height / 2 - HANDLE / 2;
  return { id, type, position: side, x, y, width: HANDLE, height: HANDLE };
}

/**
 * The "in" and "out" handles a node draws (FlowHandles in AgentNode.tsx), declared on the node so React
 * Flow places edges without measuring the DOM. Unless a node carries its handles and measured size, it
 * drops its measured handles whenever the node object is replaced, which the graph does on every
 * update, and draws no edge into it until it has measured the DOM again.
 */
export function nodeHandles(size: { width: number; height: number }, direction: GraphDirection, options: { source?: boolean; target?: boolean; fromSide?: boolean } = {}): HandleSpec[] {
  const { source = true, target = true, fromSide = false } = options;
  const lr = direction === "LR";
  const handles: HandleSpec[] = [];
  if (target) handles.push(handleOn("in", "target", lr || fromSide ? "left" : "top", size));
  if (source) handles.push(handleOn("out", "source", lr ? "right" : "bottom", size));
  return handles;
}

/** The trunk's handles: one per merge dot, where `trunkPort` in edgeRoutes.ts ends merge routes. */
export function trunkHandles(size: { width: number; height: number }, direction: GraphDirection, mergeSeqs: readonly number[]): HandleSpec[] {
  const { header, step } = SIZES.trunk;
  const dot = 6;
  const lr = direction === "LR";
  const handles = [handleOn("out", "source", lr ? "bottom" : "right", size)];
  mergeSeqs.forEach((seq, index) => {
    const along = (lr ? header : 168) + index * step + step / 2;
    handles.push(lr ? { id: `m-${seq}`, type: "target", position: "left", x: 13, y: along - dot / 2, width: dot, height: dot } : { id: `m-${seq}`, type: "target", position: "top", x: along - dot / 2, y: 15, width: dot, height: dot });
  });
  return handles;
}

/** A worker's (or subagent's) subagents, drawn together in one soft container. */
export interface SubagentGroup {
  id: string;
  parentId: string;
  members: string[];
  collapsed: boolean;
}

export interface GraphModel {
  /** Agents drawn as their own card, in spawn order. */
  cards: string[];
  groups: SubagentGroup[];
  /** Agent id -> the group it belongs to (collapsed or not). */
  groupOf: Record<string, string>;
  /** Every agent drawn: cards and members of expanded groups. */
  visible: string[];
  /** Earlier attempts folded into the attempt that continued them, which is drawn in their place. */
  foldInto: ReadonlyMap<string, string>;
  /** The reverse: a drawn attempt's folded earlier attempts, oldest first. */
  foldedOf: ReadonlyMap<string, string[]>;
}

const NO_FOLD: ReadonlyMap<string, string> = new Map();

/** The agent drawn for `id`: the attempt it folded into, or itself. */
export function foldedTo(model: Pick<GraphModel, "foldInto">, id: string): string {
  return model.foldInto.get(id) ?? id;
}

export function groupIdFor(parentId: string): string {
  return `group:${parentId}`;
}

export function isGroupId(id: string): boolean {
  return id.startsWith("group:");
}

/**
 * Splits the run's agents into cards and subagent groups. Subagents always live in their
 * parent's group; a collapsed group hides its members and everything they started.
 */
/**
 * `omit`: agents left off the graph (abandoned attempts), with everything they spawned. `fold`: earlier
 * attempts drawn as the attempt that continued them; what they spawned hangs off that attempt.
 */
export function buildGraphModel(state: RunState, collapsed: ReadonlySet<string>, omit: ReadonlySet<string> = new Set(), fold: ReadonlyMap<string, string> = NO_FOLD): GraphModel {
  const cards: string[] = [];
  const groups = new Map<string, SubagentGroup>();
  const groupOf: Record<string, string> = {};
  const visible: string[] = [];
  const hidden = new Set<string>();
  const foldInto = new Map<string, string>();
  const foldedOf = new Map<string, string[]>();
  for (const [id, into] of fold) {
    if (omit.has(into) || !state.agents[id] || !state.agents[into]) continue;
    foldInto.set(id, into);
  }
  for (const id of state.agentOrder) {
    const into = foldInto.get(id);
    if (!into) continue;
    const list = foldedOf.get(into);
    if (list) list.push(id);
    else foldedOf.set(into, [id]);
  }
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || foldInto.has(id)) continue;
    const parentId = agent.parentId === undefined ? undefined : (foldInto.get(agent.parentId) ?? agent.parentId);
    if (omit.has(id) || (parentId && hidden.has(parentId))) {
      hidden.add(id);
      continue;
    }
    if (agent.role === "subagent" && parentId && state.agents[parentId]) {
      const groupId = groupIdFor(parentId);
      let group = groups.get(groupId);
      if (!group) {
        group = { id: groupId, parentId, members: [], collapsed: collapsed.has(groupId) };
        groups.set(groupId, group);
      }
      group.members.push(id);
      groupOf[id] = groupId;
      if (group.collapsed) {
        hidden.add(id);
        continue;
      }
      visible.push(id);
      continue;
    }
    cards.push(id);
    visible.push(id);
  }
  return { cards, groups: [...groups.values()], groupOf, visible, foldInto, foldedOf };
}

/** An agent's parent as drawn: folded parents resolve to the attempt that continued them. */
export function drawnParentOf(state: RunState, model: Pick<GraphModel, "foldInto">, id: string): string | undefined {
  const parentId = state.agents[id]?.parentId;
  return parentId === undefined ? undefined : foldedTo(model, parentId);
}

export function groupSize(group: Pick<SubagentGroup, "members" | "collapsed">): { width: number; height: number } {
  const { width, header, row, gap, pad, collapsedHeight } = SIZES.group;
  if (group.collapsed) return { width, height: collapsedHeight };
  const count = group.members.length;
  return { width, height: header + count * row + Math.max(0, count - 1) * gap + pad };
}

/** Top-left of a member row inside its group, relative to the group. */
export function memberOffset(index: number): { x: number; y: number } {
  const { header, row, gap, pad } = SIZES.group;
  return { x: pad, y: header + index * (row + gap) };
}

/** The node an agent is drawn in: its own card, or its group when collapsed into one. */
function layoutNodeOf(model: GraphModel, id: string): string {
  const drawn = foldedTo(model, id);
  return model.groupOf[drawn] ?? drawn;
}

export interface GraphLayout {
  positions: Positions;
  /** Bounding box of the laid out nodes, for placing the trunk and memory node. */
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  /**
   * Top down, a wide fan-out under the orchestrator is wrapped into columns. Each wrapped child is
   * entered from its left side, and its tree edge follows this route: down from the hub to a bus, along
   * it to the column's spine, down the spine and into the card.
   */
  combs: Record<string, { x: number; y: number }[]>;
}

/** Top down, the orchestrator's children wrap into columns once there are more than this many. */
export const WRAP_CHILDREN = 6;
const COMB = { gap: 18, columnGap: 48, spine: 18, bus: 34 };

/**
 * Rearranges the orchestrator's children (and everything under each of them, stacked below it) into
 * columns centred under the hub, so a wide plan reads as a compact block instead of a long strip.
 */
function wrapFanOut(rootId: string, nodes: readonly LayoutInput[], edges: readonly LayoutEdge[], positions: Positions): GraphLayout["combs"] {
  const size = new Map(nodes.map((node) => [node.id, node]));
  const children = new Map<string, string[]>();
  for (const edge of edges) children.set(edge.source, [...(children.get(edge.source) ?? []), edge.target]);
  const rootAt = positions[rootId];
  const rootSize = size.get(rootId);
  const direct = (children.get(rootId) ?? []).filter((id) => positions[id]).sort((a, b) => positions[a]!.x - positions[b]!.x);
  if (!rootAt || !rootSize || direct.length <= WRAP_CHILDREN) return {};
  const blocks = direct.map((id) => {
    const members: { id: string; dx: number; dy: number }[] = [{ id, dx: 0, dy: 0 }];
    const head = size.get(id)!;
    let height = head.height;
    let width = head.width;
    const queue = [...(children.get(id) ?? [])];
    while (queue.length > 0) {
      const next = queue.shift()!;
      const box = size.get(next);
      if (!box) continue;
      // Centred under the card, so the edge into it drops straight down.
      const dx = (head.width - box.width) / 2;
      members.push({ id: next, dx, dy: height + COMB.gap });
      height += COMB.gap + box.height;
      width = Math.max(width, dx + box.width);
      queue.push(...(children.get(next) ?? []));
    }
    return { id, members, width, height };
  });
  const columns = Math.min(blocks.length, Math.ceil(Math.sqrt(blocks.length * 1.5)));
  // Fill columns in order, moving on once a column holds its share of the total height.
  const share = blocks.reduce((sum, block) => sum + block.height + COMB.gap, 0) / columns;
  const columnOf: number[] = [];
  let column = 0;
  let filled = 0;
  blocks.forEach((block, index) => {
    const left = blocks.length - index;
    if (filled > 0 && column < columns - 1 && (filled + (block.height + COMB.gap) / 2 > share || left <= columns - 1 - column)) {
      column++;
      filled = 0;
    }
    columnOf.push(column);
    filled += block.height + COMB.gap;
  });
  const used = column + 1;
  const columnWidth = Math.max(...blocks.map((block) => block.width));
  const total = used * columnWidth + (used - 1) * COMB.columnGap;
  const hubX = rootAt.x + rootSize.width / 2;
  const left = hubX - total / 2;
  const top = rootAt.y + rootSize.height + COMB.bus + COMB.gap + 8;
  const busY = rootAt.y + rootSize.height + COMB.bus;
  const combs: GraphLayout["combs"] = {};
  const tops = new Array<number>(used).fill(top);
  blocks.forEach((block, index) => {
    const column = columnOf[index]!;
    const x = left + column * (columnWidth + COMB.columnGap);
    const y = tops[column]!;
    tops[column] = y + block.height + COMB.gap;
    for (const member of block.members) positions[member.id] = { x: x + member.dx, y: y + member.dy };
    const spineX = x - COMB.spine;
    const cy = y + size.get(block.id)!.height / 2;
    combs[block.id] = [
      { x: hubX, y: rootAt.y + rootSize.height },
      { x: hubX, y: busY },
      { x: spineX, y: busY },
      { x: spineX, y: cy },
      { x, y: cy },
    ];
  });
  return combs;
}

/** Layered layout of cards and groups, flowing in `direction`. Group members are placed by `memberOffset`. */
export function layoutGraph(state: RunState, model: GraphModel, options: { direction: GraphDirection; goal: boolean }): GraphLayout {
  const nodes: LayoutInput[] = [];
  const edges: LayoutEdge[] = [];
  const root = state.agentOrder[0];
  if (options.goal && root) {
    nodes.push({ id: GOAL_ID, ...SIZES.goal });
    edges.push({ source: GOAL_ID, target: root });
  }
  for (const id of model.cards) {
    const agent = state.agents[id];
    nodes.push({ id, ...(agent?.role === "orchestrator" ? SIZES.orchestrator : SIZES.card) });
    if (agent?.parentId) edges.push({ source: layoutNodeOf(model, agent.parentId), target: id });
  }
  for (const group of model.groups) {
    nodes.push({ id: group.id, ...groupSize(group) });
    edges.push({ source: layoutNodeOf(model, group.parentId), target: group.id });
  }
  const positions = layeredLayout(nodes, edges, { direction: options.direction, nodesep: options.direction === "LR" ? 18 : 28, ranksep: options.direction === "LR" ? 96 : 72 });
  alignRanks(nodes, positions, options.direction);
  const combs = options.direction === "TB" && root && model.cards.includes(root) ? wrapFanOut(root, nodes, edges, positions) : {};
  anchorOn(root, nodes, positions, combs);
  const bounds = { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity };
  for (const node of nodes) {
    const at = positions[node.id];
    if (!at) continue;
    bounds.minX = Math.min(bounds.minX, at.x);
    bounds.minY = Math.min(bounds.minY, at.y);
    bounds.maxX = Math.max(bounds.maxX, at.x + node.width);
    bounds.maxY = Math.max(bounds.maxY, at.y + node.height);
  }
  if (!Number.isFinite(bounds.minX)) Object.assign(bounds, { minX: 0, minY: 0, maxX: 0, maxY: 0 });
  return { positions, bounds, combs };
}

/**
 * The layout re-centres the root over its children whenever one is added. Shift everything so the
 * root's centre stays at the origin: a camera that does not move then keeps the hub where it was.
 */
function anchorOn(rootId: string | undefined, nodes: readonly LayoutInput[], positions: Positions, combs: GraphLayout["combs"]): void {
  const at = rootId ? positions[rootId] : undefined;
  const size = nodes.find((node) => node.id === rootId);
  if (!at || !size) return;
  const dx = -(at.x + size.width / 2);
  const dy = -(at.y + size.height / 2);
  if (dx === 0 && dy === 0) return;
  for (const point of Object.values(positions)) {
    point.x += dx;
    point.y += dy;
  }
  for (const route of Object.values(combs)) {
    for (const point of route) {
      point.x += dx;
      point.y += dy;
    }
  }
}

/**
 * The layout centres every node of a rank on one line, so a short group floats halfway along a
 * tall one. Align each rank to its leading edge instead: tops in a top-down layout, left edges
 * left to right.
 */
function alignRanks(nodes: readonly LayoutInput[], positions: Positions, direction: GraphDirection): void {
  const ranks = new Map<number, LayoutInput[]>();
  for (const node of nodes) {
    const at = positions[node.id];
    if (!at) continue;
    const center = Math.round(direction === "TB" ? at.y + node.height / 2 : at.x + node.width / 2);
    ranks.set(center, [...(ranks.get(center) ?? []), node]);
  }
  for (const members of ranks.values()) {
    const lead = Math.min(...members.map((node) => (direction === "TB" ? positions[node.id]?.y : positions[node.id]?.x) ?? 0));
    for (const node of members) {
      const at = positions[node.id];
      if (!at) continue;
      if (direction === "TB") at.y = lead;
      else at.x = lead;
    }
  }
}

/** Node ids the memory focus keeps lit: the memory node, the orchestrator and every agent that read or wrote memory. */
export function memoryFocus(state: RunState, model: GraphModel): Set<string> {
  const result = new Set<string>(["__memory"]);
  const root = state.agentOrder[0];
  if (root) result.add(root);
  for (const id of model.visible) {
    const agent = state.agents[id];
    if (!agent || (agent.memoryAdded.length === 0 && agent.memoryGiven.length === 0)) continue;
    result.add(id);
    const group = model.groupOf[id];
    if (group) result.add(group);
  }
  return result;
}

/** How many cards on each side of active work, in its rank, the camera keeps in view. */
const NEIGHBOURS = 2;

/**
 * What the camera frames when the whole graph is too large to read: `work` is the running (or
 * selected) agents, each with its parent and up to NEIGHBOURS siblings on either side, as drawn
 * (a member is drawn as its group); `withRoot` adds the orchestrator.
 */
export function cameraFocus(state: RunState, model: GraphModel, selectedId: string | undefined, layout?: { positions: Positions; direction: GraphDirection }): { work: string[]; withRoot: string[] } {
  const work = new Set<string>();
  const root = state.agentOrder.find((id) => !state.agents[id]?.parentId);
  const childrenOf = new Map<string, string[]>();
  const drawn = (id: string): string => {
    const agentId = foldedTo(model, id);
    return model.groupOf[agentId] ?? agentId;
  };
  for (const id of [...model.cards, ...model.groups.map((group) => group.id)]) {
    const parent = isGroupId(id) ? model.groups.find((group) => group.id === id)?.parentId : state.agents[id]?.parentId;
    if (!parent) continue;
    const key = drawn(parent);
    childrenOf.set(key, [...(childrenOf.get(key) ?? []), id]);
  }
  if (layout) {
    const across = (id: string): number => (layout.direction === "LR" ? layout.positions[id]?.y : layout.positions[id]?.x) ?? 0;
    for (const siblings of childrenOf.values()) siblings.sort((a, b) => across(a) - across(b));
  }
  const add = (id: string): void => {
    const node = drawn(id);
    work.add(node);
    const parent = isGroupId(node) ? model.groups.find((group) => group.id === node)?.parentId : state.agents[node]?.parentId;
    if (!parent) return;
    const parentNode = drawn(parent);
    if (parentNode !== root) work.add(parentNode);
    const siblings = childrenOf.get(parentNode) ?? [];
    const index = siblings.indexOf(node);
    for (let offset = -NEIGHBOURS; offset <= NEIGHBOURS; offset++) {
      const sibling = siblings[index + offset];
      if (index >= 0 && sibling) work.add(sibling);
    }
  };
  for (const id of model.visible) {
    const agent = state.agents[id];
    if (agent?.status === "running" && agent.role !== "orchestrator") add(id);
  }
  if (selectedId && state.agents[selectedId] && selectedId !== root) add(selectedId);
  const list = [...work];
  return { work: list, withRoot: root ? [root, ...list.filter((id) => id !== root)] : list };
}

/**
 * Node ids that share a lineage with `id`: itself, its ancestors, its descendants, the groups
 * they sit in, the goal above the root and the integration trunk when any of them merged.
 */
export function lineageOf(state: RunState, model: GraphModel, id: string): Set<string> {
  const result = new Set<string>([id]);
  const agentIds: string[] = [];
  if (id === GOAL_ID) {
    for (const node of [...state.agentOrder, ...model.groups.map((group) => group.id), TRUNK_ID]) result.add(node);
    return result;
  }
  if (id === TRUNK_ID) {
    for (const record of state.merges) if (record.agentId && !record.into) agentIds.push(record.agentId);
  } else if (isGroupId(id)) {
    const group = model.groups.find((item) => item.id === id);
    if (group) agentIds.push(group.parentId, ...group.members);
  } else {
    agentIds.push(id);
  }
  // A drawn attempt stands for its folded earlier attempts too: their parents and children are its own.
  for (const agentId of [...agentIds]) agentIds.push(...(model.foldedOf.get(agentId) ?? []));
  const addAncestors = (start: string): void => {
    for (let current = state.agents[start]?.parentId; current; current = state.agents[current]?.parentId) {
      const drawn = foldedTo(model, current);
      result.add(drawn);
      const group = model.groupOf[drawn];
      if (group) result.add(group);
    }
  };
  const addDescendants = (start: string): void => {
    for (const child of state.agents[start]?.children ?? []) {
      result.add(foldedTo(model, child));
      const group = model.groupOf[child];
      if (group) result.add(group);
      addDescendants(child);
      for (const earlier of model.foldedOf.get(child) ?? []) addDescendants(earlier);
    }
  };
  for (const agentId of agentIds) {
    result.add(agentId);
    result.add(foldedTo(model, agentId));
    const group = model.groupOf[agentId];
    if (group && id !== TRUNK_ID) result.add(group);
    addAncestors(agentId);
    addDescendants(agentId);
  }
  if (state.agentOrder[0] && result.has(state.agentOrder[0])) result.add(GOAL_ID);
  const merged = new Set(state.merges.filter((record) => !record.into).map((record) => record.agentId ?? state.tasks[record.taskId]?.agentIds.at(-1)));
  if ([...result].some((node) => merged.has(node))) result.add(TRUNK_ID);
  return result;
}
