import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { logger } from "../log.js";

/**
 * Remembers successful model probes per backend version, so repeat runs do not pay for probes.
 * Failures are never cached: a fixed CLI or new credentials should be picked up immediately.
 */
export class ProbeCache {
  private readonly entries: Record<string, number>;
  private dirty = false;

  constructor(
    private readonly maxAgeHours: number,
    private readonly path = join(process.env.OCTOSWARM_HOME ?? join(homedir(), ".octoswarm"), "probe-cache.json"),
  ) {
    this.entries = this.load();
  }

  private load(): Record<string, number> {
    if (!existsSync(this.path)) return {};
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.path, "utf8"));
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, number>) : {};
    } catch (error) {
      logger.warn("Ignoring unreadable probe cache", { path: this.path, error: error instanceof Error ? error.message : String(error) });
      return {};
    }
  }

  private key(backend: string, version: string, model: string): string {
    return `${backend}@${version}:${model}`;
  }

  get(backend: string, version: string, model: string): boolean {
    const at = this.entries[this.key(backend, version, model)];
    return at !== undefined && Date.now() - at < this.maxAgeHours * 3_600_000;
  }

  set(backend: string, version: string, model: string): void {
    this.entries[this.key(backend, version, model)] = Date.now();
    this.dirty = true;
  }

  save(): void {
    if (!this.dirty) return;
    mkdirSync(dirname(this.path), { recursive: true });
    const temp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(this.entries, null, 2));
    renameSync(temp, this.path);
    this.dirty = false;
  }
}
