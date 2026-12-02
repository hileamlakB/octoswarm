/**
 * Run-level requests from the dashboard, such as stopping the run.
 *
 * Like answers and messages, they never touch the event log directly: the server drops
 * `<run>/control/<kind>-<id>.json` (written atomically) and the running orchestrator, the single
 * writer of the log, acts on it and removes the file. Requests left over from an earlier session
 * are cleared when the orchestrator starts, so a stale stop never ends a resumed run.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { LaunchActor } from "../events/types.js";
import { writeFileAtomic } from "../state/durable.js";

export interface StopRequest {
  kind: "stop";
  id: string;
  /** Stop running agents now instead of letting them finish within the grace period. */
  immediate?: boolean;
  by?: LaunchActor;
  submittedAt: string;
}

export function controlDir(runDir: string): string {
  return join(runDir, "control");
}

export function submitStop(runDir: string, input: { immediate?: boolean; by?: LaunchActor }): StopRequest {
  const request: StopRequest = {
    kind: "stop",
    id: `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`,
    ...(input.immediate ? { immediate: true } : {}),
    ...(input.by ? { by: input.by } : {}),
    submittedAt: new Date().toISOString(),
  };
  mkdirSync(controlDir(runDir), { recursive: true });
  writeFileAtomic(join(controlDir(runDir), `stop-${request.id}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

/** Stop requests waiting, oldest first. Unreadable files and temp files of a write in progress are skipped. */
export function readStops(runDir: string): StopRequest[] {
  const dir = controlDir(runDir);
  if (!existsSync(dir)) return [];
  const requests: StopRequest[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith("stop-") || !name.endsWith(".json")) continue;
    try {
      const request = JSON.parse(readFileSync(join(dir, name), "utf8")) as StopRequest;
      if (request.kind === "stop" && name === `stop-${request.id}.json`) requests.push(request);
    } catch {
      // A partial write is renamed into place atomically, so this is a hand-made file; ignore it.
    }
  }
  return requests;
}

export function removeStop(runDir: string, id: string): void {
  rmSync(join(controlDir(runDir), `stop-${id}.json`), { force: true });
}

/** `octoswarm prune` against a live run: the orchestrator prunes and answers in `pruned-<id>.json`. */
export interface PruneRequest {
  kind: "prune";
  id: string;
  submittedAt: string;
}

export function submitPrune(runDir: string): PruneRequest {
  const request: PruneRequest = { kind: "prune", id: `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`, submittedAt: new Date().toISOString() };
  mkdirSync(controlDir(runDir), { recursive: true });
  writeFileAtomic(join(controlDir(runDir), `prune-${request.id}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return request;
}

export function readPrunes(runDir: string): PruneRequest[] {
  const dir = controlDir(runDir);
  if (!existsSync(dir)) return [];
  const requests: PruneRequest[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith("prune-") || !name.endsWith(".json")) continue;
    try {
      const request = JSON.parse(readFileSync(join(dir, name), "utf8")) as PruneRequest;
      if (request.kind === "prune" && name === `prune-${request.id}.json`) requests.push(request);
    } catch {
      // Hand-made or foreign file; ignore it.
    }
  }
  return requests;
}

export function removePrune(runDir: string, id: string): void {
  rmSync(join(controlDir(runDir), `prune-${id}.json`), { force: true });
}

export function writePruneResult(runDir: string, id: string, result: unknown): void {
  mkdirSync(controlDir(runDir), { recursive: true });
  writeFileAtomic(join(controlDir(runDir), `pruned-${id}.json`), `${JSON.stringify(result, null, 2)}\n`);
}

/**
 * Waits for the orchestrator to take a prune request (`taken`), then for its result. Undefined when
 * the request was not taken in time (an orchestrator too old to prune) or the result never came.
 */
export async function waitForPruneResult(runDir: string, id: string, timeouts: { takenMs: number; resultMs: number }): Promise<{ taken: boolean; result?: unknown }> {
  const request = join(controlDir(runDir), `prune-${id}.json`);
  const result = join(controlDir(runDir), `pruned-${id}.json`);
  const start = Date.now();
  let taken = false;
  while (Date.now() - start < timeouts.takenMs + timeouts.resultMs) {
    if (existsSync(result)) {
      const text = readFileSync(result, "utf8");
      rmSync(result, { force: true });
      return { taken: true, result: JSON.parse(text) as unknown };
    }
    if (!existsSync(request)) taken = true;
    if (!taken && Date.now() - start >= timeouts.takenMs) {
      rmSync(request, { force: true });
      return { taken: false };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return { taken };
}

export function clearControl(runDir: string): void {
  rmSync(controlDir(runDir), { recursive: true, force: true });
}

/** Waits until no stop request is left in the run's control directory (the orchestrator took it). */
export async function waitForStopTaken(runDir: string, id: string, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const path = join(controlDir(runDir), `stop-${id}.json`);
  while (existsSync(path)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  return true;
}
