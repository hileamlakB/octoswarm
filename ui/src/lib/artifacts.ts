import { useSyncExternalStore } from "react";
import type { ArtifactRecord } from "../../../src/artifacts/kinds";
import type { RunState, TranscriptItem } from "../../../src/state/run-state";
import { artifactUrl } from "./api";

export type { ArtifactRecord };

export function artifactsOf(state: RunState, agentId?: string): ArtifactRecord[] {
  const artifacts = state.artifacts;
  if (!artifacts) return [];
  const ids = agentId ? (artifacts.byAgent[agentId] ?? []) : artifacts.order;
  return ids.map((id) => artifacts.items[id]).filter((item): item is ArtifactRecord => item !== undefined);
}

/** Artifacts of an agent and its subagents, oldest first. */
export function agentTreeArtifacts(state: RunState, agentId: string): ArtifactRecord[] {
  const ids: string[] = [];
  const visit = (id: string, depth: number): void => {
    if (depth > 20) return;
    ids.push(id);
    for (const child of state.agents[id]?.children ?? []) if (state.agents[child]?.role === "subagent") visit(child, depth + 1);
  };
  visit(agentId, 0);
  return ids.flatMap((id) => artifactsOf(state, id)).sort((a, b) => a.seq - b.seq);
}

/** How many artifacts an agent and its subagents recorded. */
export function artifactCount(state: RunState, agentId: string, depth = 0): number {
  const own = state.artifacts?.byAgent[agentId]?.length ?? 0;
  if (depth > 20) return own;
  return own + (state.agents[agentId]?.children ?? []).reduce((sum, child) => sum + (state.agents[child]?.role === "subagent" ? artifactCount(state, child, depth + 1) : 0), 0);
}

export function thumbSrc(state: RunState, item: ArtifactRecord): string | undefined {
  if (item.thumb || item.kind === "image") return artifactUrl(state.runId, item.id, "thumb");
  return undefined;
}

export function mediaSrc(state: RunState, item: ArtifactRecord, variant: "original" | "playable" | "download"): string {
  return artifactUrl(state.runId, item.id, variant);
}

/** The video can play in the page: a transcoded copy, or an original browsers play. */
export function playable(item: ArtifactRecord): boolean {
  return item.playable !== undefined || /\.(mp4|m4v|webm)$/i.test(item.original.path);
}

export function fileName(item: ArtifactRecord): string {
  return item.sourcePath.split("/").pop() ?? item.sourcePath;
}

/** A caption to show: the agent's own, or the file name. */
export function artifactTitle(item: ArtifactRecord): string {
  return item.caption ?? fileName(item);
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(0)} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

export function formatMediaDuration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export const KIND_LABEL: Record<ArtifactRecord["kind"], string> = { image: "Screenshot", video: "Video", report: "Report", file: "File" };

export type TraceEntry = { kind: "item"; item: TranscriptItem } | { kind: "artifacts"; seq: number; items: ArtifactRecord[] };

/**
 * The agent's transcript with its artifacts placed where they were recorded. Consecutive artifacts
 * form one strip; those older than the transcript window are left to the Media tab.
 */
export function withArtifacts(transcript: readonly TranscriptItem[], artifacts: readonly ArtifactRecord[]): TraceEntry[] {
  const first = transcript[0]?.seq ?? 0;
  const pending = artifacts.filter((item) => item.seq >= first);
  const out: TraceEntry[] = [];
  let index = 0;
  const flush = (beforeSeq: number): void => {
    const strip: ArtifactRecord[] = [];
    while (index < pending.length && (pending[index] as ArtifactRecord).seq < beforeSeq) strip.push(pending[index++] as ArtifactRecord);
    if (strip.length > 0) out.push({ kind: "artifacts", seq: (strip[0] as ArtifactRecord).seq, items: strip });
  };
  for (const item of transcript) {
    flush(item.seq);
    out.push({ kind: "item", item });
  }
  flush(Number.POSITIVE_INFINITY);
  return out;
}

/* Which artifacts the user has looked at, per run and agent, for the "new" mark on graph cards. */

const SEEN_KEY = "octoswarm.artifactsSeen";
let seen: Record<string, number> = readSeen();
const listeners = new Set<() => void>();

function readSeen(): Record<string, number> {
  try {
    return JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

export function markArtifactsSeen(runId: string, agentId: string, count: number): void {
  const key = `${runId}\u0000${agentId}`;
  if ((seen[key] ?? 0) >= count) return;
  seen = { ...seen, [key]: count };
  try {
    sessionStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    // Private mode: the mark lasts for this page only.
  }
  for (const listener of listeners) listener();
}

export function useArtifactsSeen(): Record<string, number> {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => seen,
  );
}

export function seenCount(map: Record<string, number>, runId: string, agentId: string): number {
  return map[`${runId}\u0000${agentId}`] ?? 0;
}
