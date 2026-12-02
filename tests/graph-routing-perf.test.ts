import { describe, expect, it } from "vitest";
import { foldEvents } from "../src/state/run-state.js";
import { buildGeometry, routeBetween } from "../ui/src/lib/edgeRoutes.js";
import { buildFlowEdges, conversationOf, recentConversations, type FlowEdgeSpec } from "../ui/src/lib/flows.js";
import { SIZES, buildGraphModel, layoutGraph } from "../ui/src/lib/graphModel.js";
import { scaledMessagingEvents } from "./fixtures/messaging/events.js";
import { portOn, routeEdge, segmentHits, simplify, STUB, type Point, type Port, type Rect, type Side } from "../ui/src/lib/routing.js";

/** The router before the grid index and early cut-off, kept to check the fast one picks the same routes. */
function referenceRoute(from: readonly Port[], to: readonly Port[], obstacles: readonly Rect[]): Point[] {
  const NORMAL: Record<Side, Point> = { left: { x: -1, y: 0 }, right: { x: 1, y: 0 }, top: { x: 0, y: -1 }, bottom: { x: 0, y: 1 } };
  const step = (port: Port, d: number): Point => ({ x: port.x + NORMAL[port.side].x * d, y: port.y + NORMAL[port.side].y * d });
  const blocks = obstacles.map((r) => ({ x: r.x - 6, y: r.y - 6, width: r.width + 12, height: r.height + 12 }));
  const xs = new Set<number>();
  const ys = new Set<number>();
  for (const r of obstacles) {
    xs.add(Math.round(r.x - 30));
    xs.add(Math.round(r.x + r.width + 16));
    ys.add(Math.round(r.y - 16));
    ys.add(Math.round(r.y + r.height + 16));
  }
  const length = (p: readonly Point[]) => p.slice(1).reduce((sum, q, i) => sum + Math.abs(q.x - p[i]!.x) + Math.abs(q.y - p[i]!.y), 0);
  const doubleBack = (p: readonly Point[]) =>
    p.slice(2).some((c, i) => {
      const [a, b] = [p[i]!, p[i + 1]!];
      const d1 = { x: Math.sign(b.x - a.x), y: Math.sign(b.y - a.y) };
      const d2 = { x: Math.sign(c.x - b.x), y: Math.sign(c.y - b.y) };
      return d1.x === -d2.x && d1.y === -d2.y && (d1.x !== 0 || d1.y !== 0);
    });
  let best: { points: Point[]; hits: number; cost: number } | undefined;
  for (const start of from) {
    for (const end of to) {
      const a = step(start, STUB);
      const b = step(end, STUB);
      const middles: Point[][] = [[], [{ x: b.x, y: a.y }], [{ x: a.x, y: b.y }]];
      for (const x of [...xs, Math.round((a.x + b.x) / 2)]) middles.push([{ x, y: a.y }, { x, y: b.y }]);
      for (const y of [...ys, Math.round((a.y + b.y) / 2)]) middles.push([{ x: a.x, y }, { x: b.x, y }]);
      for (const middle of middles) {
        const inner = [a, ...middle, b];
        if (inner.slice(1).some((q, i) => Math.abs(q.x - inner[i]!.x) > 0.5 && Math.abs(q.y - inner[i]!.y) > 0.5)) continue;
        const points = simplify([{ x: start.x, y: start.y }, ...inner, { x: end.x, y: end.y }]);
        if (doubleBack(points)) continue;
        let hits = 0;
        for (let i = 1; i < inner.length; i++) for (const block of blocks) if (segmentHits(inner[i - 1]!, inner[i]!, block)) hits++;
        const cost = length(points) + 40 * (points.length - 2);
        if (!best || hits < best.hits || (hits === best.hits && cost < best.cost - 0.5)) best = { points, hits, cost };
      }
    }
  }
  return best?.points ?? [];
}

function random(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648;
    return state / 2147483648;
  };
}

