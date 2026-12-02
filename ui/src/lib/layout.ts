import dagre from "@dagrejs/dagre";

export interface LayoutInput {
  id: string;
  width: number;
  height: number;
}

export interface LayoutEdge {
  source: string;
  target: string;
}

export type Positions = Record<string, { x: number; y: number }>;

export interface LayoutOptions {
  nodesep?: number;
  ranksep?: number;
  /** Left to right (default) or top to bottom. */
  direction?: "LR" | "TB";
}

/** Layered layout with crossing minimization. Returns top-left positions keyed by node id. */
export function layeredLayout(nodes: readonly LayoutInput[], edges: readonly LayoutEdge[], options: LayoutOptions = {}): Positions {
  const graph = new dagre.graphlib.Graph();
  graph.setGraph({ rankdir: options.direction ?? "LR", nodesep: options.nodesep ?? 18, ranksep: options.ranksep ?? 90, marginx: 20, marginy: 20, ranker: "network-simplex" });
  graph.setDefaultEdgeLabel(() => ({}));
  const ids = new Set(nodes.map((node) => node.id));
  for (const node of nodes) graph.setNode(node.id, { width: node.width, height: node.height });
  for (const edge of edges) if (ids.has(edge.source) && ids.has(edge.target)) graph.setEdge(edge.source, edge.target);
  dagre.layout(graph);
  const positions: Positions = {};
  for (const node of nodes) {
    const laid = graph.node(node.id) as { x: number; y: number } | undefined;
    if (laid) positions[node.id] = { x: laid.x - node.width / 2, y: laid.y - node.height / 2 };
  }
  return positions;
}
