/**
 * Copies artifacts into the run directory and records them in the event log.
 *
 *   artifacts/<sha256[0:2]>/<sha256>/original.<ext>   the file as the agent wrote it
 *   artifacts/<sha256[0:2]>/<sha256>/thumb.jpg        image thumbnail or video poster
 *   artifacts/<sha256[0:2]>/<sha256>/playable.mp4     browser-playable copy of a video (or .webm)
 *
 * Content-addressed, so the same screenshot attached twice (or by two agents) is stored once.
 * Copies survive worktree cleanup, and replaying the run's events finds them again.
 */
import { createHash } from "node:crypto";
import { constants, copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ArtifactEvent, ArtifactFile, ArtifactKind, ArtifactSource, RunEvent, RunEventInput } from "../events/types.js";
import { logger } from "../log.js";
import { artifactKindOf, browserPlayable, extensionOf, milestoneOf, mimeOf, reportLinks, type ArtifactRecord, type ArtifactState } from "./kinds.js";
import { findFfmpeg, imageDimensions, makeThumbnail, probeVideo, transcode, THUMB_WIDTH } from "./media.js";
import type { ArtifactsConfig } from "../config/config.js";

export const ARTIFACTS_DIR = "artifacts";
/** Files this large that are not images, videos or reports are not artifacts (builds, archives, dumps). */
export const NON_ARTIFACT_BYTES = 2 * 1024 ** 3;
/** Reports larger than this are stored but not scanned for linked screenshots. */
const REPORT_SCAN_BYTES = 8 * 1024 * 1024;
/** Images smaller than this (and narrower than a thumbnail) are their own thumbnail. */
const SMALL_IMAGE_BYTES = 200 * 1024;
const SECRET_NAME = /(^\.env(\..*)?$)|(\.(pem|key|p12|pfx|keystore|jks)$)|(^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$)|(^\.netrc$)|(^\.npmrc$)/i;

export interface EventSink {
  append(input: RunEventInput): RunEvent;
}

export interface AttachRequest {
  agentId: string;
  taskId?: string;
  /** The agent's worktree; relative paths resolve against it. */
  root?: string;
  path: string;
  kind?: ArtifactKind;
  caption?: string;
  milestone?: string;
  callId?: string;
  source: ArtifactSource;
}

export interface AttachResult {
  artifactId: string;
  kind: ArtifactKind;
  sourcePath: string;
  /** Already recorded for this agent with the same content. */
  duplicate: boolean;
  /** Screenshots a report links to that were attached with it. */
  linked?: string[];
  processing?: boolean;
}

export class ArtifactError extends Error {
  override name = "ArtifactError";
}

interface Stored {
  original: ArtifactFile;
  thumb?: ArtifactFile;
  playable?: ArtifactFile;
  width?: number;
  height?: number;
  durationMs?: number;
}

export class ArtifactStore {
  private readonly byContent = new Map<string, Stored>();
  private readonly byAgentContent = new Map<string, string>();
  private readonly inFlight = new Map<string, Promise<AttachResult>>();
  private processing: Promise<void> = Promise.resolve();
  private readonly dir: string;

  constructor(
    readonly runDir: string,
    private readonly log: EventSink,
    readonly config: ArtifactsConfig,
    existing?: ArtifactState,
  ) {
    this.dir = join(runDir, ARTIFACTS_DIR);
    for (const id of existing?.order ?? []) {
      const item = existing?.items[id];
      if (!item) continue;
      this.byAgentContent.set(`${item.agentId}\u0000${item.sha256}`, item.id);
      this.byContent.set(item.sha256, { original: item.original, thumb: item.thumb, playable: item.playable, width: item.width, height: item.height, durationMs: item.durationMs });
      // Processing cut short by a stop or crash resumes now.
      if (item.processing) this.queueVideo(item.id, item.sha256, join(runDir, item.original.path));
    }
  }

  /** Resolves when every queued poster and transcode has finished. */
  idle(): Promise<void> {
    return this.processing;
  }

