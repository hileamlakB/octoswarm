import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import { BaseEdge, getSmoothStepPath, type Edge, type EdgeProps } from "@xyflow/react";
import type { FlowEdgeData } from "../lib/flows";
import { useMotion } from "../lib/graphPrefs";
import { packetDuration, packetTone, type PacketTone } from "../lib/packets";
import { roundedPath, routeMidpoint, type Point } from "../lib/routing";

export interface GraphEdgeData extends FlowEdgeData {
  /** Which way the latest flow went: parent to child (spawn, brief, merge) or back (result). */
  pulseDir?: "forward" | "back";
  /** Information is flowing right now: the agent at the far end is running. */
  live?: boolean;
  /** The state jumped (a scrub): record the flow without sending a packet. */
  quiet?: boolean;
  /** Lateral edges: the orthogonal route, from the source's border to the target's. */
  points?: Point[];
  /** A short count drawn on the edge, e.g. how many memory entries an agent wrote. */
  label?: string;
}

export type FlowEdgeType = Edge<GraphEdgeData, "flow" | "lateral">;

/** More packets than this in flight at once and new events only highlight their edge. */
const MAX_PACKETS = 12;
let inFlight = 0;

const EASING = "cubic-bezier(0.45, 0, 0.2, 1)";

/** Soft glow on the node a packet arrived at. */
function rippleTarget(from: Element | null, target: string, tone: PacketTone): void {
  const flow = from?.closest(".react-flow");
  const node = flow?.querySelector(`.react-flow__node[data-id="${CSS.escape(target)}"]`)?.firstElementChild;
  if (!(node instanceof HTMLElement)) return;
  node.dataset.arrive = tone;
  node.classList.remove("is-arriving");
  void node.offsetWidth;
  node.classList.add("is-arriving");
  setTimeout(() => node.classList.remove("is-arriving"), 750);
}

/** The latest flow each edge has shown, by edge id, across remounts. */
const shownFlows = new Map<string, number>();

interface PacketEvent {
  id: number;
  tone: PacketTone;
  back: boolean;
  /** Events coalesced into this packet. */
  count: number;
  /** Over the cap, or motion is off: the edge only highlights. */
  still: boolean;
}

/**
 * One packet per change of `seq`. A packet already in flight absorbs further events and shows
 * their count instead of starting another one.
 */
function usePackets(id: string, seq: number | undefined, recent: boolean, quiet: boolean, tone: PacketTone, back: boolean, motion: boolean): [PacketEvent | undefined, () => void] {
  const previous = useRef<number | undefined>(undefined);
  const mounted = useRef(false);
  const [event, setEvent] = useState<PacketEvent>();
  useEffect(() => {
    const first = !mounted.current;
    mounted.current = true;
    // An edge scrolled back into view mounts again; the flow it already showed does not replay.
    const shown = shownFlows.get(id);
    if (seq !== undefined) shownFlows.set(id, seq);
    const changed = seq !== undefined && seq !== previous.current && !(first && shown === seq);
    previous.current = seq;
    if (!changed || quiet || (first && !recent)) return;
    setEvent((current) => {
      if (current && !current.still) return { ...current, count: current.count + 1 };
      return { id: seq ?? 0, tone, back, count: 1, still: !motion || inFlight >= MAX_PACKETS };
    });
  }, [seq]);
  return [event, () => setEvent(undefined)];
}

/**
 * A comet: a bright head with a short tail that fades behind it, drawn as dash segments of the
 * edge's own path, so it follows curves and orthogonal routes exactly in either layout direction.
 */
