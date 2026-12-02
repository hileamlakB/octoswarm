import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentStreamEvent, StreamParser } from "../src/agents/adapter.js";

const tempDirs: string[] = [];

/** A fresh directory under the OS temp dir, removed after the test file finishes (tests/setup.ts). */
export function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

export function removeTempDirs(): void {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}

export function fixturePath(name: string): string {
  return join(import.meta.dirname, "fixtures", name);
}

export function parseFixture(parser: StreamParser, name: string): AgentStreamEvent[] {
  const events: AgentStreamEvent[] = [];
  for (const line of readFileSync(fixturePath(name), "utf8").split("\n")) {
    if (line.trim()) events.push(...parser.feed(JSON.parse(line)));
  }
  return events;
}

export function ofKind<K extends AgentStreamEvent["kind"]>(events: AgentStreamEvent[], kind: K): Extract<AgentStreamEvent, { kind: K }>[] {
  return events.filter((event): event is Extract<AgentStreamEvent, { kind: K }> => event.kind === kind);
}
