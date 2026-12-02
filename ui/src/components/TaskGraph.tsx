import { memo, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { Background, BackgroundVariant, Handle, Panel, Position, ReactFlow, useReactFlow, type Edge, type Node, type NodeProps } from "@xyflow/react";
import type { RunState, TaskNode } from "../../../src/state/run-state";
import { analyzePlan, concurrencyLimit, type PlanShape } from "../../../src/plan/analysis";
import { layeredLayout } from "../lib/layout";
import { statusLabel, taskDisplayStatus } from "../lib/format";
import { EmptyState, StatusText } from "./primitives";
import { HoverCard, type Hover } from "./HoverCard";

const WIDTH = 248;
const HEIGHT = 76;

interface TaskNodeData extends Record<string, unknown> {
  task: TaskNode;
  rev: number;
  selected: boolean;
  critical: boolean;
}

interface DepEdgeData extends Record<string, unknown> {
  tip: string;
}

type DepFlowEdge = Edge<DepEdgeData>;

function edgeTip(state: RunState, task: string, dep: string, shape: PlanShape): string {
  const stated = state.tasks[task]?.spec.dependencyReasons?.[dep];
  const head = `${task} waits on ${dep}${stated?.kind ? ` (${stated.kind})` : ""}`;
  const questionable = shape.suspicious.find((edge) => edge.task === task && edge.dependsOn === dep);
  return [head, stated?.reason || "No reason given.", questionable && stated?.reason ? `Questionable: ${questionable.why}.` : ""].filter(Boolean).join("\n");
}

function round(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function ShapeSummary({ shape }: { shape: PlanShape }) {
  const questionable = shape.suspicious.length;
  return (
    <div className="plan-shape" title="With unlimited workers, by planned task size">
      <span>
        <strong>{round(shape.criticalPath)}</strong> of {round(shape.totalWork)} units on the critical path
      </span>
      <span>
        Width <strong>{shape.width}</strong>
      </span>
      <span>
        Parallelism <strong>{shape.ratio.toFixed(1)}x</strong>
      </span>
      <span>{shape.tasks} tasks</span>
      {shape.limit && (
        <span className="plan-shape-warn" title="The run's concurrency limit is below the plan's width.">
          {round(shape.limit.length)} units at {shape.limit.concurrency} {shape.limit.concurrency === 1 ? "worker" : "workers"}
        </span>
      )}
      {questionable > 0 && (
        <span className="plan-shape-warn" title="Dependencies without a stated reason or shared files">
          {questionable} questionable {questionable === 1 ? "edge" : "edges"}
        </span>
      )}
    </div>
  );
}

type TaskFlowNode = Node<TaskNodeData, "task">;

const TaskNodeView = memo(
  function TaskNodeView({ data }: NodeProps<TaskFlowNode>) {
    const { task, selected, critical } = data;
    const status = taskDisplayStatus(task.status);
    const scope = task.spec.ownedPaths[0];
    return (
      <div
        className={`task-node is-${status}${selected ? " is-selected" : ""}${critical ? " is-critical" : ""}`}
        title={`${task.spec.title} (${task.spec.id})${task.spec.size ? `\nSize ${task.spec.size}` : ""}${critical ? "\nOn the critical path" : ""}`}
      >
        <Handle type="target" position={Position.Left} isConnectable={false} />
        <div className="task-node-title">{task.spec.title}</div>
        <div className="task-node-sub">
          <StatusText status={status}>{statusLabel(task.status)}</StatusText>
          {task.attempt > 1 && <span>Attempt {task.attempt}</span>}
          {scope && (
            <span className="task-node-scope" title={task.spec.ownedPaths.join("\n")}>
              {scope}
              {task.spec.ownedPaths.length > 1 ? ` +${task.spec.ownedPaths.length - 1}` : ""}
            </span>
          )}
        </div>
        <Handle type="source" position={Position.Right} isConnectable={false} />
      </div>
    );
  },
  (prev, next) => prev.data.rev === next.data.rev && prev.data.selected === next.data.selected && prev.data.critical === next.data.critical,
);

const NODE_TYPES = { task: TaskNodeView };

interface TaskGraphProps {
  state: RunState;
  version: string;
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
}

export function TaskGraph({ state, version, selectedTaskId, onSelectTask }: TaskGraphProps) {
  const { fitView } = useReactFlow();
  const container = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<Hover>();
  const hoverEdge = (event: ReactMouseEvent, edge: DepFlowEdge): void => {
    const rect = container.current?.getBoundingClientRect();
    if (edge.data?.tip)
      setHover({
        kind: "edge",
        text: edge.data.tip,
        x: event.clientX - (rect?.left ?? 0),
        y: event.clientY - (rect?.top ?? 0),
      });
  };
  const layoutKey = state.taskOrder.join("|");
  const positions = useMemo(
    () =>
      layeredLayout(
        state.taskOrder.map((id) => ({ id, width: WIDTH, height: HEIGHT })),
        state.taskOrder.flatMap((id) =>
          (state.tasks[id]?.spec.dependsOn ?? []).map((dep) => ({
            source: dep,
            target: id,
          })),
        ),
        { nodesep: 20, ranksep: 72 },
      ),
    [layoutKey],
  );

  const shape = useMemo(() => {
    const tasks = state.taskOrder.flatMap((id) => (state.tasks[id] ? [state.tasks[id]] : []));
    const all = analyzePlan(tasks, { scope: "all" });
    const limit =
      state.runChoices.concurrency === undefined
        ? undefined
        : concurrencyLimit(
            tasks.map((task) => ({
              spec: task.spec,
              status: task.status === "cancelled" ? task.status : ("pending" as const),
            })),
            all,
            state.runChoices.concurrency,
          );
    return limit ? { ...all, limit } : all;
  }, [version, layoutKey]);
  const critical = useMemo(() => new Set(shape.criticalTasks), [shape]);
  const criticalEdges = useMemo(() => new Set(shape.criticalTasks.slice(1).map((id, index) => `${shape.criticalTasks[index]}->${id}`)), [shape]);
  const showCritical = shape.tasks > 1;

  const nodes: TaskFlowNode[] = useMemo(
    () =>
      state.taskOrder.flatMap((id) => {
        const task = state.tasks[id];
        if (!task) return [];
        const data = {
          task,
          rev: task.rev,
          selected: id === selectedTaskId,
          critical: showCritical && critical.has(id),
        };
        return [
          {
            id,
            type: "task" as const,
            position: positions[id] ?? { x: 0, y: 0 },
            data,
            draggable: false,
          },
        ];
      }),
    [version, positions, selectedTaskId, critical, showCritical],
  );

  const edges: DepFlowEdge[] = useMemo(
    () =>
      state.taskOrder.flatMap((id) =>
        (state.tasks[id]?.spec.dependsOn ?? []).map((dep) => {
          const key = `${dep}->${id}`;
          const done = state.tasks[dep]?.status === "done";
          const soft = shape.suspicious.some((edge) => edge.task === id && edge.dependsOn === dep && edge.soft);
          const classes = [done ? "edge-dep-done" : "edge-dep-pending", soft ? "edge-dep-soft" : "", showCritical && criticalEdges.has(key) ? "edge-critical" : ""];
          return {
            id: key,
            source: dep,
            target: id,
            type: "smoothstep",
            animated: state.tasks[id]?.status === "running",
            className: classes.filter(Boolean).join(" "),
            data: { tip: edgeTip(state, id, dep, shape) },
          };
        }),
      ),
    [version, layoutKey, shape, criticalEdges, showCritical],
  );

  useEffect(() => {
    const timer = setTimeout(() => fitView({ duration: 400, padding: 0.15, maxZoom: 1.1 }), 60);
    return () => clearTimeout(timer);
  }, [layoutKey, fitView]);

  if (state.taskOrder.length === 0) return <EmptyState title="No tasks yet" />;
  return (
    <div className="task-graph" ref={container}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={NODE_TYPES}
        onNodeClick={(_, node) => onSelectTask(node.id)}
        onEdgeClick={(_, edge) => onSelectTask(edge.target)}
      onEdgeMouseEnter={hoverEdge}
        onEdgeMouseMove={hoverEdge}
        onEdgeMouseLeave={() => setHover(undefined)}
        nodesDraggable={false}
        nodesConnectable={false}
        elementsSelectable={false}
        fitView
        minZoom={0.2}
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1} />
        {shape.tasks > 0 && (
          <Panel position="top-left">
            <ShapeSummary shape={shape} />
          </Panel>
        )}
      </ReactFlow>
      {hover && <HoverCard hover={hover} nowMs={0} />}
    </div>
  );
}