function Packet({ path, event, target, onDone }: { path: string; event: PacketEvent; target: string; onDone: () => void }) {
  const group = useRef<SVGGElement>(null);
  const [label, setLabel] = useState<{ x: number; y: number }>();
  useLayoutEffect(() => {
    const root = group.current;
    const paths = root ? [...root.querySelectorAll<SVGPathElement>("path[data-seg]")] : [];
    const first = paths[0];
    if (!root || !first) return undefined;
    const length = first.getTotalLength();
    const duration = packetDuration(length);
    const tail = Math.min(42, Math.max(14, length * 0.22));
    const mid = first.getPointAtLength(length / 2);
    setLabel({ x: mid.x, y: mid.y });
    inFlight++;
    const animations = paths.map((segment) => {
      const share = Number(segment.dataset.seg);
      const seg = share === 0 ? 0.01 : tail * share;
      segment.style.strokeDasharray = `${seg} ${length + seg * 2 + 20}`;
      // A dash starting at distance s needs dashoffset -s; the head leads, the tail trails.
      const offset = (distance: number): number => (event.back ? -distance : seg - distance);
      const from = event.back ? length : 0;
      const to = event.back ? 0 : length;
      return segment.animate(
        [
          { strokeDashoffset: offset(from), opacity: 0 },
          { opacity: 1, offset: 0.1 },
          { opacity: 1, offset: 0.88 },
          { strokeDashoffset: offset(to), opacity: 0 },
        ],
        { duration, easing: EASING, fill: "forwards" },
      );
    });
    const flash = root.querySelector<SVGPathElement>(".packet-flash")?.animate([{ opacity: 0 }, { opacity: 1, offset: 0.25 }, { opacity: 1, offset: 0.7 }, { opacity: 0 }], { duration: duration + 250, easing: "ease-out", fill: "forwards" });
    let finished = false;
    const timer = setTimeout(() => {
      finished = true;
      inFlight--;
      rippleTarget(root, target, event.tone);
    }, duration * 0.92);
    const done = setTimeout(onDone, duration + 260);
    return () => {
      clearTimeout(timer);
      clearTimeout(done);
      if (!finished) inFlight--;
      for (const animation of animations) animation.cancel();
      flash?.cancel();
    };
  }, [event.id]);
  return (
    <g ref={group} className={`packet tone-${event.tone}`} aria-hidden="true">
      <path d={path} className="packet-flash" />
      <path d={path} data-seg="1.5" className="packet-glow" />
      <path d={path} data-seg="1" className="packet-tail" />
      <path d={path} data-seg="0.45" className="packet-body" />
      <path d={path} data-seg="0" className="packet-head" />
      {event.count > 1 && label && (
        <g className="packet-count" transform={`translate(${label.x} ${label.y})`}>
          <rect x="-11" y="-8" width="22" height="16" rx="8" />
          <text textAnchor="middle" dy="3.5">{`\u00d7${event.count}`}</text>
        </g>
      )}
    </g>
  );
}

/** Without motion, or over the packet cap: the edge brightens briefly instead. */
function StillFlash({ path, tone, onDone }: { path: string; tone: PacketTone; onDone: () => void }) {
  useEffect(() => {
    const timer = setTimeout(onDone, 900);
    return () => clearTimeout(timer);
  }, []);
  return <path d={path} className={`packet-flash is-still tone-${tone}`} aria-hidden="true" />;
}

function EdgeBody({ id, path, target, data, markerEnd, markerStart }: { id: string; path: string; target: string; data?: GraphEdgeData; markerEnd?: string; markerStart?: string }) {
  const [motion] = useMotion();
  const back = data?.pulseDir === "back";
  const tone = packetTone(data?.kind ?? "spawn", back, data?.merge);
  const [event, clear] = usePackets(id, data?.flowSeq, data?.recent ?? false, data?.quiet ?? false, tone, back, motion);
  return (
    <>
      <BaseEdge id={id} path={path} markerEnd={markerEnd} markerStart={markerStart} interactionWidth={14} />
      {motion && data?.live && <path d={path} className="flow-stream" aria-hidden="true" />}
      {event && (event.still ? <StillFlash key={event.id} path={path} tone={event.tone} onDone={clear} /> : <Packet key={event.id} path={path} event={event} target={target} onDone={clear} />)}
    </>
  );
}

/** Tree edges: orthogonal with rounded corners, so siblings share one clean spine. */
function FlowEdgeView({ id, source, target, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd }: EdgeProps<FlowEdgeType>) {
  const path = data?.points && data.points.length > 1 ? roundedPath(data.points, 12) : getSmoothStepPath({ sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, borderRadius: 12, offset: 18 })[0];
  return <EdgeBody id={id} path={path} target={data?.pulseDir === "back" ? source : target} data={data} markerEnd={markerEnd} />;
}

export const FlowEdge = memo(FlowEdgeView);

/**
 * Messages, dependencies, memory and merges connect nodes that are not parent and child. They follow
 * the orthogonal route computed from the layout (see edgeRoutes.ts), which leaves and enters square
 * to the node borders and runs in the gutters between nodes.
 */
function LateralEdgeView({ id, source, target, data, markerEnd, markerStart, sourceX, sourceY, targetX, targetY }: EdgeProps<FlowEdgeType>) {
  const points = data?.points && data.points.length > 1 ? data.points : [{ x: sourceX, y: sourceY }, { x: targetX, y: targetY }];
  const path = roundedPath(points, 10);
  const label = data?.label ? routeMidpoint(points) : undefined;
  return (
    <>
      <EdgeBody id={id} path={path} target={data?.pulseDir === "back" ? source : target} data={data} markerEnd={markerEnd} markerStart={markerStart} />
      {label && data?.label && (
        <g className="edge-count" transform={`translate(${label.x} ${label.y})`} aria-hidden="true">
          <rect x={-(data.label.length * 3.1 + 8)} y="-9" width={data.label.length * 6.2 + 16} height="18" rx="9" />
          <text textAnchor="middle" dy="3.5">
            {data.label}
          </text>
        </g>
      )}
    </>
  );
}

export const LateralEdge = memo(LateralEdgeView);
