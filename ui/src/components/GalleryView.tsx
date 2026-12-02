import { useMemo, useState } from "react";
import type { RunState } from "../../../src/state/run-state";
import { artifactsOf, type ArtifactRecord } from "../lib/artifacts";
import { plural } from "../lib/format";
import { ArtifactGrid, Lightbox } from "./Artifacts";
import { EmptyState } from "./primitives";

type KindFilter = "all" | ArtifactRecord["kind"];

const KINDS: { id: KindFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "image", label: "Screenshots" },
  { id: "video", label: "Videos" },
  { id: "report", label: "Reports" },
];

/**
 * One entry per file across agents: the same screenshot linked from two reports, or opened by
 * two agents, is kept once, preferring the copy an agent attached with a caption.
 */
function distinct(items: ArtifactRecord[]): ArtifactRecord[] {
  const best = new Map<string, ArtifactRecord>();
  const rank = (item: ArtifactRecord): number => (item.caption ? 2 : 0) + (item.source === "tool" ? 1 : 0);
  for (const item of items) {
    const current = best.get(item.sha256);
    if (!current || rank(item) > rank(current)) best.set(item.sha256, item);
  }
  return items.filter((item) => best.get(item.sha256) === item);
}

interface GalleryViewProps {
  state: RunState;
  version: string;
  onSelectAgent: (agentId: string) => void;
}

/** Every screenshot, video and report of the run, newest first, filtered by agent, task, kind and milestone. */
export function GalleryView({ state, version }: GalleryViewProps) {
  const [kind, setKind] = useState<KindFilter>("all");
  const [agentId, setAgentId] = useState("");
  const [taskId, setTaskId] = useState("");
  const [milestone, setMilestone] = useState("");
  const [open, setOpen] = useState<string>();
  const all = useMemo(() => artifactsOf(state), [version]);
  const agents = useMemo(() => [...new Set(all.map((item) => item.agentId))], [all]);
  const tasks = useMemo(() => [...new Set(all.map((item) => item.taskId).filter((id): id is string => id !== undefined))], [all]);
  const milestones = useMemo(() => [...new Set(all.map((item) => item.milestone).filter((id): id is string => id !== undefined))].sort(), [all]);
  const scoped = useMemo(() => {
    const matching = all.filter((item) => (!agentId || item.agentId === agentId) && (!taskId || item.taskId === taskId) && (!milestone || item.milestone === milestone));
    return agentId || taskId ? matching : distinct(matching);
  }, [all, agentId, taskId, milestone]);
  const counts = useMemo(() => Object.fromEntries(KINDS.map((item) => [item.id, item.id === "all" ? scoped.length : scoped.filter((artifact) => artifact.kind === item.id).length])), [scoped]);
  const items = useMemo(() => scoped.filter((item) => kind === "all" || item.kind === kind).reverse(), [scoped, kind]);

  if (all.length === 0) {
    return (
      <div className="gallery-view">
        <EmptyState title="No media yet" />
      </div>
    );
  }

  return (
    <div className="gallery-view">
      <div className="gallery-head">
        <div className="segmented" role="tablist" aria-label="Kind">
          {KINDS.filter((item) => item.id === "all" || (counts[item.id] ?? 0) > 0).map((item) => (
            <button key={item.id} type="button" role="tab" aria-selected={kind === item.id} className={kind === item.id ? "is-on" : undefined} onClick={() => setKind(item.id)}>
              {item.label}
              <span className="gallery-count">{counts[item.id]}</span>
            </button>
          ))}
        </div>
        <div className="gallery-filters">
          {agents.length > 1 && (
            <select aria-label="Agent" value={agentId} onChange={(event) => setAgentId(event.target.value)}>
              <option value="">All agents</option>
              {agents.map((id) => (
                <option key={id} value={id}>
                  {state.agents[id]?.title ?? id}
                </option>
              ))}
            </select>
          )}
          {tasks.length > 1 && (
            <select aria-label="Task" value={taskId} onChange={(event) => setTaskId(event.target.value)}>
              <option value="">All tasks</option>
              {tasks.map((id) => (
                <option key={id} value={id}>
                  {state.tasks[id]?.spec.title ?? id}
                </option>
              ))}
            </select>
          )}
          {milestones.length > 0 && (
            <select aria-label="Milestone" value={milestone} onChange={(event) => setMilestone(event.target.value)}>
              <option value="">All milestones</option>
              {milestones.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>
          )}
        </div>
        <span className="gallery-total">{plural(items.length, "item")}</span>
      </div>
      {items.length === 0 ? (
        <EmptyState compact title="Nothing matches these filters." />
      ) : (
        <ArtifactGrid state={state} items={items} onOpen={(item) => setOpen(item.id)} />
      )}
      {open && <Lightbox state={state} items={items} startId={open} onClose={() => setOpen(undefined)} />}
    </div>
  );
}