function layout(rand: () => number, count: number): Rect[] {
  return Array.from({ length: count }, (_, i) => ({ x: (i % 12) * 260 + Math.round(rand() * 60), y: Math.floor(i / 12) * 120 + Math.round(rand() * 40), width: 180 + Math.round(rand() * 40), height: 44 + Math.round(rand() * 30) }));
}

describe("edge routing at scale", () => {
  it("picks exactly the routes the exhaustive router picks", () => {
    const rand = random(7);
    for (let trial = 0; trial < 400; trial++) {
      const rects = layout(rand, 20 + Math.floor(rand() * 60));
      const a = rects[Math.floor(rand() * rects.length)]!;
      const b = rects[Math.floor(rand() * rects.length)]!;
      if (a === b) continue;
      const sides: [Side, Side] = trial % 2 === 0 ? ["right", "left"] : ["bottom", "top"];
      const from = sides.map((side) => portOn(a, side, 12));
      // Some pairs share a row or column exactly, the case where simplifying shortens a route most.
      const to = trial % 5 === 0 ? sides.map((side) => ({ ...portOn(b, side, 12), y: from[0]!.y })) : sides.map((side) => portOn(b, side, 12));
      expect(routeEdge({ from, to, obstacles: rects }), `trial ${trial}`).toEqual(referenceRoute(from, to, rects));
    }
  });

  it("routes among 300 nodes in milliseconds", () => {
    const rects = layout(random(3), 300);
    const started = performance.now();
    for (let i = 0; i < 100; i++) {
      const a = rects[(i * 7) % 300]!;
      const b = rects[(i * 13 + 5) % 300]!;
      routeEdge({ from: [portOn(a, "right"), portOn(a, "left")], to: [portOn(b, "right"), portOn(b, "left")], obstacles: rects });
    }
    expect((performance.now() - started) / 100).toBeLessThan(20);
  });
});

describe("graph at scale", () => {
  it("keeps only the most recent conversations past the cap", () => {
    const spec = (source: string, target: string, flowSeq: number) => ({ id: `${source}-${target}-${flowSeq}`, source, target, data: { kind: "message", flowSeq } }) as unknown as FlowEdgeSpec;
    const specs = [spec("a", "b", 1), spec("b", "a", 9), spec("a", "c", 5), spec("c", "d", 7), spec("a", "d", 2)];
    expect(recentConversations(specs, 10)).toEqual({ total: 4 });
    const { keep, total } = recentConversations(specs, 2);
    expect(total).toBe(4);
    expect([...keep!].sort()).toEqual([conversationOf("a", "b"), conversationOf("c", "d")].sort());
    expect(conversationOf("x", "y")).toBe(conversationOf("y", "x"));
  });

  it("lays out and routes a 300-agent, 3,000-message run in seconds", () => {
    const started = performance.now();
    const state = foldEvents(scaledMessagingEvents(300, 3000));
    const model = buildGraphModel(state, new Set());
    const layout = layoutGraph(state, model, { direction: "LR", goal: false });
    const boxes = model.cards.map((id) => ({ id, type: id === "orchestrator" ? "orchestrator" : "agent", ...layout.positions[id]!, ...(id === "orchestrator" ? SIZES.orchestrator : SIZES.card) }));
    const geometry = buildGeometry(boxes, "LR");
    const specs = buildFlowEdges(state, model.cards, { dependencies: true, memory: false, goal: false });
    const { keep } = recentConversations(specs);
    let routed = 0;
    for (const spec of specs) {
      if (spec.data.kind === "message" && keep && !keep.has(conversationOf(spec.source, spec.target))) continue;
      if (!geometry.shapes.has(spec.source) || !geometry.shapes.has(spec.target)) continue;
      expect(routeBetween(geometry, spec.source, spec.target).length).toBeGreaterThanOrEqual(2);
      routed++;
    }
    expect(model.cards.length).toBeGreaterThan(300);
    expect(routed).toBeGreaterThan(300);
    // The unindexed router took over a minute here.
    expect(performance.now() - started).toBeLessThan(15_000);
  });
});
