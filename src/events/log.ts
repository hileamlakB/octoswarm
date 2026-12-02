import { closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, renameSync, rmSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { SyncedAppender, writeAll } from "../state/durable.js";
import type { RunEvent, RunEventInput } from "./types.js";
import { logger } from "../log.js";

export type EventListener = (event: RunEvent) => void;
/** Called when an append fails (with the error) and when one succeeds again (with undefined). */
export type FaultListener = (fault: Error | undefined) => void;

/**
 * Append-only JSONL event log. Each append is fsync'd, so a crash or power loss loses at most the
 * event being written. An append that fails (ENOSPC, EIO) is cut back to the last complete record
 * and nothing more is written until that worked, so a torn record never gets a later one glued to
 * it; the log is `faulted` until an append succeeds again. Damage left by older versions or by a
 * crash (torn records mid-file, a torn last line) is repaired when the log is opened for writing,
 * with the original kept beside it; `readEvents` recovers every complete event from such a file.
 */
export class EventLog {
  private seq: number;
  private readonly file: SyncedAppender;
  private readonly listeners = new Set<EventListener>();
  private readonly faultListeners = new Set<FaultListener>();
  private failure?: Error;
  private failedAt?: string;
  private hidden: string[] = [];
  /** `hidden` as they appear inside a JSON string, longest first. */
  private hiddenJson: string[] = [];

  constructor(
    readonly path: string,
    existing: readonly RunEvent[] = [],
  ) {
    this.seq = existing.at(-1)?.seq ?? 0;
    repairEventLog(path);
    this.file = new SyncedAppender(path);
  }

  /** Values never written: each is replaced with [REDACTED] in every event appended from now on. */
  redact(values: Iterable<string>): void {
    this.hidden = [...new Set([...this.hidden, ...[...values].filter(Boolean)])].sort((a, b) => b.length - a.length);
    this.hiddenJson = this.hidden.map((value) => JSON.stringify(value).slice(1, -1));
  }

  /** The values `redact` hides. */
  get secrets(): readonly string[] {
    return this.hidden;
  }

  append(input: RunEventInput): RunEvent {
    let event = { ...input, seq: this.seq + 1, ts: input.ts ?? new Date().toISOString() } as RunEvent;
    let line = JSON.stringify(event);
    if (this.hiddenJson.some((value) => line.includes(value))) {
      event = scrub(event, this.hidden) as RunEvent;
      line = JSON.stringify(event);
    }
    try {
      this.file.append(`${line}\n`);
    } catch (error) {
      const fault = error instanceof Error ? error : new Error(String(error));
      if (!this.failure) logger.error("Could not append to the event log; new work waits until it can", { path: this.path, error: fault.message });
      this.failure = fault;
      this.failedAt ??= new Date().toISOString();
      for (const listener of this.faultListeners) listener(fault);
      throw error;
    }
    this.seq = event.seq;
    if (this.failure) {
      logger.info("The event log is writable again", { path: this.path });
      this.failure = undefined;
      this.failedAt = undefined;
      for (const listener of this.faultListeners) listener(undefined);
    }
    for (const listener of this.listeners) listener(event);
    return event;
  }

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onFault(listener: FaultListener): () => void {
    this.faultListeners.add(listener);
    return () => this.faultListeners.delete(listener);
  }

  /** The last append's error while appends fail; undefined once one succeeds. */
  get fault(): Error | undefined {
    return this.failure;
  }

  /** When appends started failing. */
  get faultSince(): string | undefined {
    return this.failedAt;
  }

  get lastSeq(): number {
    return this.seq;
  }
}

/** `value` with every occurrence of `hidden` (longest first) in its strings, keys included, replaced. */
function scrub(value: unknown, hidden: readonly string[]): unknown {
  if (typeof value === "string") return hidden.reduce((out, secret) => (out.includes(secret) ? out.split(secret).join("[REDACTED]") : out), value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, hidden));
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key, hidden) as string, scrub(item, hidden)]));
  return value;
}

/** A run's events.jsonl exists but no event can be read from it: an error, never "no run". */
export class EventLogUnreadableError extends Error {
  constructor(
    readonly path: string,
    reason: string,
  ) {
    super(`Cannot read the event log ${path}: ${reason}`);
    this.name = "EventLogUnreadableError";
  }
}

/** What was wrong with a log that still yielded its complete events. */
export interface EventLogDamage {
  /** 1-based line numbers of lines that were not one complete event, except a torn last line. */
  lines: number[];
  /** Complete events found glued after a torn record on one of those lines. */
  recovered: number;
  /** Torn lines nothing could be recovered from. */
  dropped: number;
  /** The file did not end with a newline: a torn last record, or one still being written. */
  tornTail: boolean;
}

function isEvent(value: unknown): value is RunEvent {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string" && typeof (value as { seq?: unknown }).seq === "number";
}

