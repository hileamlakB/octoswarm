/**
 * Resolving the `to` of a send into one identity.
 *
 * Agents know each other by task more often than by agent id, so `to` may be an agent id, a task
 * id (`task:<id>` also works), a task title, or an alias. A task resolves to the agent working on
 * it now, or its latest attempt when none is running. A name that matches nothing, or more than
 * one identity, is refused with the close matches, so the sender can retry instead of broadcasting.
 */
import { ORCHESTRATOR_ID } from "../events/types.js";
import type { CoordinationResolution } from "../events/types.js";

export const BROADCAST = "all";
const BROADCAST_ALIASES = new Set([BROADCAST, "everyone", "everybody", "*"]);
const ORCHESTRATOR_ALIASES = new Set([ORCHESTRATOR_ID, "planner", "lead", "coordinator"]);
const PARENT_ALIASES = new Set(["parent", "spawner"]);
/** Agents cannot reach the user by mail: a question for them goes to whoever answers in their place. */
const USER_ALIASES = new Set(["user", "human", "operator"]);
const MAX_SUGGESTIONS = 5;
const MAX_LISTED = 12;

/** An agent that can receive mail, oldest first. */
export interface DirectoryEntry {
  agentId: string;
  taskId?: string;
  /** The task's title. */
  title?: string;
  /** The agent that spawned this one (managed agents). */
  parentId?: string;
  /** Registered with the coordinator right now. */
  live: boolean;
}

export type Resolved =
  | { kind: "broadcast" }
  | { kind: "orchestrator"; via?: CoordinationResolution }
  | { kind: "direct"; agentId: string; via: CoordinationResolution; taskId?: string };

export class RecipientError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "invalid",
    readonly candidates: string[],
  ) {
    super(message);
  }
}

/** Lowercase, with every run of non-alphanumerics folded to one `-`. */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** Resolves `to` against the directory, for `from`. Throws RecipientError when it cannot. */
export function resolveRecipient(rawTo: string, from: string, directory: readonly DirectoryEntry[], knownAgents: ReadonlySet<string>): Resolved {
  const raw = rawTo.trim().replace(/^@/, "");
  if (!raw) throw new RecipientError("to is required", "invalid", []);
  const lower = raw.toLowerCase();
  if (BROADCAST_ALIASES.has(lower)) return { kind: "broadcast" };
  if (raw === ORCHESTRATOR_ID) return { kind: "orchestrator" };
  if (ORCHESTRATOR_ALIASES.has(lower)) return { kind: "orchestrator", via: "alias" };

  if (knownAgents.has(raw) || directory.some((entry) => entry.agentId === raw)) return { kind: "direct", agentId: raw, via: "agent" };

  if (PARENT_ALIASES.has(lower)) {
    const parentId = directory.find((entry) => entry.agentId === from)?.parentId;
    if (!parentId) throw new RecipientError(`"${raw}": you were not spawned by another agent; use "${ORCHESTRATOR_ID}" for the planner`, "not_found", []);
    return { kind: "direct", agentId: parentId, via: "alias" };
  }

  const byTask = groupByTask(directory);
  const taskName = lower.startsWith("task:") ? raw.slice(5).trim() : raw;
  const exactTask = byTask.get(taskName);
  if (exactTask) return taskTarget(taskName, exactTask, "task");

  if (USER_ALIASES.has(lower)) {
    const parentId = directory.find((entry) => entry.agentId === from)?.parentId;
    return parentId ? { kind: "direct", agentId: parentId, via: "alias" } : { kind: "orchestrator", via: "alias" };
  }

  const key = slug(taskName);
  if (key) {
    const agentMatches = unique(directory.filter((entry) => slug(entry.agentId) === key).map((entry) => entry.agentId));
    if (agentMatches.length === 1) return { kind: "direct", agentId: agentMatches[0]!, via: "agent" };
    const taskMatches = [...byTask.entries()].filter(([taskId]) => slug(taskId) === key);
    if (taskMatches.length === 1) return taskTarget(taskMatches[0]![0], taskMatches[0]![1], "task");
    const titleMatches = [...byTask.entries()].filter(([, entries]) => entries.some((entry) => entry.title && slug(entry.title) === key));
    if (titleMatches.length === 1) return taskTarget(titleMatches[0]![0], titleMatches[0]![1], "title");
    const ambiguous = unique([...agentMatches, ...taskMatches.map(([taskId]) => taskId), ...titleMatches.map(([taskId]) => taskId)]);
    if (ambiguous.length > 1) {
      throw new RecipientError(`"${raw}" matches more than one recipient: ${ambiguous.map((id) => describe(id, byTask, directory)).join(", ")}. Send to one of them by id.`, "not_found", ambiguous);
    }
  }

  const suggestions = closeMatches(raw, directory, byTask);
  const live = closestFirst(raw, directory.filter((entry) => entry.live && entry.agentId !== from));
  const listed = live.slice(0, MAX_LISTED).map((entry) => (entry.taskId ? `${entry.taskId} (${entry.agentId})` : entry.agentId));
  const more = live.length > listed.length ? ` and ${live.length - listed.length} more` : "";
  const parts = [`unknown recipient "${raw}".`];
  if (suggestions.length > 0) parts.push(`Did you mean ${suggestions.map((id) => `"${id}"`).join(", ")}?`);
  parts.push(`Address an agent id, a task id or title (reaches the agent working on it), "${ORCHESTRATOR_ID}" (the planner) or "${BROADCAST}".`);
  if (listed.length > 0) parts.push(`Running now: ${listed.join(", ")}${more}.`);
  parts.push("Retry with one of these rather than broadcasting.");
  throw new RecipientError(parts.join(" "), "not_found", suggestions);
}