  /** Attaches one file. Throws ArtifactError for a file that cannot or should not be attached. */
  attach(request: AttachRequest): Promise<AttachResult> {
    const key = `${request.agentId}\u0000${request.root ?? ""}\u0000${request.path}`;
    const running = this.inFlight.get(key);
    if (running && request.source !== "tool") return running;
    const promise = this.attachNow(request).finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, promise);
    return promise;
  }

  private async attachNow(request: AttachRequest, depth = 0): Promise<AttachResult> {
    const { file, sourcePath } = this.resolveSource(request);
    const stat = statSync(file);
    if (!stat.isFile()) throw new ArtifactError(`${sourcePath} is not a file`);
    const kind = request.kind ?? artifactKindOf(file);
    if (kind === "file" && stat.size > NON_ARTIFACT_BYTES) throw new ArtifactError(`${sourcePath} is ${(stat.size / 1024 ** 3).toFixed(1)} GB and not an image, video or report; it is not stored as an artifact`);
    const sha256 = await hashFile(file);
    const artifactId = `art-${sha256.slice(0, 16)}-${createHash("sha256").update(request.agentId).digest("hex").slice(0, 6)}`;
    const duplicateKey = `${request.agentId}\u0000${sha256}`;
    const duplicate = this.byAgentContent.has(duplicateKey);
    // Automatic detection never repeats itself; an explicit attach may add a caption to it.
    if (duplicate && request.source !== "tool") return { artifactId, kind, sourcePath, duplicate: true };

    const stored = this.store(file, sha256, kind);
    let linked: string[] | undefined;
    let milestone = request.milestone ?? milestoneOf(sourcePath);
    if (kind === "report" && depth === 0 && stat.size <= REPORT_SCAN_BYTES) {
      linked = await this.attachLinks(request, file, milestone);
    }
    const video = kind === "video";
    const queued = video && !duplicate && !this.byContent.get(sha256)?.thumb && !stored.processed;
    const event: Omit<ArtifactEvent, "seq" | "ts"> = {
      type: "artifact",
      artifactId,
      agentId: request.agentId,
      ...(request.taskId ? { taskId: request.taskId } : {}),
      kind,
      ...(request.caption?.trim() ? { caption: request.caption.trim().slice(0, 500) } : {}),
      sourcePath,
      sha256,
      size: stat.size,
      original: stored.files.original,
      ...(stored.files.thumb ? { thumb: stored.files.thumb } : {}),
      ...(stored.files.playable ? { playable: stored.files.playable } : {}),
      ...(stored.files.width !== undefined ? { width: stored.files.width, height: stored.files.height } : {}),
      ...(stored.files.durationMs !== undefined ? { durationMs: stored.files.durationMs } : {}),
      source: request.source,
      ...(request.callId ? { callId: request.callId } : {}),
      ...(milestone ? { milestone } : {}),
      ...(linked && linked.length > 0 ? { links: linked } : {}),
      ...(queued ? { processing: true } : {}),
    };
    if (kind === "image" && !stored.files.thumb) await this.thumbnailImage(sha256, stored.files, event);
    this.log.append(event);
    this.byAgentContent.set(duplicateKey, artifactId);
    if (queued) this.queueVideo(artifactId, sha256, join(this.runDir, stored.files.original.path));
    return { artifactId, kind, sourcePath, duplicate, ...(linked && linked.length > 0 ? { linked } : {}), ...(queued ? { processing: true } : {}) };
  }

  /** The file to copy, checked: inside the worktree, or an image or video anywhere else; never a key or env file. */
  private resolveSource(request: AttachRequest): { file: string; sourcePath: string } {
    const raw = request.path.trim();
    if (!raw) throw new ArtifactError("path is required");
    const root = request.root ? safeRealpath(request.root) : undefined;
    const candidate = isAbsolute(raw) ? raw : resolve(request.root ?? process.cwd(), raw);
    if (!existsSync(candidate)) throw new ArtifactError(`${raw} does not exist${request.root && !isAbsolute(raw) ? " (relative paths are read from your worktree)" : ""}`);
    const file = realpathSync(candidate);
    if (SECRET_NAME.test(basename(file))) throw new ArtifactError(`${raw} looks like a credential file and is never attached`);
    const inside = root !== undefined && (file === root || file.startsWith(`${root}${sep}`));
    const kind = request.kind ?? artifactKindOf(file);
    const media = artifactKindOf(file) === "image" || artifactKindOf(file) === "video";
    if (!inside && !(media && (kind === "image" || kind === "video"))) {
      throw new ArtifactError(`${raw} is outside your worktree; only images and videos can be attached from elsewhere`);
    }
    const sourcePath = inside && root ? relative(root, file).split(sep).join("/") : file;
    return { file, sourcePath };
  }

  /** Copies the original in once per content; reuses what an earlier attach made. */
  private store(file: string, sha256: string, kind: ArtifactKind): { files: Stored; processed: boolean } {
    const known = this.byContent.get(sha256);
    if (known) return { files: known, processed: known.thumb !== undefined || known.playable !== undefined };
    const folder = join(this.dir, sha256.slice(0, 2), sha256);
    mkdirSync(folder, { recursive: true });
    const ext = extensionOf(file);
    const name = `original${ext ? `.${ext}` : ""}`;
    const target = join(folder, name);
    if (!existsSync(target)) {
      const partial = `${target}.partial`;
      copyFileSync(file, partial, constants.COPYFILE_FICLONE);
      renameSync(partial, target);
    }
    const stored: Stored = { original: { path: this.relative(target), mime: mimeOf(file), size: statSync(target).size } };
    if (kind === "image") {
      const size = imageDimensions(target);
      if (size) Object.assign(stored, size);
    }
    if (kind === "video" && browserPlayable(file)) stored.playable = stored.original;
    this.byContent.set(sha256, stored);
    return { files: stored, processed: false };
  }

  private async thumbnailImage(sha256: string, stored: Stored, event: Omit<ArtifactEvent, "seq" | "ts">): Promise<void> {
    const original = join(this.runDir, stored.original.path);
    const small = (stored.original.size ?? 0) < SMALL_IMAGE_BYTES && (stored.width ?? Infinity) <= THUMB_WIDTH * 1.5;
    if (small) return;
    const output = join(dirname(original), "thumb.jpg");
    if (existsSync(output) || (await makeThumbnail(await findFfmpeg(), original, output))) {
      stored.thumb = { path: this.relative(output), mime: "image/jpeg", size: statSync(output).size };
      this.byContent.set(sha256, stored);
      event.thumb = stored.thumb;
    }
  }

  /** Attaches the local screenshots and clips a report links to; returns their ids. */
  private async attachLinks(request: AttachRequest, reportFile: string, milestone: string | undefined): Promise<string[]> {
    let text: string;
    try {
      text = readFileSync(reportFile, "utf8");
    } catch {
      return [];
    }
    const ids: string[] = [];
    for (const link of reportLinks(text)) {
      const fromReport = resolve(dirname(reportFile), link.path);
      const fromRoot = request.root ? resolve(request.root, link.path) : undefined;
      const path = existsSync(fromReport) ? fromReport : fromRoot && existsSync(fromRoot) ? fromRoot : undefined;
      if (!path) continue;
      try {
        const result = await this.attachNow({ ...request, path, kind: undefined, caption: link.alt, milestone, source: "report" }, 1);
        ids.push(result.artifactId);
      } catch (error) {
        logger.debug("Skipped a file a report links to", { link: link.path, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return [...new Set(ids)];
  }

  /** Poster frame, size, duration and (when needed) a playable copy, one video at a time in the background. */
  private queueVideo(artifactId: string, sha256: string, original: string): void {
    this.processing = this.processing.then(async () => {
      try {
        const tools = await findFfmpeg();
        const folder = dirname(original);
        const info = await probeVideo(tools, original);
        const poster = join(folder, "thumb.jpg");
        const seek = info.durationMs !== undefined && info.durationMs > 1500 ? Math.min(1, info.durationMs / 4000) : 0;
        const posterOk = existsSync(poster) || (await makeThumbnail(tools, original, poster, seek));
        const stored = this.byContent.get(sha256);
        let playable: ArtifactFile | undefined = stored?.playable;
        let note: string | undefined;
        if (!playable) {
          if (this.config.transcode === "off") note = "transcoding is off (artifacts.transcode); download the original to watch it";
          else {
            const result = await transcode(tools, original, join(folder, "playable"));
            if ("file" in result) playable = { path: this.relative(result.file), mime: result.mime, size: statSync(result.file).size };
            else note = result.note;
          }
        }
        const thumb = posterOk ? { path: this.relative(poster), mime: "image/jpeg", size: statSync(poster).size } : undefined;
        if (stored) Object.assign(stored, { thumb, playable, width: info.width, height: info.height, durationMs: info.durationMs });
        this.log.append({
          type: "artifact_processed",
          artifactId,
          ...(thumb ? { thumb } : {}),
          ...(playable ? { playable } : {}),
          ...(info.width !== undefined ? { width: info.width, height: info.height } : {}),
          ...(info.durationMs !== undefined ? { durationMs: info.durationMs } : {}),
          ...(note ? { note } : {}),
        });
      } catch (error) {
        logger.warn("Could not process a video artifact", { artifact: artifactId, error: error instanceof Error ? error.message : String(error) });
        this.log.append({ type: "artifact_processed", artifactId, note: "processing failed; download the original to watch it" });
      }
    });
  }

  private relative(file: string): string {
    return relative(this.runDir, file).split(sep).join("/");
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function hashFile(file: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolveHash(hash.digest("hex")));
  });
}

/** The stored file for a variant of an artifact, or undefined. */
export function artifactFile(item: ArtifactRecord, variant: string): ArtifactFile | undefined {
  if (variant === "original" || variant === "download") return item.original;
  if (variant === "thumb") return item.thumb ?? (item.kind === "image" ? item.original : undefined);
  if (variant === "playable") return item.playable ?? (item.kind === "video" && browserPlayable(item.original.path) ? item.original : undefined);
  return undefined;
}
