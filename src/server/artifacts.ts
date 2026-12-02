/**
 * Serves a run's artifacts: GET .../runs/:run/artifacts/:artifactId/(original|thumb|playable|download).
 *
 * Only files recorded by an `artifact` event are served, and only from the run's `artifacts/`
 * folder (resolved, symlinks followed), so a request can never reach another file. Responses
 * are same-origin only, never sniffed or run as a page, and support byte ranges for video seeking.
 */
import { closeSync, createReadStream, existsSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join, sep } from "node:path";
import { parseEventLine } from "../events/log.js";
import type { ArtifactEvent, ArtifactProcessedEvent } from "../events/types.js";
import { applyArtifactEvent, createArtifactState, type ArtifactState } from "../artifacts/kinds.js";
import { ARTIFACTS_DIR, artifactFile } from "../artifacts/store.js";

export const ARTIFACT_VARIANTS = ["original", "thumb", "playable", "download"] as const;
export type ArtifactVariant = (typeof ARTIFACT_VARIANTS)[number];

interface Indexed {
  offset: number;
  partial: string;
  state: ArtifactState;
}

/** Artifact events of each run, read incrementally from its event log. */
export class ArtifactIndex {
  private readonly runs = new Map<string, Indexed>();

  lookup(eventsFile: string): ArtifactState {
    let entry = this.runs.get(eventsFile);
    if (!entry) {
      entry = { offset: 0, partial: "", state: createArtifactState() };
      this.runs.set(eventsFile, entry);
    }
    if (!existsSync(eventsFile)) return entry.state;
    const size = statSync(eventsFile).size;
    if (size < entry.offset) {
      entry.offset = 0;
      entry.partial = "";
      entry.state = createArtifactState();
    }
    if (size === entry.offset) return entry.state;
    const fd = openSync(eventsFile, "r");
    try {
      const buffer = Buffer.alloc(size - entry.offset);
      readSync(fd, buffer, 0, buffer.length, entry.offset);
      entry.offset = size;
      const lines = (entry.partial + buffer.toString("utf8")).split("\n");
      entry.partial = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.includes('"type":"artifact')) continue;
        try {
          const { event } = parseEventLine(line);
          if (typeof event?.type === "string" && event.type.startsWith("artifact")) applyArtifactEvent(entry.state, event as ArtifactEvent | ArtifactProcessedEvent);
        } catch {
          // A torn line is skipped, as the event reader does.
        }
      }
    } finally {
      closeSync(fd);
    }
    return entry.state;
  }
}

function refuse(res: ServerResponse, status: number, error: string): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify({ error }));
}

/** Streams one artifact file of the run in `runDir`. */
export function serveArtifact(index: ArtifactIndex, runDir: string, artifactId: string, variant: string, req: IncomingMessage, res: ServerResponse): void {
  if (req.method !== "GET" && req.method !== "HEAD") return refuse(res, 405, "GET only");
  // Same-origin page loads only: another site cannot embed or fetch a run's media.
  const site = req.headers["sec-fetch-site"];
  if (site === "cross-site") return refuse(res, 403, "cross-site request refused");
  if (!(ARTIFACT_VARIANTS as readonly string[]).includes(variant)) return refuse(res, 404, "unknown artifact variant");
  const item = index.lookup(join(runDir, "events.jsonl")).items[artifactId];
  if (!item) return refuse(res, 404, "artifact not found");
  const file = artifactFile(item, variant);
  if (!file) return refuse(res, 404, `no ${variant} for this artifact`);
  let path: string;
  try {
    const root = realpathSync(join(runDir, ARTIFACTS_DIR));
    path = realpathSync(join(runDir, file.path));
    if (!path.startsWith(`${root}${sep}`)) return refuse(res, 404, "artifact not found");
  } catch {
    return refuse(res, 404, "artifact file missing");
  }
  const stat = statSync(path);
  if (!stat.isFile()) return refuse(res, 404, "artifact file missing");
  const headers: Record<string, string> = {
    "content-type": file.mime,
    "x-content-type-options": "nosniff",
    "cross-origin-resource-policy": "same-origin",
    "content-security-policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox",
    "cache-control": "private, max-age=31536000, immutable",
    "accept-ranges": "bytes",
    etag: `"${item.sha256.slice(0, 16)}-${variant}"`,
  };
  if (variant === "download") headers["content-disposition"] = `attachment; filename="${basename(item.sourcePath).replace(/[^\w.-]/g, "_")}"`;
  if (req.headers["if-none-match"] === headers.etag) {
    res.writeHead(304, headers);
    res.end();
    return;
  }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    let start = range[1] ? Number(range[1]) : Math.max(0, stat.size - Number(range[2]));
    let end = range[1] && range[2] ? Number(range[2]) : stat.size - 1;
    end = Math.min(end, stat.size - 1);
    if (start > end || start >= stat.size) {
      res.writeHead(416, { "content-range": `bytes */${stat.size}` });
      res.end();
      return;
    }
    start = Math.max(0, start);
    res.writeHead(206, { ...headers, "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": String(end - start + 1) });
    if (req.method === "HEAD") return void res.end();
    createReadStream(path, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, "content-length": String(stat.size) });
  if (req.method === "HEAD") return void res.end();
  createReadStream(path).pipe(res);
}