/**
 * One line as an event. A line that is not valid JSON may be a torn record (a write cut short by a
 * full disk or a crash) with the next complete event appended right after it on the same line:
 * the longest suffix that parses as an event is that event.
 */
export function parseEventLine(line: string): { event?: RunEvent; recovered: boolean; text?: string } {
  try {
    const value: unknown = JSON.parse(line);
    if (typeof value === "object" && value !== null && !Array.isArray(value)) return { event: value as RunEvent, recovered: false, text: line };
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  for (let at = line.indexOf('{"', 1); at !== -1; at = line.indexOf('{"', at + 1)) {
    try {
      const text = line.slice(at);
      const value: unknown = JSON.parse(text);
      if (isEvent(value)) return { event: value, recovered: true, text };
    } catch {
      // Not the start of the glued event; try the next object start.
    }
  }
  return { recovered: false };
}

/** Every complete event in `text` (and its JSON as written), and what was damaged, if anything. */
export function scanEvents(text: string): { events: RunEvent[]; records: string[]; damage?: EventLogDamage } {
  const events: RunEvent[] = [];
  const records: string[] = [];
  const damage: EventLogDamage = { lines: [], recovered: 0, dropped: 0, tornTail: text.length > 0 && !text.endsWith("\n") };
  const lines = text.split("\n");
  lines.forEach((line, index) => {
    if (!line.trim()) return;
    const { event, recovered, text: record } = parseEventLine(line);
    if (event) {
      events.push(event);
      records.push(record!);
    }
    if (event && !recovered) return;
    if (!event && index === lines.length - 1) return;
    damage.lines.push(index + 1);
    if (recovered) damage.recovered++;
    else damage.dropped++;
  });
  return { events, records, ...(damage.lines.length > 0 || damage.tornTail ? { damage } : {}) };
}

export function parseEvents(text: string, source = "events"): RunEvent[] {
  const { events, damage } = scanEvents(text);
  if (events.length === 0 && damage && damage.lines.length > 0) throw new EventLogUnreadableError(source, "no complete event in it");
  if (damage && damage.lines.length > 0) {
    logger.warn("Event log has torn records; read every complete event around them", { source, events: events.length, tornLines: damage.lines.length, recovered: damage.recovered, dropped: damage.dropped, lines: damage.lines.slice(0, 10).join(",") });
  }
  return events;
}

export function readEvents(path: string): RunEvent[] {
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    throw new EventLogUnreadableError(path, error instanceof Error ? error.message : String(error));
  }
  return parseEvents(text, path);
}

function backupPath(path: string, kind: string): string {
  return join(dirname(path), `${basename(path)}.${kind}-${new Date().toISOString().replace(/[-:.]/g, "")}`);
}

/**
 * Makes the log safe to append to: a torn last line is cut off (its bytes saved beside the log),
 * and torn records mid-file are dropped by writing the complete events to a new file that replaces
 * the log, after the original is hard-linked to a backup. When the rewrite fails (a full disk, say)
 * the mid-file damage stays, which readers tolerate, and only the tail is cut.
 */
export function repairEventLog(path: string): EventLogDamage | undefined {
  if (!existsSync(path) || statSync(path).size === 0) return undefined;
  const text = readFileSync(path, "utf8");
  const { events, records, damage } = scanEvents(text);
  if (!damage) return undefined;
  if (damage.lines.length > 0 && events.length > 0) {
    const temp = join(dirname(path), `.${basename(path)}.${process.pid}.repair`);
    const backup = backupPath(path, "torn");
    try {
      const fd = openSync(temp, "w");
      try {
        writeAll(fd, `${records.join("\n")}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      linkSync(path, backup);
      renameSync(temp, path);
      logger.warn("Repaired torn records in the event log; the original is kept", { path, backup, events: events.length, tornLines: damage.lines.length, recovered: damage.recovered, dropped: damage.dropped, tornTail: damage.tornTail });
      return damage;
    } catch (error) {
      rmSync(temp, { force: true });
      logger.warn("Could not rewrite the event log without its torn records; readers skip them", { path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (damage.tornTail) cutTornTail(path, text);
  return damage;
}

/** Cuts a partial last line left by a crash mid-write; a complete last event only gets its newline. */
function cutTornTail(path: string, text: string): void {
  const start = text.lastIndexOf("\n") + 1;
  const last = text.slice(start);
  const { event, recovered } = parseEventLine(last);
  if (event && !recovered) {
    const fd = openSync(path, "a");
    try {
      writeSync(fd, "\n");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    return;
  }
  const keep = Buffer.byteLength(text.slice(0, start), "utf8");
  const bytes = statSync(path).size - keep;
  const backup = backupPath(path, "torn-tail");
  try {
    writeFileSync(backup, last);
  } catch {
    // The cut bytes are a partial record; losing their copy on a full disk is acceptable.
  }
  logger.warn("Removing a torn final event line", { path, bytes, backup });
  truncateSync(path, keep);
}
