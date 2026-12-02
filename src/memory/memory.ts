/**
 * Shared project memory.
 *
 * Plain markdown files under `.octoswarm/memory/` on the integration branch, so memory is
 * human-readable, diffable and versioned with the code. Agents never edit these files
 * directly (that would cause merge conflicts); the orchestrator injects slices into each
 * brief and folds new entries in from HANDOFF.md / BLOCKED.md.
 *
 *   GOAL.md            goal and success criteria (written once)
 *   PLAN.md            current plan, regenerated after every plan revision / task change
 *   decisions.md       append-only decisions log with attribution
 *   facts.md           learned facts and gotchas
 *   questions.md       decisions waiting for the user (dropped once answered or defaulted)
 *   notes.md           caveats, risks and FYIs from workers and the planner
 *   operator.md        human-only actions the run worked around (never blocks it)
 *   progress.md        one line per finished task (the "progress file")
 *   handoffs/<id>.md   full handoff or blocker note per task
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { writeFileAtomic } from "../state/durable.js";
import { join } from "node:path";
import type { DecisionAsk, MemoryKind, MemorySlice, TaskSpec } from "../events/types.js";
import { askLine, classifyLegacy, parseAskItem } from "./asks.js";

export const MEMORY_FILES = {
  goal: "GOAL.md",
  plan: "PLAN.md",
  decision: "decisions.md",
  fact: "facts.md",
  question: "questions.md",
  note: "notes.md",
  operator: "operator.md",
  progress: "progress.md",
} as const;

type AppendKind = "decision" | "fact" | "question" | "note" | "operator" | "progress";

const HEADERS: Record<AppendKind, string> = {
  decision: "# Decisions\n\nAppend-only. Each entry: task, decision and rationale.\n\n",
  fact: "# Facts and gotchas\n\nThings learned about this codebase that future agents should know.\n\n",
  question: "# Needs a decision\n\nQuestions for the user. If nobody answers, the recommended option is used.\n\n",
  note: "# Notes\n\nCaveats, risks and things the next agent should know.\n\n",
  operator: "# Blocked on operator\n\nHuman-only actions (credentials, paid accounts, legal or licence calls) the run worked around. None of them blocks the run.\n\n",
  progress: "# Progress\n\nOne line per finished task, oldest first.\n\n",
};

export interface MemorySnapshot {
  goal: string;
  plan: string;
  decisions: string[];
  facts: string[];
  questions: string[];
  notes: string[];
  progress: string[];
  handoffs: Record<string, string>;
}

export interface MemoryWrite {
  kind: MemoryKind;
  file: string;
  text: string;
  decision?: DecisionAsk;
  defaultFor?: string;
}

function bullets(text: string): string[] {
  return text
    .split("\n")
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim());
}

function readText(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

export class ProjectMemory {
  constructor(readonly dir: string) {}

  private path(name: string): string {
    return join(this.dir, name);
  }

  /** Creates the memory directory and GOAL.md if they do not exist yet. */
  init(goal: string): MemoryWrite | undefined {
    mkdirSync(join(this.dir, "handoffs"), { recursive: true });
    const goalPath = this.path(MEMORY_FILES.goal);
    if (existsSync(goalPath)) return undefined;
    const text = `# Goal\n\n${goal.trim()}\n`;
    writeFileAtomic(goalPath, text);
    return { kind: "goal", file: MEMORY_FILES.goal, text: goal.trim() };
  }

  writePlan(markdown: string): MemoryWrite {
    writeFileAtomic(this.path(MEMORY_FILES.plan), markdown);
    return { kind: "plan", file: MEMORY_FILES.plan, text: markdown };
  }

  append(kind: AppendKind, text: string, source: string, options: { once?: boolean } = {}): MemoryWrite {
    const file = MEMORY_FILES[kind];
    const path = this.path(file);
    if (!existsSync(path)) writeFileSync(path, HEADERS[kind]);
    const line = `[${source}] ${text.replace(/\s*\n\s*/g, " ").trim()}`;
    if (!options.once || !readText(path).split("\n").includes(`- ${line}`)) appendFileSync(path, `- ${line}\n`);
    return { kind, file, text: line };
  }

  /** Records a decision for the user in questions.md; the write carries the structured question. */
  appendDecisionNeeded(ask: DecisionAsk, source: string): MemoryWrite {
    return { ...this.append("question", askLine(ask), source), decision: ask };
  }

  /** Drops answered or defaulted decisions (their exact memory lines) from questions.md. */
  removeQuestions(lines: readonly string[]): void {
    const path = this.path(MEMORY_FILES.question);
    if (lines.length === 0 || !existsSync(path)) return;
    const drop = new Set(lines.map((line) => `- ${line}`));
    const text = readText(path);
    const kept = text.split("\n").filter((line) => !drop.has(line));
    if (kept.length !== text.split("\n").length) writeFileAtomic(path, kept.join("\n"));
  }

  /** Rewrites decisions.md as `lines`, the planner's compacted version of every decision so far. */
  replaceDecisions(lines: readonly string[], source: string): MemoryWrite[] {
    const header = `${HEADERS.decision}Compacted by ${source}; later entries are appended below.\n\n`;
    const entries = lines.map((text) => `[${source}] ${text.replace(/\s*\n\s*/g, " ").trim()}`);
    writeFileAtomic(this.path(MEMORY_FILES.decision), `${header}${entries.map((line) => `- ${line}\n`).join("")}`);
    return entries.map((text) => ({ kind: "decision", file: MEMORY_FILES.decision, text }));
  }

  /** decisions.md's entry count, size and path, for the planner to judge whether to compact it. */
  decisionsSize(): { entries: number; chars: number; path: string } {
    const path = this.path(MEMORY_FILES.decision);
    const text = readText(path);
    return { entries: bullets(text).length, chars: text.length, path };
  }

  writeHandoff(taskId: string, content: string): MemoryWrite {
    const file = join("handoffs", `${taskId}.md`);
    mkdirSync(join(this.dir, "handoffs"), { recursive: true });
    writeFileAtomic(this.path(file), content);
    return { kind: "handoff", file, text: content };
  }

  read(): MemorySnapshot {
    const handoffDir = join(this.dir, "handoffs");
    const handoffs: Record<string, string> = {};
    if (existsSync(handoffDir)) {
      for (const name of readdirSync(handoffDir).sort()) {
        if (name.endsWith(".md")) handoffs[name.slice(0, -3)] = readFileSync(join(handoffDir, name), "utf8");
      }
    }
    return {
      goal: readText(this.path(MEMORY_FILES.goal)),
      plan: readText(this.path(MEMORY_FILES.plan)),
      decisions: bullets(readText(this.path(MEMORY_FILES.decision))),
      facts: bullets(readText(this.path(MEMORY_FILES.fact))),
      questions: bullets(readText(this.path(MEMORY_FILES.question))),
      notes: bullets(readText(this.path(MEMORY_FILES.note))),
      progress: bullets(readText(this.path(MEMORY_FILES.progress))),
      handoffs,
    };
  }
}

