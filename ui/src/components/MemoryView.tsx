import { useMemo, useState } from "react";
import type { MemoryEntry, RunState } from "../../../src/state/run-state";
import { USER_ID } from "../../../src/events/types";
import { stripProvenance, timeOfDay } from "../lib/format";
import { entryFile, isHandoffFile, isSnapshotFile, memoryFileHint, memoryFileLabel, memoryFileRank } from "../lib/memory";
import { Markdown } from "./Markdown";
import { EmptyState } from "./primitives";

interface MemoryViewProps {
  state: RunState;
  version: string;
  onSelectAgent: (agentId: string) => void;
}

function AgentLink({ state, agentId, onSelect }: { state: RunState; agentId: string; onSelect: (agentId: string) => void }) {
  if (agentId === USER_ID) return <span className="memory-user">You</span>;
  return (
    <button type="button" className="link" onClick={() => onSelect(agentId)}>
      {state.agents[agentId]?.title ?? agentId}
    </button>
  );
}

export function MemoryView({ state, version, onSelectAgent }: MemoryViewProps) {
  const files = useMemo(() => {
    const grouped = new Map<string, MemoryEntry[]>();
    for (const entry of state.memory) {
      const file = entryFile(state, entry);
      const list = grouped.get(file) ?? [];
      list.push(entry);
      grouped.set(file, list);
    }
    return [...grouped.entries()].sort(([a], [b]) => memoryFileRank(a) - memoryFileRank(b) || a.localeCompare(b));
  }, [version]);
  const [selected, setSelected] = useState<string>("PLAN.md");
  const current = files.find(([file]) => file === selected) ?? files[0];

  if (files.length === 0) return <EmptyState title="No memory yet" />;
  const [file, entries] = current ?? ["", []];
  const latest = entries.at(-1);
  const shared = files.filter(([name]) => !isHandoffFile(name));
  const handoffs = files.filter(([name]) => isHandoffFile(name));

  const fileButton = ([name, list]: [string, MemoryEntry[]]) => (
    <button
      key={name}
      type="button"
      className={`memory-file${name === file ? " is-active" : ""}`}
      aria-current={name === file ? "true" : undefined}
      title={name}
      onClick={() => setSelected(name)}
    >
      <span className="memory-file-name">{memoryFileLabel(name)}</span>
      {!isSnapshotFile(name) && <span className="memory-file-count">{list.length}</span>}
    </button>
  );

  return (
    <div className="memory-view">
      <nav className="memory-files" aria-label="Memory files">
        {shared.map(fileButton)}
        {handoffs.length > 0 && (
          <>
            <div className="nav-heading">Handoff notes</div>
            {handoffs.map(fileButton)}
          </>
        )}
      </nav>
      <section className="memory-content">
        <header className="memory-head">
          <h2>{isHandoffFile(file) ? `Handoff note: ${memoryFileLabel(file)}` : memoryFileLabel(file)}</h2>
          <p>{memoryFileHint(file)}</p>
        </header>
        {isSnapshotFile(file) ? (
          latest && (
            <article className="memory-doc">
              <p className="memory-byline">
                {entries.length > 1 ? `Version ${entries.length}, written by ` : "Written by "}
                <AgentLink state={state} agentId={latest.agentId} onSelect={onSelectAgent} /> at {timeOfDay(latest.ts)}
              </p>
              <Markdown text={latest.text.replace(/^#\s+[^\n]*\n+/, "")} />
            </article>
          )
        ) : (
          <ol className="memory-entries">
            {entries.map((entry) => (
              <li key={entry.seq}>
                <p className="memory-entry-text">{stripProvenance(entry.text)}</p>
                <p className="memory-byline">
                  <AgentLink state={state} agentId={entry.agentId} onSelect={onSelectAgent} />
                  <time>{timeOfDay(entry.ts)}</time>
                </p>
              </li>
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}
