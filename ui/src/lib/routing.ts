/** Orthogonal routing for edges that are not parent to child: messages, dependencies, memory and merges. */

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type Side = "left" | "right" | "top" | "bottom";

/** Where an edge meets a node: a point on its border and the side it leaves or enters through. */
export interface Port extends Point {
  side: Side;
}

/** A node as edges see it: its box, drawn as a circle when `round`. */
export interface Shape extends Rect {
  round?: boolean;
}

const NORMAL: Record<Side, Point> = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } };

/** Distance an edge runs straight out of (and into) a node, so arrowheads meet the border square on. */
export const STUB = 16;
/** Clearance kept between a routed edge and any node it passes. */
const CLEARANCE = 6;
const BEND_COST = 40;
const LEAD_GUTTER = 30;
const TRAIL_GUTTER = 16;

/**
 * The point on `shape`'s `side`, moved `offset` along that side from its middle. On a round shape
 * the point sits on the circle.
 */
export function portOn(shape: Shape, side: Side, offset = 0): Port {
  const cx = shape.x + shape.width / 2;
  const cy = shape.y + shape.height / 2;
  const horizontal = side === "left" || side === "right";
  const half = horizontal ? shape.height / 2 : shape.width / 2;
  const along = Math.max(-half + 2, Math.min(half - 2, offset));
  if (shape.round) {
    const r = Math.min(shape.width, shape.height) / 2;
    const out = Math.sqrt(Math.max(0, r * r - along * along));
    if (horizontal) return { x: cx + (side === "right" ? out : -out), y: cy + along, side };
    return { x: cx + along, y: cy + (side === "bottom" ? out : -out), side };
  }
  if (horizontal) return { x: side === "right" ? shape.x + shape.width : shape.x, y: cy + along, side };
  return { x: cx + along, y: side === "bottom" ? shape.y + shape.height : shape.y, side };
}

function step(port: Port, distance: number): Point {
  const normal = NORMAL[port.side];
  return { x: port.x + normal.x * distance, y: port.y + normal.y * distance };
}

function inflate(rect: Rect, by: number): Rect {
  return { x: rect.x - by, y: rect.y - by, width: rect.width + 2 * by, height: rect.height + 2 * by };
}

/** True when the axis-aligned segment a-b passes through the inside of `rect`. */
export function segmentHits(a: Point, b: Point, rect: Rect): boolean {
  const minX = Math.min(a.x, b.x);
  const maxX = Math.max(a.x, b.x);
  const minY = Math.min(a.y, b.y);
  const maxY = Math.max(a.y, b.y);
  return maxX > rect.x && minX < rect.x + rect.width && maxY > rect.y && minY < rect.y + rect.height;
}

/** Drops repeated and collinear points. */
export function simplify(points: readonly Point[]): Point[] {
  const out: Point[] = [];
  for (const point of points) {
    const last = out.at(-1);
    if (last && Math.abs(last.x - point.x) < 0.5 && Math.abs(last.y - point.y) < 0.5) continue;
    const before = out.at(-2);
    if (last && before && ((Math.abs(before.x - last.x) < 0.5 && Math.abs(last.x - point.x) < 0.5) || (Math.abs(before.y - last.y) < 0.5 && Math.abs(last.y - point.y) < 0.5))) {
      out[out.length - 1] = point;
      continue;
    }
    out.push(point);
  }
  return out;
}

function pathLength(points: readonly Point[]): number {
  let length = 0;
  for (let index = 1; index < points.length; index++) length += Math.abs(points[index]!.x - points[index - 1]!.x) + Math.abs(points[index]!.y - points[index - 1]!.y);
  return length;
}

export interface RouteRequest {
  /** Candidate ports at each end; the router picks the pair with the cleanest route. */
  from: readonly Port[];
  to: readonly Port[];
  /** Every node box the edge must not cross, including the two it connects. */
  obstacles: readonly Rect[];
}

/**
 * The shortest orthogonal route with few bends that leaves and enters square to the node borders
 * and crosses no node. Middle segments run in the gutters beside nodes, so edges that head the same
 * way share a lane and read as one bundle. Falls back to the route crossing the fewest nodes.
 */