export interface ParsedHandoff {
  summary: string;
  decisions: string[];
  facts: string[];
  /** Choices left for the user, each a question with options and a recommended default. */
  decisionsNeeded: DecisionAsk[];
  /** Caveats, risks and FYIs; never shown as questions. */
  notes: string[];
  /** Human-only actions the agent worked around ("Blocked on operator"); they never block. */
  operatorItems: string[];
  nextSteps: string[];
}

type Section = "summary" | "decisions" | "facts" | "decisionsNeeded" | "notes" | "operatorItems" | "legacyQuestions" | "nextSteps";

const SECTION_ALIASES: Record<string, Section> = {
  summary: "summary",
  decisions: "decisions",
  "decisions made": "decisions",
  facts: "facts",
  gotchas: "facts",
  "facts and gotchas": "facts",
  learned: "facts",
  "needs a decision": "decisionsNeeded",
  "needs decision": "decisionsNeeded",
  "decisions needed": "decisionsNeeded",
  "decision needed": "decisionsNeeded",
  notes: "notes",
  caveats: "notes",
  risks: "notes",
  "notes and risks": "notes",
  fyi: "notes",
  "blocked on operator": "operatorItems",
  "operator items": "operatorItems",
  "needs the operator": "operatorItems",
  operator: "operatorItems",
  "open questions": "legacyQuestions",
  questions: "legacyQuestions",
  "next steps": "nextSteps",
};

