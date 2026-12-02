/**
 * A run's events.jsonl folded once and kept current by applying only the bytes appended since, with
 * where each event starts in the file. The tracker serves the latest state, any earlier state and
 * ranges of events from it without refolding or resending the whole log:
 *
 * - `snapshot()` is the latest state as a `RunSnapshot` (see snapshot.ts);
 * - `snapshotAt(index)` is the state after the first `index` events, folded forward from the
 *   nearest checkpoint (gzipped snapshots taken every `stride` events, made the first time a
 *   replay passes them) or from where the previous seek ended;
 * - `events(from, to)` re-reads just those events from the file.
 *
 * `RunFolds` shares one fold per log between the run views and the projects overview and drops
 * folds nobody asked for in a while.
 */
import { closeSync, existsSync, openSync, readSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { gunzip, gzip } from "node:zlib";
import { parseEventLine } from "../events/log.js";
import type { RunEvent } from "../events/types.js";
import { logger } from "../log.js";
import { applyEvent, createRunState, type RunState } from "./run-state.js";
import { liteSnapshotOf, restoreSnapshot, slimEvent, snapshotOf, trimState, type RunSnapshot } from "./snapshot.js";

const READ_CHUNK = 8 * 1024 * 1024;
/** Checkpoints kept per run; the stride doubles as the log grows past them. */
export const MAX_CHECKPOINTS = 16;
export const MIN_STRIDE = 2_000;
const NEWLINE = 0x0a;
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

class Offsets {
  private data = new Float64Array(1024);
  length = 0;
  push(value: number): void {
    if (this.length === this.data.length) {
      const grown = new Float64Array(this.data.length * 2);
      grown.set(this.data);
      this.data = grown;
    }
    this.data[this.length++] = value;
  }
  at(index: number): number {
    return this.data[index] as number;
  }
}

interface Checkpoint {
  events: number;
  /** Gzipped JSON of the snapshot after `events` events (compressed off the main thread). */
  data: Promise<Buffer>;
}

export class RunFold {
  state: RunState = createRunState();
  /** Events folded so far. */
  count = 0;
  firstTs?: string;
  lastUsed = Date.now();
  /** Bytes read, up to the end of the last complete line. */
  private offset = 0;
  private ino?: number;
  private starts = new Offsets();
  private seqs = new Offsets();
  private checkpoints: Checkpoint[] = [];
  private stride = 0;
  /** The (trimmed) state the latest seek ended at, folded on by the next seek forward. */
  private cursor?: { events: number; state: RunState };
  private latest?: { count: number; json: string };
  private latestLite?: { count: number; json: string };
  private warned = false;

  constructor(readonly file: string) {}

  /** Folds what was appended since the last call; starts over when the log was cut or replaced. */
  refresh(): void {
    if (!existsSync(this.file)) {
      if (this.offset > 0) this.reset();
      return;
    }
    const stat = statSync(this.file);
    if (stat.size < this.offset || (this.ino !== undefined && stat.ino !== this.ino)) this.reset();
    this.ino = stat.ino;
    if (stat.size <= this.offset) return;
    this.offset = this.scan(this.offset, stat.size, (event, start) => {
      this.count++;
      this.firstTs ??= event.ts;
      this.apply(this.state, event);
      this.starts.push(start);
      this.seqs.push(event.seq);
    });
  }

  private reset(): void {
    this.state = createRunState();
    this.count = 0;
    this.firstTs = undefined;
    this.offset = 0;
    this.ino = undefined;
    this.starts = new Offsets();
    this.seqs = new Offsets();
    this.checkpoints = [];
    this.stride = 0;
    this.cursor = undefined;
    this.latest = undefined;
    this.latestLite = undefined;
  }

  private apply(state: RunState, event: RunEvent): void {
    try {
      applyEvent(state, event);
    } catch (error) {
      if (!this.warned) logger.warn("Skipped an event the run state could not fold", { file: this.file, seq: event.seq, error: error instanceof Error ? error.message : String(error) });
      this.warned = true;
    }
  }

  /** Calls `onEvent` for each complete event line in [from, to); returns where the last complete line ended. */
  private scan(from: number, to: number, onEvent: (event: RunEvent, start: number) => void): number {
    const fd = openSync(this.file, "r");
    let lineAt = from;
    try {
      let carry: Buffer | undefined;
      let position = from;
      while (position < to) {
        const length = Math.min(READ_CHUNK, to - position);
        const chunk = Buffer.allocUnsafe(length);
        const read = readSync(fd, chunk, 0, length, position);
        if (read <= 0) break;
        position += read;
        const buffer: Buffer = carry ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
        let lineStart = 0;
        for (let end = buffer.indexOf(NEWLINE, lineStart); end !== -1; end = buffer.indexOf(NEWLINE, lineStart)) {
          if (end > lineStart) {
            const line = buffer.toString("utf8", lineStart, end);
            if (line.trim()) {
              const { event } = parseEventLine(line);
              if (event) onEvent(event, lineAt + lineStart);
            }
          }
          lineStart = end + 1;
        }
        carry = lineStart < buffer.length ? Buffer.from(buffer.subarray(lineStart)) : undefined;
        lineAt += lineStart;
      }
    } finally {
      closeSync(fd);
    }
    return lineAt;
  }

  /** Events [from, to) as recorded. */
  events(from: number, to: number): RunEvent[] {
    const start = Math.max(0, Math.min(from, this.count));
    const end = Math.max(start, Math.min(to, this.count));
    if (start === end) return [];
    const events: RunEvent[] = [];
    this.scan(this.starts.at(start), this.byteOffset(end), (event) => {
      if (events.length < end - start) events.push(event);
    });
    return events;
  }

  /** Events with a seq at or below `seq`: the index right after that event. */
  indexAfterSeq(seq: number): number {
    let low = 0;
    let high = this.seqs.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (this.seqs.at(mid) <= seq) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /** Byte offset where event `index` starts; for `count`, the end of what was read. */
  byteOffset(index: number): number {
    return index < this.count ? this.starts.at(index) : this.offset;
  }

  /** The latest state as snapshot JSON, cached until more events arrive. */
  snapshot(): string {
    if (this.latest?.count === this.count) return this.latest.json;
    const json = JSON.stringify(snapshotOf(this.state, { events: this.count, firstTs: this.firstTs }));
    this.latest = { count: this.count, json };
    return json;
  }

  /** The latest state's first screen (`liteSnapshotOf`) as JSON, cached until more events arrive. */
  liteSnapshot(): string {
    if (this.latestLite?.count === this.count) return this.latestLite.json;
    const json = JSON.stringify(liteSnapshotOf(snapshotOf(this.state, { events: this.count, firstTs: this.firstTs })));
    this.latestLite = { count: this.count, json };
    return json;
  }

  /** The state after the first `index` events, as snapshot JSON. */
  async snapshotAt(index: number): Promise<string> {
    let target = Math.max(0, Math.min(Math.floor(index), this.count));
    if (target === this.count) return this.snapshot();
    this.restride();
    const checkpoint = this.checkpoints.filter((item) => item.events <= target).at(-1);
    const cursor = this.cursor && this.cursor.events <= target && this.cursor.events >= (checkpoint?.events ?? 0) ? this.cursor : undefined;
    // Taken before any await, so a concurrent seek never folds the same state.
    this.cursor = undefined;
    let state: RunState;
    let at: number;
    if (cursor) {
      ({ state, events: at } = cursor);
    } else if (checkpoint) {
      state = restoreSnapshot(JSON.parse((await gunzipAsync(await checkpoint.data)).toString("utf8")) as RunSnapshot);
      at = checkpoint.events;
      target = Math.min(target, this.count);
    } else {
      state = createRunState();
      at = 0;
    }
    let json: string | undefined;
    while (at < target) {
      const next = Math.min(target, (Math.floor(at / this.stride) + 1) * this.stride);
      for (const event of this.events(at, next)) this.apply(state, slimEvent(event));
      at = next;
      json = undefined;
      if (at % this.stride === 0) {
        trimState(state);
        if (!this.checkpoints.some((item) => item.events === at)) {
          json = JSON.stringify(snapshotOf(state, { events: at, firstTs: this.firstTs }));
          this.addCheckpoint(at, json);
          this.checkpoints.sort((a, b) => a.events - b.events);
        }
      }
    }
    trimState(state);
    this.cursor = { events: target, state };
    return json ?? JSON.stringify(snapshotOf(state, { events: target, firstTs: this.firstTs }));
  }

  private addCheckpoint(events: number, json: string): void {
    const checkpoint: Checkpoint = { events, data: gzipAsync(json, { level: 1 }) };
    checkpoint.data.catch((error: unknown) => {
      this.checkpoints = this.checkpoints.filter((item) => item !== checkpoint);
      logger.warn("Could not keep a replay checkpoint", { file: this.file, events, error: error instanceof Error ? error.message : String(error) });
    });
    this.checkpoints.push(checkpoint);
  }

  /** Checkpoints made so far (for tests and diagnostics). */
  checkpointEvents(): number[] {
    return this.checkpoints.map((item) => item.events);
  }

  private restride(): void {
    if (this.stride === 0) this.stride = Math.max(MIN_STRIDE, Math.ceil(this.count / MAX_CHECKPOINTS));
    while (this.count / this.stride > MAX_CHECKPOINTS * 2) this.stride *= 2;
    this.checkpoints = this.checkpoints.filter((item) => item.events % this.stride === 0);
  }
}

/** One fold per log, shared; folds unused for `idleMs` are dropped. */
export class RunFolds {
  private readonly folds = new Map<string, RunFold>();

  constructor(private readonly idleMs = 10 * 60_000) {}

  /** The log's fold, brought up to date. */
  get(file: string, now = Date.now()): RunFold {
    this.sweep(now);
    let fold = this.folds.get(file);
    if (!fold) {
      fold = new RunFold(file);
      this.folds.set(file, fold);
    }
    fold.lastUsed = now;
    fold.refresh();
    return fold;
  }

  /**
   * The log's fold, up to date. Kept for later calls when `keep` is set or one is kept already;
   * otherwise folded just for this call (a finished run listed once should not stay in memory).
   */
  read(file: string, keep: boolean): RunFold {
    if (keep || this.folds.has(file)) return this.get(file);
    const fold = new RunFold(file);
    fold.refresh();
    return fold;
  }

  /** The log's fold if one is kept, without creating or refreshing it. */
  peek(file: string): RunFold | undefined {
    return this.folds.get(file);
  }

  /** Keeps `file`'s fold from being dropped (an open event stream). */
  touch(file: string, now = Date.now()): void {
    const fold = this.folds.get(file);
    if (fold) fold.lastUsed = now;
  }

  sweep(now = Date.now()): void {
    for (const [file, fold] of this.folds) if (now - fold.lastUsed > this.idleMs) this.folds.delete(file);
  }

  get size(): number {
    return this.folds.size;
  }
}

/** The process-wide folds the tracker server and the projects overview share. */
export const runFolds = new RunFolds();
