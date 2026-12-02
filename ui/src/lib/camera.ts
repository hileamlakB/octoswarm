import type { RunState } from "../../../src/state/run-state.js";
import { SIZES, type GraphModel } from "./graphModel.js";
import type { GraphDirection } from "./graphPrefs.js";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Viewport {
  x: number;
  y: number;
  zoom: number;
}

/** What the camera reacts to, as of one render of the graph. */
export interface CameraFrame {
  runId?: string;
  /** The node at the centre of the graph (the orchestrator), once it is drawn. */
  hub?: string;
  direction: GraphDirection;
  nodes: number;
  /** The run's history is still arriving. */
  loading?: boolean;
}

/**
 * How the camera moves between two renders: "hub" centres on the orchestrator, "follow" frames
 * the work in progress. The camera frames the hub when it first appears (the run loaded, or a
 * replay started from the empty graph), when the run changes and when the direction flips, and
 * once more when the history has loaded unless the user moved it meanwhile. It follows new agents
 * only when asked to. Otherwise it stays where the user left it, however many agents appear or
 * vanish while a run streams in or the replay is scrubbed.
 */
export function cameraMove(before: CameraFrame | undefined, now: CameraFrame, options: { follow: boolean; userMoved: boolean }): "hub" | "follow" | undefined {
  if (!now.hub) return undefined;
  if (!before || before.runId !== now.runId || before.hub !== now.hub || before.direction !== now.direction) return "hub";
  if (options.userMoved) return undefined;
  if (before.loading && !now.loading) return "hub";
  if (options.follow && now.nodes > before.nodes) return "follow";
  return undefined;
}

/** The nodes drawn as the hub's direct children, its first ring. */
export function hubRing(state: RunState, model: GraphModel, hub: string): string[] {
  return [...model.cards.filter((id) => state.agents[id]?.parentId === hub), ...model.groups.filter((group) => group.parentId === hub).map((group) => group.id)];
}

/** The opening view never zooms out so far that cards lose their activity line (COMPACT_ZOOM in AgentGraph). */
export const HUB_MIN_ZOOM = 0.6;
export const HUB_MAX_ZOOM = 1;
const HUB_PADDING = 48;
/** Room kept downstream of the hub for its first ring, before any child exists: a rank gap and a card. */
const RING_ROOM: Record<GraphDirection, number> = { TB: 96 + SIZES.card.height, LR: 96 + SIZES.card.width };

/**
 * A view centred on the hub, across the flow, with the goal above it and room for its first ring
 * below (top down) or to its right (left to right), at a zoom where cards stay readable. A ring too
 * large for the screen at that zoom runs off its edges rather than shrinking the view to fit it.
 */
export function hubViewport(target: { hub: Box; goal?: Box; ring: readonly Box[] }, direction: GraphDirection, screen: { width: number; height: number }): Viewport | undefined {
  if (screen.width <= 0 || screen.height <= 0) return undefined;
  const tb = direction === "TB";
  const along = (box: Box): [number, number] => (tb ? [box.y, box.y + box.height] : [box.x, box.x + box.width]);
  const across = (box: Box): [number, number] => (tb ? [box.x, box.x + box.width] : [box.y, box.y + box.height]);
  const boxes = [target.hub, ...(target.goal ? [target.goal] : []), ...target.ring];
  const [hubLo, hubHi] = across(target.hub);
  const hubCross = (hubLo + hubHi) / 2;
  const start = Math.min(...boxes.map((box) => along(box)[0]));
  const end = Math.max(along(target.hub)[1] + RING_ROOM[direction], ...boxes.map((box) => along(box)[1]));
  const card = tb ? SIZES.card.width : SIZES.card.height;
  const half = Math.max(card / 2, ...boxes.map((box) => Math.max(hubCross - across(box)[0], across(box)[1] - hubCross)));
  const screenAlong = (tb ? screen.height : screen.width) - 2 * HUB_PADDING;
  const screenCross = (tb ? screen.width : screen.height) - 2 * HUB_PADDING;
  const fit = Math.min(screenAlong / Math.max(1, end - start), screenCross / Math.max(1, 2 * half));
  const zoom = Math.min(HUB_MAX_ZOOM, Math.max(HUB_MIN_ZOOM, fit));
  // When the goal, hub and ring do not fit along the flow, start at the top (or left) instead.
  const centreAlong = (end - start) * zoom <= screenAlong ? (start + end) / 2 : start + screenAlong / 2 / zoom;
  const cx = tb ? hubCross : centreAlong;
  const cy = tb ? centreAlong : hubCross;
  return { x: screen.width / 2 - cx * zoom, y: screen.height / 2 - cy * zoom, zoom };
}

/** Whether flow-space `box` shows at least partly in a viewport of `screen` size. */
export function intersectsViewport(box: Box, viewport: Viewport, screen: { width: number; height: number }): boolean {
  const left = -viewport.x / viewport.zoom;
  const top = -viewport.y / viewport.zoom;
  return box.x + box.width > left && box.y + box.height > top && box.x < left + screen.width / viewport.zoom && box.y < top + screen.height / viewport.zoom;
}