const BULLET = /^(\s*)(?:[-*]|\d+\.)\s+(.+)$/;
const EMPTY_ITEM = /^(none|n\/a|-|nothing)\.?$/i;

/** Parses the `## Section` structure of HANDOFF.md / BLOCKED.md. Unknown sections are ignored. */
export function parseHandoff(content: string): ParsedHandoff {
  const result: ParsedHandoff = { summary: "", decisions: [], facts: [], decisionsNeeded: [], notes: [], operatorItems: [], nextSteps: [] };
  let section: Section | undefined;
  const summaryLines: string[] = [];
  // A "Needs a decision" item spans its bullet and the indented lines under it.
  let askLines: string[] | undefined;
  const flushAsk = (): void => {
    const parsed = askLines ? parseAskItem(askLines) : undefined;
    askLines = undefined;
    if (!parsed) return;
    if ("decision" in parsed) result.decisionsNeeded.push(parsed.decision);
    else result.notes.push(parsed.note);
  };
  for (const line of content.split("\n")) {
    const heading = /^#{2,3}\s+(.+?)\s*$/.exec(line);
    if (heading) {
      flushAsk();
      section = SECTION_ALIASES[(heading[1] as string).toLowerCase().replace(/[:.]$/, "")];
      continue;
    }
    if (!section) continue;
    if (section === "summary") {
      summaryLines.push(line);
      continue;
    }
    const item = BULLET.exec(line);
    if (section === "decisionsNeeded") {
      if (item && (item[1] as string).length < 2) {
        flushAsk();
        if (!EMPTY_ITEM.test((item[2] as string).trim())) askLines = [line];
      } else if (askLines && line.trim()) {
        askLines.push(line);
      }
      continue;
    }
    const text = item?.[2]?.trim();
    if (!text || EMPTY_ITEM.test(text)) continue;
    if (section === "legacyQuestions") {
      const classified = classifyLegacy(text);
      if ("decision" in classified) result.decisionsNeeded.push(classified.decision);
      else result.notes.push(classified.note);
    } else {
      result[section].push(text);
    }
  }
  flushAsk();
  result.summary = summaryLines.join("\n").trim();
  if (!result.summary) result.summary = content.split("\n").find((line) => line.trim() && !line.startsWith("#"))?.trim() ?? "";
  return result;
}

export interface BriefMemory {
  text: string;
  slices: MemorySlice[];
}

/**
 * Each section's guaranteed share of the brief's memory budget. Space a section does not need goes
 * to the others in REFILL_ORDER, so a long goal or plan can no longer crowd out decisions and facts.
 */
const SHARES = { goal: 0.2, plan: 0.1, dependencies: 0.25, facts: 0.1, decisions: 0.15, notes: 0.05, questions: 0.05, others: 0.05 } as const;
type SectionId = keyof typeof SHARES;
const REFILL_ORDER: SectionId[] = ["dependencies", "decisions", "goal", "facts", "plan", "questions", "notes", "others"];
/** Of a list section's space, the most recent entries always get this part; relevance to the task fills the rest. */
const LATEST_SHARE = 0.4;
/** Room kept for the "(N entries not shown)" line of a list that does not fit. */
const OMITTED_LINE = 70;

interface Fitted {
  body: string;
  /** Set when the section was cut: its full size. */
  fullChars?: number;
  /** List entries left out. */
  omitted?: number;
}

interface BriefSection {
  id: SectionId;
  heading: string;
  source: string;
  kind: MemoryKind;
  /** Characters the section needs to be shown in full. */
  size: number;
  fit(chars: number): Fitted;
}

