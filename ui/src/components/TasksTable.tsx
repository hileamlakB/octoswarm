import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { RunState } from "../../../src/state/run-state";
import { formatCost, formatDuration, relativeTime, statusLabel } from "../lib/format";
import {
  durationOf,
  filterCounts,
  filterRows,
  groupRows,
  sortRows,
  taskRows,
  TASK_FILTER_LABELS,
  TASK_FILTERS,
  type TaskFilter,
  type TaskGroupBy,
  type TaskRow,
  type TaskRowGroup,
  type TaskSort,
  type TaskSortKey,
} from "../lib/tasksTable";
import { EmptyState, StatusDot } from "./primitives";
import { StatusMix } from "./GroupBoard";

/** Matches `.tasks-row` in styles.css; group headers are as tall. */
const ROW_HEIGHT = 30;
const OVERSCAN = 16;

const COLUMNS: { key: TaskSortKey; label: string; className: string; numeric?: boolean; title?: string }[] = [
  { key: "status", label: "", className: "col-status", title: "Status" },
  { key: "title", label: "Task", className: "col-task" },
  { key: "area", label: "Area", className: "col-area" },
  { key: "attempts", label: "Tries", className: "col-attempts", numeric: true, title: "Attempts" },
  { key: "agent", label: "Agent", className: "col-agent" },
  { key: "duration", label: "Time", className: "col-duration", numeric: true },
  { key: "cost", label: "Cost", className: "col-cost", numeric: true },
  { key: "deps", label: "Deps", className: "col-deps", numeric: true, title: "Dependencies: open of all" },
  { key: "merge", label: "Merge", className: "col-merge", title: "Not merged, in the merge queue, in an integration check, or on the base branch" },
  { key: "updated", label: "Updated", className: "col-updated", numeric: true },
];

type Line = { group: TaskRowGroup; open: boolean; row?: undefined } | { row: TaskRow; group?: undefined };

interface TasksTableProps {
  state: RunState;
  version: string;
  nowMs: number;
  groupBy: TaskGroupBy;
  sort: TaskSort;
  onSort: (sort: TaskSort) => void;
  filters: ReadonlySet<TaskFilter>;
  onFilters: (filters: Set<TaskFilter>) => void;
  selectedTaskId?: string;
  onSelectTask: (taskId: string) => void;
  /** The Table / Graph switch. */
  layoutSwitch?: ReactNode;
}

function useScrollWindow(): { ref: React.RefObject<HTMLDivElement | null>; top: number; height: number } {
  const ref = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ top: 0, height: 900 });
  useEffect(() => {
    const element = ref.current;
    if (!element) return undefined;
    let frame = 0;
    const measure = (): void => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => setView({ top: element.scrollTop, height: element.clientHeight }));
    };
    measure();
    element.addEventListener("scroll", measure, { passive: true });
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      cancelAnimationFrame(frame);
      element.removeEventListener("scroll", measure);
      observer.disconnect();
    };
  }, []);
  return { ref, ...view };
}

/** "gpt-5.5-codex" from "openai/gpt-5.5-codex". */
function shortModel(model: string): string {
  return model.split("/").at(-1)!;
}

function activate(handler: () => void): (event: KeyboardEvent) => void {
  return (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      handler();
    }
  };
}

