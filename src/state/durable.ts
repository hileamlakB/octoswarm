/**
 * Writes that survive a crash or power loss: a snapshot is either the old file or the new one,
 * never half of each, and an append is on disk before the caller moves on.
 */
import { closeSync, fstatSync, fsyncSync, ftruncateSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Writes all of `data`, looping over short writes; a write that makes no progress throws. */
export function writeAll(fd: number, data: string | Buffer): void {
  const buffer = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  let written = 0;
  while (written < buffer.length) {
    const count = writeSync(fd, buffer, written, buffer.length - written);
    if (count <= 0) throw Object.assign(new Error(`short write: ${written} of ${buffer.length} bytes`), { code: "EIO" });
    written += count;
  }
}

/** Replaces `path` with `content` via a synced temp file and a rename. */
export function writeFileAtomic(path: string, content: string): void {
  const temp = join(dirname(path), `.${basename(path)}.${process.pid}.tmp`);
  try {
    const fd = openSync(temp, "w");
    try {
      writeAll(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * An append-only file whose every append is fsync'd and whole. An append that fails part way (a
 * full disk, an I/O error) is cut back to where it started, so the file always ends on a complete
 * record; while that cut has not worked, appends throw without writing anything.
 */
export class SyncedAppender {
  private fd: number | undefined;
  /** The file's size after the last complete append. */
  private end: number | undefined;
  private torn = false;

  constructor(private readonly path: string) {}

  append(text: string): void {
    this.fd ??= openSync(this.path, "a");
    this.end ??= fstatSync(this.fd).size;
    if (this.torn) this.cutBack();
    const buffer = Buffer.from(text, "utf8");
    try {
      writeAll(this.fd, buffer);
      fsyncSync(this.fd);
    } catch (error) {
      this.torn = true;
      try {
        this.cutBack();
      } catch {
        // Still torn: the next append tries the cut again before writing.
      }
      throw error;
    }
    this.end += buffer.length;
  }

  private cutBack(): void {
    ftruncateSync(this.fd!, this.end!);
    fsyncSync(this.fd!);
    this.torn = false;
  }

  close(): void {
    if (this.fd === undefined) return;
    closeSync(this.fd);
    this.fd = undefined;
    this.end = undefined;
  }
}