function clipText(text: string, chars: number): Fitted {
  if (text.length <= chars) return { body: text };
  const marker = (cut: number): string => `\n[... ${cut} more chars not shown: the brief's memory budget is full]`;
  const keep = chars - marker(text.length).length;
  if (keep < 200) return { body: "", fullChars: text.length };
  let body = text.slice(0, keep);
  const lineEnd = body.lastIndexOf("\n");
  if (lineEnd > keep * 0.7) body = body.slice(0, lineEnd);
  return { body: `${body}${marker(text.length - body.length)}`, fullChars: text.length };
}

/** The latest entries, then the ones most related to the task, then older ones while they fit; in file order. */
function pickEntries(items: readonly string[], chars: number, score: (item: string) => number): Fitted {
  const lines = items.map((item) => `- ${item}`);
  const full = lines.join("\n");
  if (full.length <= chars) return { body: full };
  const room = chars - OMITTED_LINE;
  const picked = new Set<number>();
  let used = 0;
  const take = (index: number, limit: number): boolean => {
    const cost = (lines[index] as string).length + 1;
    if (picked.has(index) || used + cost > limit) return false;
    picked.add(index);
    used += cost;
    return true;
  };
  for (let i = lines.length - 1; i >= 0 && take(i, room * LATEST_SHARE); i--);
  const related = lines
    .map((_, index) => ({ index, score: score(items[index] as string) }))
    .filter((entry) => entry.score > 0 && !picked.has(entry.index))
    .sort((a, b) => b.score - a.score || b.index - a.index);
  for (const { index } of related) take(index, room);
  for (let i = lines.length - 1; i >= 0; i--) take(i, room);
  const omitted = items.length - picked.size;
  const kept = [...picked].sort((a, b) => a - b).map((index) => lines[index] as string);
  if (kept.length === 0) return { body: "", fullChars: full.length, omitted };
  return { body: [...kept, `- (${omitted} older or less related ${omitted === 1 ? "entry" : "entries"} not shown)`].join("\n"), fullChars: full.length, omitted };
}

const STOPWORDS = new Set(["that", "this", "with", "from", "into", "each", "when", "must", "should", "will", "have", "they", "them", "their", "then", "than", "only", "also", "make", "sure", "done", "task", "tasks", "work", "worker", "after", "before", "every", "where", "which", "while", "does", "uses", "used"]);

function keywords(text: string): Set<string> {
  return new Set((text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{3,}/g) ?? []).filter((word) => !STOPWORDS.has(word)));
}

/**
 * How related a memory entry (`[source] text`) is to the task: written by the task itself or a
 * dependency, a planner decision (they direct every worker), naming the task, sharing words with it.
 */
function relevance(task: TaskSpec | undefined): (item: string) => number {
  const related = new Set(task ? [task.id, ...task.dependsOn] : []);
  const words = task ? keywords([task.title, task.objective, task.notes ?? "", ...task.ownedPaths, ...task.definitionOfDone].join(" ")) : new Set<string>();
  return (item) => {
    const source = /^\[([^\]]+)\]/.exec(item)?.[1];
    let score = 0;
    if (source && related.has(source)) score += 3;
    if (source && /^plan r\d+$/.test(source)) score += 2;
    if (task && item.includes(task.id)) score += 2;
    let overlap = 0;
    for (const word of keywords(item)) if (words.has(word)) overlap++;
    return score + Math.min(overlap, 6) * 0.5;
  };
}

function firstParagraph(markdown: string, maxChars: number): string {
  const summary = parseHandoff(markdown).summary || markdown;
  return summary.length > maxChars ? `${summary.slice(0, maxChars)}...` : summary;
}

export interface SelectMemoryOptions {
  /** The plan as briefs should show it (see `briefPlan`); defaults to PLAN.md. */
  plan?: string;
}

/**
 * Picks the memory to inject into a brief, within a character budget (a context size, not a
 * spending cap). Sections: goal, plan, full handoffs of direct dependencies, facts, decisions,
 * notes, decisions waiting for the user, and one-paragraph summaries of other handoffs. Each has a
 * guaranteed share (SHARES); list sections keep their latest entries and those most related to
 * the task. Every slice is recorded, with its full size when it was cut, so the UI can show
 * exactly what each agent was given and what it missed.
 */
