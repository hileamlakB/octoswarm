/**
 * Automatic artifact detection for one agent, as a safety net for `attach_artifact`:
 *  - an image or video the agent opened with an image-reading tool (Read, view_image, ...);
 *  - a file that appeared or changed in its worktree under `artifacts.watch`, found by a scan at
 *    tool-call boundaries (at most every few seconds) and when its turn ends.
 */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../log.js";
import { globsMatcher, isMediaPath } from "./kinds.js";
import { ArtifactError, type ArtifactStore } from "./store.js";

/** Scans at tool-call boundaries run at most this often. */
const SCAN_INTERVAL_MS = 5_000;
/** A file changed more recently than this may still be being written; the next scan takes it. */
const SETTLE_MS = 1_500;
/** Stop walking a worktree after this many entries (a huge tree outside the ignore globs). */
const MAX_ENTRIES = 200_000;
const READ_TOOL = /read|view|image|open|look/i;

export interface WatchOptions {
  agentId: string;
  taskId?: string;
  root: string;
  watch: readonly string[];
  ignore: readonly string[];
}

export class ArtifactWatcher {
  private readonly watched: (path: string) => boolean;
  private readonly ignored: (path: string) => boolean;
  /** Size and mtime of every watched file at the last scan (the baseline at start). */
  private readonly seen = new Map<string, string>();
  private readonly reads = new Map<string, { agentId: string; files: string[] }>();
  private lastScan = 0;
  private lastCallId?: string;
  private scanning?: Promise<void>;
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly store: ArtifactStore,
    private readonly options: WatchOptions,
  ) {
    this.watched = globsMatcher(options.watch);
    this.ignored = globsMatcher(options.ignore);
    for (const [path, signature] of this.walk()) this.seen.set(path, signature);
  }

  /** A tool call started: remember images it opens, attached once its result says it worked. */
  toolCall(agentId: string, callId: string, name: string, files: readonly string[]): void {
    this.lastCallId = callId;
    const media = files.filter(isMediaPath);
    if (media.length > 0 && READ_TOOL.test(name) && !/write|edit|create/i.test(name)) this.reads.set(callId, { agentId, files: media });
  }

  toolResult(callId: string, ok: boolean): void {
    const read = this.reads.get(callId);
    this.reads.delete(callId);
    if (read && ok) {
      for (const path of read.files) this.track(this.store.attach({ agentId: read.agentId, taskId: this.options.taskId, root: this.options.root, path, callId, source: "read" }));
    }
    if (Date.now() - this.lastScan >= SCAN_INTERVAL_MS) void this.scan(false);
  }

  /** Attaches new or changed watched files. `final` (turn end) also takes files changed a moment ago. */
  scan(final: boolean): Promise<void> {
    if (this.scanning) return final ? this.scanning.then(() => this.scan(true)) : this.scanning;
    this.lastScan = Date.now();
    this.scanning = this.scanNow(final).finally(() => (this.scanning = undefined));
    return this.scanning;
  }

  /** Waits for attachments in progress (turn end). */
  async settle(): Promise<void> {
    await this.scan(true);
    await Promise.allSettled([...this.pending]);
  }

  private async scanNow(final: boolean): Promise<void> {
    const now = Date.now();
    const callId = this.lastCallId;
    for (const [path, signature] of this.walk()) {
      if (this.seen.get(path) === signature) continue;
      const mtime = Number(signature.split(":")[1]);
      if (!final && now - mtime < SETTLE_MS) continue;
      this.seen.set(path, signature);
      await this.track(this.store.attach({ agentId: this.options.agentId, taskId: this.options.taskId, root: this.options.root, path, callId, source: "watch" }));
    }
  }

  private track(promise: Promise<unknown>): Promise<unknown> {
    const tracked = promise.catch((error: unknown) => {
      if (!(error instanceof ArtifactError)) logger.warn("Could not attach an artifact", { agent: this.options.agentId, error: error instanceof Error ? error.message : String(error) });
    });
    this.pending.add(tracked);
    void tracked.finally(() => this.pending.delete(tracked));
    return tracked;
  }

  /** Watched files under the root, relative path to `size:mtime`. */
  private walk(): Map<string, string> {
    const found = new Map<string, string>();
    let entries = 0;
    const visit = (dir: string, rel: string): void => {
      let list;
      try {
        list = readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of list) {
        if (++entries > MAX_ENTRIES) return;
        const path = rel ? `${rel}/${entry.name}` : entry.name;
        if (this.ignored(path)) continue;
        if (entry.isDirectory()) visit(join(dir, entry.name), path);
        else if (entry.isFile() && this.watched(path)) {
          try {
            const stat = statSync(join(dir, entry.name));
            found.set(path, `${stat.size}:${Math.floor(stat.mtimeMs)}`);
          } catch {
            // Removed while scanning.
          }
        }
      }
    };
    visit(this.options.root, "");
    return found;
  }
}
