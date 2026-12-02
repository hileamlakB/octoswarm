import type { GraphDirection } from "./graphPrefs.js";
import { SIZES } from "./graphModel.js";
import { portOn, routeEdge, type Point, type Port, type Rect, type Shape, type Side } from "./routing.js";

/** A laid out node: top-left in flow space (relative to its parent group when it has one). */
export interface NodeBox {
  id: string;
  type?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  parentId?: string;
}

export interface Geometry {
  direction: GraphDirection;
  /** Absolute shape of every node. */
  shapes: Map<string, Shape & { type?: string; parentId?: string }>;
  /** Extra areas edges must avoid, keyed by the node they belong to (the orchestrator's label). */
  extras: Map<string, Rect>;
  cache: Map<string, Point[]>;
}

/** Where the orchestrator's label sits relative to its hub: above it left to right, to its right top down. */
export function orchestratorLabelRect(hub: Rect, direction: GraphDirection): Rect {
  const { width, height, wideWidth, gap } = SIZES.orchestratorLabel;
  if (direction === "LR") return { x: hub.x + hub.width / 2 - width / 2, y: hub.y - gap - height, width, height };
  return { x: hub.x + hub.width + gap, y: hub.y + hub.height / 2 - height / 2, width: wideWidth, height };
}

export function buildGeometry(boxes: readonly NodeBox[], direction: GraphDirection): Geometry {
  const byId = new Map(boxes.map((box) => [box.id, box]));
  const shapes: Geometry["shapes"] = new Map();
  const extras = new Map<string, Rect>();
  for (const box of boxes) {
    const parent = box.parentId ? byId.get(box.parentId) : undefined;
    const x = box.x + (parent?.x ?? 0);
    const y = box.y + (parent?.y ?? 0);
    const round = box.type === "orchestrator";
    shapes.set(box.id, { x, y, width: box.width, height: box.height, round, type: box.type, parentId: box.parentId });
    if (round) extras.set(box.id, orchestratorLabelRect({ x, y, width: box.width, height: box.height }, direction));
  }
  return { direction, shapes, extras, cache: new Map() };
}

/** Lateral ports sit off the middle of a side, so their arrowheads never land on a tree edge's. */
function sideOffset(shape: Shape & { type?: string }, direction: GraphDirection): number {
  if (shape.type === "subagents") return direction === "LR" ? -shape.height / 2 + SIZES.group.header / 2 : 0;
  if (shape.type === "memory") return 0;
  if (shape.round) return 12;
  return shape.type === "member" ? 9 : 12;
}

function portsOf(geometry: Geometry, id: string): Port[] {
  const shape = geometry.shapes.get(id);
  if (!shape) return [];
  const lr = geometry.direction === "LR";
  const offset = sideOffset(shape, geometry.direction);
  if (shape.type === "memory") return [portOn(shape, lr ? "right" : "bottom")];
  const sides: Side[] = lr ? ["right", "left"] : ["bottom", "top"];
  return sides.map((side) => portOn(shape, side, offset));
}

/** The port of merge dot `index` on the integration trunk. */
export function trunkPort(trunk: Rect, index: number, direction: GraphDirection): Port {
  const { header, step } = SIZES.trunk;
  if (direction === "LR") return { x: trunk.x + 13, y: trunk.y + header + index * step + step / 2, side: "left" };
  return { x: trunk.x + 168 + index * step + step / 2, y: trunk.y + 15, side: "top" };
}

function obstaclesFor(geometry: Geometry, ends: readonly string[], skip: ReadonlySet<string> = new Set()): Rect[] {
  const groupsOfEnds = new Set(ends.map((id) => geometry.shapes.get(id)?.parentId).filter((id): id is string => id !== undefined));
  const rects: Rect[] = [];
  for (const [id, shape] of geometry.shapes) {
    if (skip.has(id) || groupsOfEnds.has(id)) continue;
    // Members of other groups are inside their group's box, which already blocks them.
    if (shape.parentId && !groupsOfEnds.has(shape.parentId)) continue;
    rects.push(shape);
    const extra = geometry.extras.get(id);
    if (extra) rects.push(extra);
  }
  return rects;
}

/** Route between two nodes' lateral ports, around every other node and the orchestrator's label. */
export function routeBetween(geometry: Geometry, source: string, target: string): Point[] {
  const key = `${source}>${target}`;
  const cached = geometry.cache.get(key);
  if (cached) return cached;
  const points = routeEdge({ from: portsOf(geometry, source), to: portsOf(geometry, target), obstacles: obstaclesFor(geometry, [source, target]) });
  geometry.cache.set(key, points);
  return points;
}

/** Route from an agent into merge dot `index` on the trunk. */
export function routeToTrunk(geometry: Geometry, source: string, trunkId: string, index: number): Point[] {
  const key = `${source}>${trunkId}#${index}`;
  const cached = geometry.cache.get(key);
  if (cached) return cached;
  const trunk = geometry.shapes.get(trunkId);
  if (!trunk) return [];
  const points = routeEdge({ from: portsOf(geometry, source), to: [trunkPort(trunk, index, geometry.direction)], obstacles: obstaclesFor(geometry, [source], new Set([trunkId])) });
  geometry.cache.set(key, points);
  return points;
}

/** The short straight line from shared memory into the orchestrator's hub. */
export function memoryTrunkRoute(geometry: Geometry, memoryId: string, hubId: string): Point[] {
  const memory = geometry.shapes.get(memoryId);
  const hub = geometry.shapes.get(hubId);
  if (!memory || !hub) return [];
  if (geometry.direction === "LR") {
    const x = hub.x + hub.width / 2;
    return [
      { x, y: memory.y },
      { x, y: hub.y + hub.height },
    ];
  }
  const y = hub.y + hub.height / 2;
  return [
    { x: memory.x + memory.width, y },
    { x: hub.x, y },
  ];
}

/** Where shared memory sits: under the hub, flush with its right side, left to right; to its left top down. */
export function memoryPosition(hub: Rect, direction: GraphDirection): { x: number; y: number } {
  const { width, height } = SIZES.memory;
  if (direction === "LR") return { x: hub.x + hub.width - width + 6, y: hub.y + hub.height + 40 };
  return { x: hub.x - 48 - width, y: hub.y + hub.height / 2 - height / 2 };
}
