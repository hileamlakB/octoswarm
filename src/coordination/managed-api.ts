/**
 * What the coordination endpoint needs to serve `spawn`, `wait` and `status`. The orchestrator
 * implements it; the endpoint only knows the authenticated caller's agent id.
 */
export interface SpawnRequest {
  title: string;
  objective: string;
  definitionOfDone: string[];
  ownedPaths: string[];
  /** `backend:model`; absent means the caller's own backend and model. */
  runner?: string;
  notes?: string;
  /** Start it from a copy of the caller's session; absent: `spawn.forkDefault`. */
  fork?: boolean;
}

export interface ManagedAgentsApi {
  spawn(callerId: string, request: SpawnRequest): unknown;
  /** Blocks until the children settle, the timeout passes or the request is cancelled. */
  wait(callerId: string, ids: string[] | undefined, timeoutSeconds: number, signal: AbortSignal): Promise<unknown>;
  status(callerId: string, ids: string[] | undefined): unknown;
  /** Longest single `wait` the caller's harness keeps an MCP call open for. */
  maxWaitSeconds(callerId: string): number;
}
