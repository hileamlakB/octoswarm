import type { FlowEdgeData, FlowKind } from "./flows.js";

/** Packet colour by what moved: briefs in the accent, results green, messages blue, merges in the trunk colour. */
export type PacketTone = "spawn" | "result" | "message" | "merge" | "conflict" | "neutral";

export function packetTone(kind: FlowKind, back: boolean, merge?: FlowEdgeData["merge"]): PacketTone {
  if (kind === "merge") return merge === "conflict" ? "conflict" : "merge";
  if (kind === "conflict") return "conflict";
  if (kind === "message") return "message";
  if (kind === "return" || back) return "result";
  if (kind === "spawn" || kind === "goal") return "spawn";
  return "neutral";
}

/** Travel time grows with the edge's length, between 600 and 900 ms. */
export function packetDuration(length: number): number {
  return Math.round(Math.min(900, Math.max(600, 480 + length * 0.75)));
}
