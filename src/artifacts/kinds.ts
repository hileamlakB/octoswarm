/**
 * Artifact kinds, file types, watch globs and the fold of artifact events. Shared with the
 * browser bundle, so it must stay dependency-free.
 */
import type { ArtifactEvent, ArtifactFile, ArtifactKind, ArtifactProcessedEvent, ArtifactSource } from "../events/types.js";

const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  bmp: "image/bmp",
};

const VIDEO_TYPES: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  avi: "video/x-msvideo",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
};

const REPORT_TYPES: Record<string, string> = {
  md: "text/markdown; charset=utf-8",
  markdown: "text/markdown; charset=utf-8",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
};

/** Videos a browser plays as they are; anything else gets a transcoded copy when ffmpeg is available. */
const PLAYABLE_VIDEO = new Set(["mp4", "m4v", "webm"]);

export function extensionOf(path: string): string {
  const name = path.split(/[\\/]/).pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function artifactKindOf(path: string): ArtifactKind {
  const ext = extensionOf(path);
  if (IMAGE_TYPES[ext]) return "image";
  if (VIDEO_TYPES[ext]) return "video";
  if (REPORT_TYPES[ext]) return "report";
  return "file";
}

export function isMediaPath(path: string): boolean {
  const kind = artifactKindOf(path);
  return kind === "image" || kind === "video";
}

export function mimeOf(path: string): string {
  const ext = extensionOf(path);
  return IMAGE_TYPES[ext] ?? VIDEO_TYPES[ext] ?? REPORT_TYPES[ext] ?? "application/octet-stream";
}

export function browserPlayable(path: string): boolean {
  return PLAYABLE_VIDEO.has(extensionOf(path));
}

/** Defaults for `artifacts.watch`: report and capture folders, and media files anywhere. */
export const DEFAULT_WATCH = ["reports/**", "captures/**", "screenshots/**", "**/*.{png,jpg,jpeg,webp,gif,mp4,webm,avi,mkv,mov}"];

/** Defaults for `artifacts.ignore`: dependencies, engine caches and source asset folders. */
export const DEFAULT_IGNORE = [".git/**", "node_modules/**", ".godot/**", ".import/**", "assets/**", "addons/**", "dist/**", "build/**", ".octoswarm/**", "**/*.import"];

/**
 * A glob as a regular expression over repository-relative paths with `/` separators. `**` spans
 * directories, `*` and `?` stay inside one, `{a,b}` is a choice. A pattern without a `/` matches
 * the file name in any directory.
 */
export function globToRegExp(glob: string): RegExp {
  const pattern = glob.includes("/") ? glob.replace(/^\.?\//, "") : `**/${glob}`;
  let out = "";
  let depth = 0;
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i] as string;
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        const slashAfter = pattern[i + 2] === "/";
        const atStart = i === 0 || pattern[i - 1] === "/";
        if (atStart && slashAfter) {
          out += "(?:.*/)?";
          i += 2;
        } else if (atStart && i + 2 === pattern.length && i > 0) {
          out = out.replace(/\/$/, "");
          out += "(?:/.*)?";
          i += 1;
        } else {
          out += ".*";
          i += 1;
        }
      } else out += "[^/]*";
    } else if (char === "?") out += "[^/]";
    else if (char === "{") {
      depth++;
      out += "(?:";
    } else if (char === "}" && depth > 0) {
      depth--;
      out += ")";
    } else if (char === "," && depth > 0) out += "|";
    else out += char.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`, "i");
}

export function globsMatcher(globs: readonly string[]): (path: string) => boolean {
  const patterns = globs.map(globToRegExp);
  return (path) => patterns.some((pattern) => pattern.test(path));
}

const MILESTONE_SEGMENT = /^(m\d+[a-z0-9._-]*|milestone[-_ ]?\d+[a-z0-9._-]*)$/i;

/**
 * The milestone a path names: `reports/<area>/<milestone>-<model>.<ext>` (the part before the last
 * dash), or a directory such as `m3` or `milestone-2`.
 */
export function milestoneOf(path: string): string | undefined {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  const reports = parts.indexOf("reports");
  if (reports >= 0 && parts.length === reports + 3) {
    const name = (parts[reports + 2] as string).replace(/\.[^.]+$/, "");
    const dash = name.lastIndexOf("-");
    return dash > 0 ? name.slice(0, dash) : name;
  }
  return parts.slice(0, -1).find((part) => MILESTONE_SEGMENT.test(part));
}

export interface ReportLink {
  path: string;
  alt?: string;
}

const MEDIA_EXT = "png|jpe?g|webp|gif|avif|bmp|mp4|m4v|webm|mov|avi|mkv|ogv";

/** Local media a report refers to: markdown images and links, and bare paths (in text or JSON strings). */
export function reportLinks(text: string): ReportLink[] {
  const links = new Map<string, ReportLink>();
  const add = (raw: string, alt?: string): void => {
    const path = raw.trim().replace(/^<|>$/g, "").split(/[?#]/)[0] ?? "";
    if (!path || /^[a-z][a-z0-9+.-]*:/i.test(path) || path.startsWith("//")) return;
    if (!new RegExp(`\\.(?:${MEDIA_EXT})$`, "i").test(path)) return;
    const existing = links.get(path);
    if (!existing) links.set(path, { path, ...(alt ? { alt } : {}) });
    else if (!existing.alt && alt) existing.alt = alt;
  };
  for (const match of text.matchAll(/!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) add(match[2] as string, (match[1] as string).trim() || undefined);
  for (const match of text.matchAll(new RegExp(`(?:^|[\\s"'\`(])((?:\\.{0,2}/)?[\\w./-]+\\.(?:${MEDIA_EXT}))(?=$|[\\s"'\`),:;]|\\.(?:\\s|$))`, "gim"))) add(match[1] as string);
  return [...links.values()];
}

/** One artifact as the trace and gallery show it, after folding its events. */
export interface ArtifactRecord {
  id: string;
  agentId: string;
  taskId?: string;
  kind: ArtifactKind;
  caption?: string;
  sourcePath: string;
  sha256: string;
  size: number;
  original: ArtifactFile;
  thumb?: ArtifactFile;
  playable?: ArtifactFile;
  width?: number;
  height?: number;
  durationMs?: number;
  source: ArtifactSource;
  callId?: string;
  milestone?: string;
  links?: string[];
  processing?: boolean;
  note?: string;
  /** Where it first appeared in the run. */
  seq: number;
  ts: string;
}

export interface ArtifactState {
  items: Record<string, ArtifactRecord>;
  /** Artifact ids, oldest first. */
  order: string[];
  /** Ids by agent, oldest first. */
  byAgent: Record<string, string[]>;
  rev: number;
}

export function createArtifactState(): ArtifactState {
  return { items: {}, order: [], byAgent: {}, rev: 0 };
}

export function applyArtifactEvent(state: ArtifactState, event: ArtifactEvent | ArtifactProcessedEvent): void {
  state.rev++;
  if (event.type === "artifact_processed") {
    const item = state.items[event.artifactId];
    if (!item) return;
    if (event.thumb) item.thumb = event.thumb;
    if (event.playable) item.playable = event.playable;
    if (event.width !== undefined) item.width = event.width;
    if (event.height !== undefined) item.height = event.height;
    if (event.durationMs !== undefined) item.durationMs = event.durationMs;
    if (event.note) item.note = event.note;
    item.processing = false;
    return;
  }
  const { type: _type, seq, ts, artifactId, ...fields } = event;
  const existing = state.items[artifactId];
  if (existing) {
    // A repeat keeps its place in the trace; an explicit attach adds the caption and kind.
    const { source, ...rest } = fields;
    for (const [key, value] of Object.entries(rest)) if (value !== undefined) (existing as unknown as Record<string, unknown>)[key] = value;
    if (source === "tool") existing.source = "tool";
    return;
  }
  state.items[artifactId] = { id: artifactId, ...fields, seq, ts };
  state.order.push(artifactId);
  (state.byAgent[event.agentId] ??= []).push(artifactId);
}