export function selectMemory(snapshot: MemorySnapshot, task: TaskSpec | undefined, budgetChars: number, options: SelectMemoryOptions = {}): BriefMemory {
  const score = relevance(task);
  const text = (id: SectionId, heading: string, source: string, kind: MemoryKind, body: string): BriefSection => {
    const trimmed = body.trim();
    return { id, heading, source, kind, size: trimmed.length, fit: (chars) => clipText(trimmed, chars) };
  };
  const list = (id: SectionId, heading: string, source: string, kind: MemoryKind, items: readonly string[]): BriefSection => ({
    id,
    heading,
    source,
    kind,
    size: items.map((item) => `- ${item}`).join("\n").length,
    fit: (chars) => pickEntries(items, chars, score),
  });
  const deps = [...new Set(task?.dependsOn ?? [])].filter((dep) => snapshot.handoffs[dep]);
  const others = Object.entries(snapshot.handoffs).filter(([id]) => !deps.includes(id) && id !== task?.id);
  const sections = [
    text("goal", "Goal", MEMORY_FILES.goal, "goal", snapshot.goal.replace(/^# Goal\s*/, "")),
    text("plan", "Current plan", MEMORY_FILES.plan, "plan", (options.plan ?? snapshot.plan).replace(/^# Plan\s*/, "")),
    ...deps.map((dep) => text("dependencies", `Handoff from dependency ${dep}`, `handoffs/${dep}.md`, "handoff", snapshot.handoffs[dep] as string)),
    list("facts", "Facts and gotchas", MEMORY_FILES.fact, "fact", snapshot.facts),
    list("decisions", "Decisions", MEMORY_FILES.decision, "decision", snapshot.decisions),
    list("notes", "Notes", MEMORY_FILES.note, "note", snapshot.notes),
    list("questions", "Waiting for the user's decision", MEMORY_FILES.question, "question", snapshot.questions),
    list("others", "Other finished work (summaries)", "handoffs/*", "handoff", others.map(([id, content]) => `${id}: ${firstParagraph(content, 300).replace(/\n+/g, " ")}`)),
  ].filter((section) => section.size > 0);

  const sharers = (id: SectionId): number => sections.filter((section) => section.id === id).length;
  const allotted = sections.map((section) => Math.min(section.size, Math.floor((budgetChars * SHARES[section.id]) / sharers(section.id))));
  let spare = budgetChars - allotted.reduce((sum, chars) => sum + chars, 0);
  for (const id of REFILL_ORDER) {
    sections.forEach((section, index) => {
      if (section.id !== id || spare <= 0) return;
      const extra = Math.min(section.size - (allotted[index] as number), spare);
      allotted[index] = (allotted[index] as number) + extra;
      spare -= extra;
    });
  }

  const parts: string[] = [];
  const slices: MemorySlice[] = [];
  sections.forEach((section, index) => {
    const fitted = section.fit(allotted[index] as number);
    slices.push({
      source: section.source,
      kind: section.kind,
      chars: fitted.body.length,
      ...(fitted.fullChars !== undefined ? { fullChars: fitted.fullChars } : {}),
      ...(fitted.omitted ? { omitted: fitted.omitted } : {}),
    });
    if (fitted.body.trim()) parts.push(`### ${section.heading}\n\n${fitted.body.trim()}\n`);
  });
  return { text: parts.join("\n"), slices };
}

/** One line on what a brief's memory left out, when it was cut to fit; undefined when nothing was. */
export function memoryCutSummary(slices: readonly MemorySlice[]): string | undefined {
  const cut = slices.filter((slice) => slice.fullChars !== undefined);
  if (cut.length === 0) return undefined;
  const k = (chars: number): string => (chars >= 1000 ? `${(chars / 1000).toFixed(1)}k` : String(chars));
  return cut
    .map((slice) => `${slice.source} ${k(slice.chars)} of ${k(slice.fullChars as number)} chars${slice.omitted ? ` (${slice.omitted} entries left out)` : ""}`)
    .join("; ");
}
