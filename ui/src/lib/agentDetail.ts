import { useEffect, useState } from "react";
import type { AgentNode } from "../../../src/state/run-state";
import { fetchAgent } from "./api";

/**
 * The agent as the server holds it, with its full transcript and brief: the run state the dashboard
 * loads keeps only each agent's latest steps (see snapshot.ts). Fetched once per agent while
 * `enabled` (the live end, not a replay); `withDetail` (withDetail.ts) adds the steps that arrived since.
 */
export function useAgentDetail(runId: string | undefined, agentId: string, enabled: boolean): AgentNode | undefined {
  const [detail, setDetail] = useState<AgentNode>();
  useEffect(() => {
    setDetail(undefined);
    if (!runId || !enabled) return undefined;
    const controller = new AbortController();
    fetchAgent(runId, agentId, controller.signal).then(setDetail, () => undefined);
    return () => controller.abort();
  }, [runId, agentId, enabled]);
  return detail?.id === agentId ? detail : undefined;
}