export function TasksTable({ state, version, nowMs, groupBy, sort, onSort, filters, onFilters, selectedTaskId, onSelectTask, layoutSwitch }: TasksTableProps) {
  const [search, setSearch] = useState("");
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  useEffect(() => setToggled(new Map()), [groupBy]);
  // Time-based sorts and columns move with the clock; recompute rows on each event, not each tick.
  const rows = useMemo(() => taskRows(state, nowMs), [version]);
  const counts = useMemo(() => filterCounts(rows), [rows]);
  const shown = useMemo(() => sortRows(filterRows(rows, filters, search), sort, nowMs), [rows, filters, search, sort]);
  const groups = useMemo(() => (groupBy === "none" ? undefined : groupRows(state, shown, groupBy)), [shown, groupBy]);
  const narrowed = filters.size > 0 || search.trim() !== "";
  const isOpen = (group: TaskRowGroup): boolean => toggled.get(group.id) ?? (narrowed || group.openByDefault);
  const lines: Line[] = useMemo(() => {
    if (!groups) return shown.map((row) => ({ row }));
    const list: Line[] = [];
    for (const group of groups) {
      const open = isOpen(group);
      list.push({ group, open });
      if (open) for (const row of group.rows) list.push({ row });
    }
    return list;
  }, [groups, shown, toggled, narrowed]);
  const scroll = useScrollWindow();
  useEffect(() => {
    if (scroll.ref.current) scroll.ref.current.scrollTop = 0;
  }, [groupBy, filters, search, sort]);

  if (state.taskOrder.length === 0) return <EmptyState title="No tasks yet" />;
  const first = Math.max(0, Math.floor(scroll.top / ROW_HEIGHT) - 1 - OVERSCAN);
  const last = Math.min(lines.length, Math.ceil((scroll.top + scroll.height) / ROW_HEIGHT) + OVERSCAN);
  const toggleFilter = (filter: TaskFilter): void => {
    const next = new Set(filters);
    if (next.has(filter)) next.delete(filter);
    else next.add(filter);
    onFilters(next);
  };
  const sortBy = (key: TaskSortKey): void => onSort(sort.key === key ? { key, desc: !sort.desc } : { key, desc: key === "cost" || key === "duration" || key === "updated" || key === "attempts" });
  const toggleGroup = (group: TaskRowGroup): void => setToggled((current) => new Map(current).set(group.id, !isOpen(group)));

  return (
    <div className="tasks-view">
      <div className="tasks-bar">
        <div className="tasks-chips" role="group" aria-label="Filter tasks">
          {TASK_FILTERS.map((filter) => (
            <button key={filter} type="button" className={`chip is-${filter}${filters.has(filter) ? " is-on" : ""}`} aria-pressed={filters.has(filter)} onClick={() => toggleFilter(filter)} disabled={counts[filter] === 0 && !filters.has(filter)}>
              <span className="chip-dot" aria-hidden="true" />
              {TASK_FILTER_LABELS[filter]}
              <span className="chip-count">{counts[filter].toLocaleString()}</span>
            </button>
          ))}
        </div>
        <input className="tasks-search" type="search" placeholder="Search tasks" value={search} onChange={(event) => setSearch(event.target.value)} aria-label="Search tasks" />
        <span className="tasks-total">{narrowed ? `${shown.length.toLocaleString()} of ${rows.length.toLocaleString()}` : rows.length.toLocaleString()}</span>
        {layoutSwitch}
      </div>
      <div className="tasks-table" ref={scroll.ref} role="table" aria-rowcount={lines.length} aria-label="Tasks">
        <div className="tasks-row tasks-head" role="row">
          {COLUMNS.map((column) => {
            const active = sort.key === column.key;
            return (
              <button
                key={column.key}
                type="button"
                role="columnheader"
                className={`tasks-cell ${column.className}${column.numeric ? " is-num" : ""}${active ? " is-sorted" : ""}`}
                aria-sort={active ? (sort.desc ? "descending" : "ascending") : "none"}
                title={column.title ?? `Sort by ${column.label.toLowerCase()}`}
                onClick={() => sortBy(column.key)}
              >
                {column.label}
                {active && <span className="sort-mark" aria-hidden="true">{sort.desc ? "\u2193" : "\u2191"}</span>}
              </button>
            );
          })}
        </div>
        {lines.length === 0 && <div className="tasks-empty">No matching tasks</div>}
        {first > 0 && <div aria-hidden="true" style={{ height: first * ROW_HEIGHT }} />}
        {lines.slice(first, last).map((line) => {
          if (line.group) {
            const { group, open } = line;
            return (
              <div key={`g:${group.id}`} className={`tasks-row tasks-group${open ? " is-open" : ""}`} role="row" tabIndex={0} aria-expanded={open} onClick={() => toggleGroup(group)} onKeyDown={activate(() => toggleGroup(group))}>
                <span className="group-chevron" aria-hidden="true" />
                <span className="tasks-group-label">{group.label}</span>
                {group.detail && <span className="tasks-group-detail">{group.detail}</span>}
                <span className="tasks-group-count">{group.rows.length.toLocaleString()}</span>
                <StatusMix counts={group.counts} />
              </div>
            );
          }
          const { row } = line;
          const duration = durationOf(row, nowMs);
          return (
            <div
              key={row.id}
              className={`tasks-row${row.id === selectedTaskId ? " is-selected" : ""}`}
              role="row"
              tabIndex={0}
              aria-selected={row.id === selectedTaskId}
              onClick={() => onSelectTask(row.id)}
              onKeyDown={activate(() => onSelectTask(row.id))}
            >
              <span className="tasks-cell col-status" role="cell">
                <StatusDot status={row.display} label={statusLabel(row.status)} live={row.display === "running"} />
              </span>
              <span className="tasks-cell col-task" role="cell" title={`${row.title}\n${row.id}`}>
                <span className="tasks-title">{row.title}</span>
                <span className="tasks-id">{row.id}</span>
              </span>
              <span className="tasks-cell col-area" role="cell">
                {row.area.label}
              </span>
              <span className="tasks-cell col-attempts is-num" role="cell">
                {row.attempts > 1 ? row.attempts : ""}
              </span>
              <span className="tasks-cell col-agent" role="cell" title={[row.stateTitle, row.agentId, row.model].filter(Boolean).join("\n") || undefined}>
                <span className={`tasks-state is-${row.display}`}>{row.state}</span>
                {row.model && <span className="tasks-agent">{shortModel(row.model)}</span>}
              </span>
              <span className="tasks-cell col-duration is-num" role="cell">
                {duration > 0 ? formatDuration(duration) : ""}
              </span>
              <span className="tasks-cell col-cost is-num" role="cell">
                {row.costUsd > 0 ? formatCost(row.costUsd) : ""}
              </span>
              <span className={`tasks-cell col-deps is-num${row.openDeps.length > 0 ? " is-open" : ""}`} role="cell" title={row.openDeps.length > 0 ? `Waits on ${row.openDeps.join(", ")}` : undefined}>
                {row.deps === 0 ? "" : row.openDeps.length > 0 ? `${row.openDeps.length}/${row.deps}` : row.deps}
              </span>
              <span className={`tasks-cell col-merge is-${row.merge.kind}${row.merge.result ? ` is-${row.merge.result}` : ""}`} role="cell" title={row.merge.title}>
                {row.merge.label}
              </span>
              <span className="tasks-cell col-updated is-num" role="cell" title={row.updatedAt}>
                {relativeTime(row.updatedAt, nowMs).replace(" ago", "")}
              </span>
            </div>
          );
        })}
        {last < lines.length && <div aria-hidden="true" style={{ height: (lines.length - last) * ROW_HEIGHT }} />}
      </div>
    </div>
  );
}
