/** Human names and descriptions for the shared memory files, used wherever a file is shown. */
import type { MemoryEntry, RunState } from "../../../src/state/run-state";

const FILES: Record<string, { label: string; hint: string }> = {
  "GOAL.md": { label: "Goal", hint: "What every agent is working toward." },
  "PLAN.md": { label: "Plan", hint: "The current plan. Rewritten whenever the planner revises it." },
  "decisions.md": { label: "Decisions", hint: "Choices made during the run, oldest first." },
  "facts.md": { label: "Facts", hint: "Things agents learned that others should know." },
  "questions.md": { label: "Needs a decision", hint: "Choices left for you. If nobody answers, the recommended option is used." },
  "notes.md": { label: "Notes", hint: "Caveats, risks and FYIs. No answer needed." },
  "progress.md": { label: "Progress", hint: "One line for each finished task." },
};

const ORDER = Object.keys(FILES);

const KIND_HEADING: Record<string, string> = {
  goal: "Goal",
  plan: "Plan",
  decision: "Decisions",
  fact: "Facts",
  question: "Needs a decision",
  note: "Notes",
  handoff: "Handoff notes",
  progress: "Progress",
};

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

export function isHandoffFile(file: string): boolean {
  return /(^|\/)handoffs\//.test(file);
}

/** "handoffs/layout-templates.md" becomes "layout-templates". */
function handoffName(file: string): string {
  return baseName(file).replace(/\.md$/, "");
}

export function memoryFileLabel(file: string): string {
  const known = FILES[baseName(file)];
  if (known) return known.label;
  if (isHandoffFile(file)) return handoffName(file);
  return baseName(file);
}

export function memoryFileHint(file: string): string {
  return FILES[baseName(file)]?.hint ?? (isHandoffFile(file) ? "Note the worker left for whoever picks up next." : "");
}

export function memoryFileRank(file: string): number {
  const index = ORDER.indexOf(baseName(file));
  if (index >= 0) return index;
  return isHandoffFile(file) ? ORDER.length + 1 : ORDER.length;
}

export function memoryKindHeading(kind: string): string {
  return KIND_HEADING[kind] ?? kind;
}

/** Files that are rewritten as a whole, so only the latest version matters. */
export function isSnapshotFile(file: string): boolean {
  const name = baseName(file);
  return name === "GOAL.md" || name === "PLAN.md" || isHandoffFile(file);
}

/** Older runs wrote notes as questions; the run state tells them apart, so show those under Notes. */
export function entryAsNote(state: RunState, entry: MemoryEntry): boolean {
  return entry.kind === "note" || (entry.kind === "question" && state.notes.some((note) => note.seq === entry.seq));
}

export function entryFile(state: RunState, entry: MemoryEntry): string {
  return entryAsNote(state, entry) ? "notes.md" : entry.file;
}

export function entryKind(state: RunState, entry: MemoryEntry): string {
  return entryAsNote(state, entry) ? "note" : entry.kind;
}