export function routeEdge({ from, to, obstacles }: RouteRequest): Point[] {
  const blocks = new BlockIndex(obstacles.map((rect) => inflate(rect, CLEARANCE)));
  const xs = new Set<number>();
  const ys = new Set<number>();
  // Gutters beside each node. The ones before a node sit further out than tree edges run, so a
  // lateral edge never lies on top of a tree spine.
  for (const rect of obstacles) {
    xs.add(Math.round(rect.x - LEAD_GUTTER));
    xs.add(Math.round(rect.x + rect.width + TRAIL_GUTTER));
    ys.add(Math.round(rect.y - TRAIL_GUTTER));
    ys.add(Math.round(rect.y + rect.height + TRAIL_GUTTER));
  }
  let best: { points: Point[]; hits: number; cost: number } | undefined;
  const countHits = (inner: readonly Point[], limit: number): number => {
    let hits = 0;
    for (let index = 1; index < inner.length && hits <= limit; index++) hits += blocks.hits(inner[index - 1]!, inner[index]!, limit - hits + 1);
    return hits;
  };
  /** `lowerBound`: a cost the route cannot go under, which lets most far-off gutters be skipped unbuilt. */
  const consider = (start: Port, end: Port, inner: readonly Point[], lowerBound = Number.NEGATIVE_INFINITY): void => {
    // Fewer hits wins, then lower cost: stop counting once this route cannot beat the best one.
    if (best && lowerBound >= best.cost - 0.5 && (best.hits === 0 || countHits(inner, best.hits - 1) > best.hits - 1)) return;
    for (let index = 1; index < inner.length; index++) {
      if (Math.abs(inner[index]!.x - inner[index - 1]!.x) > 0.5 && Math.abs(inner[index]!.y - inner[index - 1]!.y) > 0.5) return;
    }
    const points = simplify([{ x: start.x, y: start.y }, ...inner, { x: end.x, y: end.y }]);
    if (doubleBack(points)) return;
    const cost = pathLength(points) + BEND_COST * (points.length - 2);
    const limit = !best ? Number.POSITIVE_INFINITY : cost < best.cost - 0.5 ? best.hits : best.hits - 1;
    if (limit < 0) return;
    const hits = countHits(inner, limit);
    if (hits <= limit) best = { points, hits, cost };
  };
  for (const start of from) {
    for (const end of to) {
      const a = step(start, STUB);
      const b = step(end, STUB);
      consider(start, end, [a, b]);
      consider(start, end, [a, { x: b.x, y: a.y }, b]);
      consider(start, end, [a, { x: a.x, y: b.y }, b]);
      // Simplifying a gutter route only merges a stub into the segment beside it, so it is at most
      // 4 stubs shorter than drawn, as long as the segment between the two gutter turns has length.
      const rise = Math.abs(a.y - b.y);
      for (const x of [...xs, Math.round((a.x + b.x) / 2)]) {
        const bound = rise > 0.5 ? Math.abs(a.x - x) + rise + Math.abs(x - b.x) - 2 * STUB : undefined;
        consider(start, end, [a, { x, y: a.y }, { x, y: b.y }, b], bound);
      }
      const run = Math.abs(a.x - b.x);
      for (const y of [...ys, Math.round((a.y + b.y) / 2)]) {
        const bound = run > 0.5 ? Math.abs(a.y - y) + run + Math.abs(y - b.y) - 2 * STUB : undefined;
        consider(start, end, [a, { x: a.x, y }, { x: b.x, y }, b], bound);
      }
    }
  }
  return best?.points ?? [];
}

const CELL = 192;

/** Blocks bucketed on a coarse grid, so a segment is tested only against the blocks near it. */
class BlockIndex {
  private readonly cells = new Map<number, number[]>();
  private readonly stamps: Uint32Array;
  private stamp = 0;

  constructor(private readonly blocks: readonly Rect[]) {
    this.stamps = new Uint32Array(blocks.length);
    blocks.forEach((block, index) => {
      for (let cx = cell(block.x); cx <= cell(block.x + block.width); cx++) {
        for (let cy = cell(block.y); cy <= cell(block.y + block.height); cy++) {
          const key = cellKey(cx, cy);
          const list = this.cells.get(key);
          if (list) list.push(index);
          else this.cells.set(key, [index]);
        }
      }
    });
  }

  /** How many blocks the axis-aligned segment a-b passes through, counting at most `cap`. */
  hits(a: Point, b: Point, cap: number): number {
    const stamp = ++this.stamp;
    let count = 0;
    for (let cx = cell(Math.min(a.x, b.x)); cx <= cell(Math.max(a.x, b.x)); cx++) {
      for (let cy = cell(Math.min(a.y, b.y)); cy <= cell(Math.max(a.y, b.y)); cy++) {
        const list = this.cells.get(cellKey(cx, cy));
        if (!list) continue;
        for (const index of list) {
          if (this.stamps[index] === stamp) continue;
          this.stamps[index] = stamp;
          if (segmentHits(a, b, this.blocks[index]!) && ++count >= cap) return count;
        }
      }
    }
    return count;
  }
}

function cell(value: number): number {
  return Math.floor(value / CELL);
}

function cellKey(cx: number, cy: number): number {
  return (cx + 32768) * 65536 + (cy + 32768);
}

/** A route that turns straight back on itself. */
function doubleBack(points: readonly Point[]): boolean {
  for (let index = 2; index < points.length; index++) {
    const [a, b, c] = [points[index - 2]!, points[index - 1]!, points[index]!];
    const d1 = { x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) };
    const d2 = { x: Math.sign(c.x - b.x), y: Math.sign(c.y - b.y) };
    if (d1.x === -d2.x && d1.y === -d2.y && (d1.x !== 0 || d1.y !== 0)) return true;
  }
  return false;
}

/** SVG path through `points` with rounded corners. */
export function roundedPath(points: readonly Point[], radius = 10): string {
  if (points.length === 0) return "";
  const first = points[0]!;
  let d = `M${first.x},${first.y}`;
  for (let index = 1; index < points.length - 1; index++) {
    const [a, b, c] = [points[index - 1]!, points[index]!, points[index + 1]!];
    const r = Math.min(radius, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2);
    const inX = b.x - Math.sign(b.x - a.x) * r;
    const inY = b.y - Math.sign(b.y - a.y) * r;
    const outX = b.x + Math.sign(c.x - b.x) * r;
    const outY = b.y + Math.sign(c.y - b.y) * r;
    d += ` L${inX},${inY} Q${b.x},${b.y} ${outX},${outY}`;
  }
  const last = points.at(-1)!;
  return `${d} L${last.x},${last.y}`;
}

/** Midpoint along the route, for an edge label. */
export function routeMidpoint(points: readonly Point[]): Point {
  const total = pathLength(points);
  let left = total / 2;
  for (let index = 1; index < points.length; index++) {
    const [a, b] = [points[index - 1]!, points[index]!];
    const length = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
    if (left <= length && length > 0) return { x: a.x + ((b.x - a.x) * left) / length, y: a.y + ((b.y - a.y) * left) / length };
    left -= length;
  }
  return points[0] ?? { x: 0, y: 0 };
}
