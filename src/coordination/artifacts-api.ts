import type { ArtifactKind } from "../events/types.js";

/** What the coordination endpoint needs to serve `attach_artifact`. The orchestrator implements it. */
export interface AttachArtifactRequest {
  path: string;
  kind?: ArtifactKind;
  caption?: string;
  milestone?: string;
}

export interface ArtifactsApi {
  /** Copies the file into the run and records it in the caller's trace. Rejects with a message for the agent. */
  attach(callerId: string, request: AttachArtifactRequest): Promise<unknown>;
}
