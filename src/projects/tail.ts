import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

/** Follows a growing text file line by line, starting near its end. */
export class FileTail {
  private offset = 0;
  private partial = "";
  private skipFirst = false;

  constructor(
    readonly file: string,
    historyBytes: number,
  ) {
    const size = fileSize(file);
    if (size > historyBytes) {
      this.offset = size - historyBytes;
      this.skipFirst = true;
    }
  }

  /** Complete lines appended since the last call. A truncated file is read again from the start. */
  read(maxBytes = 4 * 1024 * 1024): string[] {
    const size = fileSize(this.file);
    if (size < this.offset) {
      this.offset = 0;
      this.partial = "";
    }
    if (size <= this.offset) return [];
    const length = Math.min(size - this.offset, maxBytes);
    const buffer = Buffer.alloc(length);
    const fd = openSync(this.file, "r");
    try {
      readSync(fd, buffer, 0, length, this.offset);
    } finally {
      closeSync(fd);
    }
    this.offset += length;
    const lines = (this.partial + buffer.toString("utf8")).split("\n");
    this.partial = lines.pop() ?? "";
    if (this.skipFirst) {
      lines.shift();
      this.skipFirst = false;
    }
    return lines.filter((line) => line.trim());
  }
}

function fileSize(file: string): number {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
}

/** The most recently modified file in `dir` with the suffix. */
export function newestFile(dir: string, suffix: string): string | undefined {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(suffix))
      .map((name) => ({ file: join(dir, name), mtime: statSync(join(dir, name)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)[0]?.file;
  } catch {
    return undefined;
  }
}
