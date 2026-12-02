import { Fragment, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { LogLevel, LogLine } from "../../../src/projects/log-lines";
import { timeOfDay } from "../lib/format";
import type { LogTarget } from "../lib/router";
import { useLog } from "../lib/useLog";
import { EmptyState } from "./primitives";

const GROUPS: { id: string; label: string; levels: LogLevel[] }[] = [
  { id: "messages", label: "Messages", levels: ["message", "user"] },
  { id: "tools", label: "Tools", levels: ["tool", "result"] },
  { id: "status", label: "Status", levels: ["status"] },
  { id: "problems", label: "Errors", levels: ["warn", "error"] },
  { id: "debug", label: "Debug", levels: ["debug"] },
];

const LEVEL_TAG: Record<LogLevel, string> = { message: "msg", user: "user", tool: "tool", result: "out", status: "info", warn: "warn", error: "err", debug: "dbg" };

const RENDER_LIMIT = 1500;

function highlight(text: string, query: string): ReactNode {
  if (!query) return text;
  const lower = text.toLowerCase();
  const parts: ReactNode[] = [];
  let index = 0;
  let found = lower.indexOf(query, index);
  while (found !== -1 && parts.length < 200) {
    parts.push(text.slice(index, found), <mark key={found}>{text.slice(found, found + query.length)}</mark>);
    index = found + query.length;
    found = lower.indexOf(query, index);
  }
  parts.push(text.slice(index));
  return parts.map((part, i) => <Fragment key={i}>{part}</Fragment>);
}

interface LogViewProps {
  target: LogTarget;
  /** Overrides where a run's events come from (the single-repository tracker). */
  eventsUrl?: string;
  /** Narrow columns, for the agent panel. */
  compact?: boolean;
}

/** A live, filterable log: toolbar (filter, line types, time, follow) over monospace lines. */
export function LogView({ target, eventsUrl, compact }: LogViewProps) {
  const log = useLog(target, eventsUrl);
  const [query, setQuery] = useState("");
  const [hidden, setHidden] = useState<Set<string>>(() => new Set(["debug"]));
  const [timestamps, setTimestamps] = useState(true);
  const [following, setFollowing] = useState(true);
  const body = useRef<HTMLDivElement>(null);
  const showSource = !target.agent;

  const hiddenLevels = useMemo(() => new Set(GROUPS.filter((group) => hidden.has(group.id)).flatMap((group) => group.levels)), [hidden]);
  const needle = query.trim().toLowerCase();
  const filtered = useMemo(
    () => log.lines.filter((line) => !hiddenLevels.has(line.level) && (!needle || line.text.toLowerCase().includes(needle) || line.source.toLowerCase().includes(needle))),
    [log.version, hiddenLevels, needle],
  );
  const shown = filtered.length > RENDER_LIMIT ? filtered.slice(-RENDER_LIMIT) : filtered;

  useLayoutEffect(() => {
    if (following && body.current) body.current.scrollTop = body.current.scrollHeight;
  }, [shown, following]);

  const onScroll = (): void => {
    const element = body.current;
    if (!element) return;
    const atBottom = element.scrollHeight - element.scrollTop - element.clientHeight < 24;
    if (!atBottom && following) setFollowing(false);
    if (atBottom && !following) setFollowing(true);
  };

  const toggleGroup = (id: string): void => {
    const next = new Set(hidden);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setHidden(next);
  };

  return (
    <section className={`log-pane${compact ? " is-compact" : ""}`} aria-label="Live log">
      <header className="log-head">
        <div className="log-toolbar">
          <input className="search-input log-search" type="search" placeholder="Filter" aria-label="Filter lines" value={query} onChange={(event) => setQuery(event.target.value)} />
          <div className="filter-group" role="group" aria-label="Line types">
            {GROUPS.map((group) => (
              <button key={group.id} type="button" className={`filter-chip level-chip level-${group.levels[0]}${hidden.has(group.id) ? "" : " is-on"}`} aria-pressed={!hidden.has(group.id)} onClick={() => toggleGroup(group.id)}>
                {group.label}
              </button>
            ))}
          </div>
          <button type="button" className={`filter-chip${timestamps ? " is-on" : ""}`} aria-pressed={timestamps} onClick={() => setTimestamps(!timestamps)}>
            Time
          </button>
          <span className="log-count">
            {filtered.length === log.lines.length ? log.lines.length.toLocaleString() : `${filtered.length.toLocaleString()} / ${log.lines.length.toLocaleString()}`}
          </span>
          <button type="button" className={`toolbar-button follow-button${following ? " is-on" : ""}`} aria-pressed={following} onClick={() => setFollowing(!following)} title={following ? "Pause" : "Follow"}>
            <span className={following ? "live-dot" : "paused-dot"} aria-hidden="true" />
            {following ? "Following" : "Paused"}
          </button>
        </div>
      </header>
      <div className="log-body-wrap">
        <div className={`log-body${timestamps ? "" : " no-time"}${showSource ? "" : " no-source"}`} ref={body} onScroll={onScroll} role="log" aria-live="off">
          {log.error && <div className="log-notice">{log.error}</div>}
          {!log.ready && log.lines.length === 0 ? (
            <EmptyState title={"Loading\u2026"} compact />
          ) : log.lines.length === 0 ? (
            <EmptyState title="No lines yet" compact />
          ) : shown.length === 0 ? (
            <EmptyState title="No matches" compact />
          ) : (
            <>
              {filtered.length > shown.length && <div className="log-notice">Showing the last {RENDER_LIMIT.toLocaleString()} lines</div>}
              {shown.map((line) => (
                <LogRow key={line.key} line={line} query={needle} />
              ))}
            </>
          )}
        </div>
        {!following && (
          <button type="button" className="jump-button" onClick={() => setFollowing(true)}>
            Jump to bottom
          </button>
        )}
      </div>
    </section>
  );
}

function LogRow({ line, query }: { line: LogLine; query: string }) {
  return (
    <div className={`log-line level-${line.level}`}>
      <span className="log-time">{line.ts ? timeOfDay(line.ts) : ""}</span>
      <span className="log-source" title={line.source}>
        {line.source}
      </span>
      <span className="log-level">{LEVEL_TAG[line.level]}</span>
      <span className="log-text">{highlight(line.text, query)}</span>
    </div>
  );
}