function groupByTask(directory: readonly DirectoryEntry[]): Map<string, DirectoryEntry[]> {
  const byTask = new Map<string, DirectoryEntry[]>();
  for (const entry of directory) {
    if (!entry.taskId) continue;
    const list = byTask.get(entry.taskId);
    if (list) list.push(entry);
    else byTask.set(entry.taskId, [entry]);
  }
  return byTask;
}

/** The task's live agent (the newest, if several run), else its latest attempt. */
function taskTarget(taskId: string, entries: readonly DirectoryEntry[], via: CoordinationResolution): Resolved {
  const live = entries.filter((entry) => entry.live);
  const chosen = live.at(-1) ?? entries.at(-1)!;
  return { kind: "direct", agentId: chosen.agentId, via, taskId };
}

function describe(id: string, byTask: Map<string, DirectoryEntry[]>, directory: readonly DirectoryEntry[]): string {
  const task = byTask.get(id);
  if (task) return `task "${id}"${task[0]?.title ? ` (${task[0].title})` : ""}`;
  const entry = directory.find((item) => item.agentId === id);
  return entry?.taskId ? `agent "${id}" (task ${entry.taskId})` : `agent "${id}"`;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

/** How far `name` is from what was asked for: 0 when one contains the other, infinite when unrelated. */
function nameScore(key: string, words: readonly string[], name: string): number {
  const other = slug(name);
  if (!other) return Number.POSITIVE_INFINITY;
  if (other.includes(key) || key.includes(other)) return 0;
  const limit = Math.max(3, Math.floor(key.length / 3));
  const distance = levenshtein(key, other, limit);
  if (distance <= limit) return distance;
  const otherWords = other.split("-");
  const shared = words.filter((word) => otherWords.some((candidate) => similarWords(word, candidate))).length;
  return shared > 0 ? 10 - shared : Number.POSITIVE_INFINITY;
}

/** The same word, or one cut short or misspelt near its end: `accept` and `acceptance`, `engin` and `engine`. */
function similarWords(a: string, b: string): boolean {
  if (a === b) return true;
  const shorter = Math.min(a.length, b.length);
  if (shorter < 3) return false;
  let prefix = 0;
  while (prefix < shorter && a[prefix] === b[prefix]) prefix++;
  return prefix >= Math.min(4, shorter);
}

function queryWords(key: string): string[] {
  return key.split("-").filter((word) => word.length > 2);
}

/** Task ids and agent ids nearest to `raw`, by shared words and edit distance, live ones first. */
export function closeMatches(raw: string, directory: readonly DirectoryEntry[], byTask = groupByTask(directory)): string[] {
  const key = slug(raw);
  if (!key) return [];
  const words = queryWords(key);
  const live = new Set(directory.filter((entry) => entry.live).map((entry) => entry.taskId ?? entry.agentId));
  const scored: { id: string; score: number }[] = [];
  const consider = (id: string, ...names: (string | undefined)[]): void => {
    const best = Math.min(...names.map((name) => (name ? nameScore(key, words, name) : Number.POSITIVE_INFINITY)));
    if (Number.isFinite(best)) scored.push({ id, score: best - (live.has(id) ? 0.5 : 0) });
  };
  for (const [taskId, entries] of byTask) consider(taskId, taskId, entries[0]?.title);
  for (const entry of directory) if (!entry.taskId) consider(entry.agentId, entry.agentId);
  return scored
    .sort((a, b) => a.score - b.score || a.id.localeCompare(b.id))
    .slice(0, MAX_SUGGESTIONS)
    .map((item) => item.id);
}

/** The entries nearest to `raw` first, then the rest newest first. */
function closestFirst(raw: string, entries: readonly DirectoryEntry[]): DirectoryEntry[] {
  const key = slug(raw);
  const words = queryWords(key);
  const ranked = entries.map((entry, index) => ({
    entry,
    index,
    score: key ? Math.min(...[entry.taskId, entry.agentId, entry.title].map((name) => (name ? nameScore(key, words, name) : Number.POSITIVE_INFINITY))) : Number.POSITIVE_INFINITY,
  }));
  return ranked.sort((a, b) => a.score - b.score || b.index - a.index).map((item) => item.entry);
}

/** Edit distance, giving up (returning limit + 1) once it must exceed `limit`. */
function levenshtein(a: string, b: string, limit: number): number {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const value = Math.min(previous[j]! + 1, current[j - 1]! + 1, previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      current.push(value);
      rowMin = Math.min(rowMin, value);
    }
    if (rowMin > limit) return limit + 1;
    previous = current;
  }
  return previous[b.length]!;
}
