import { TRANSCRIPT_LIMIT, type AgentNode } from "../../../src/state/run-state.js";

/**
 * `agent` with the fetched transcript and brief, then its newer steps; results that came later fill in
 * fetched tool calls. Fields a lite snapshot leaves out (files, diff, handoff, ...) come from the detail.
 */
export function withDetail(agent: AgentNode, detail: AgentNode | undefined): AgentNode {
  if (!detail || detail.id !== agent.id) return agent;
  const latest = new Map(agent.transcript.map((item) => [item.seq, item]));
  const through = detail.transcript.at(-1)?.seq ?? 0;
  const transcript = [
    ...detail.transcript.map((item) => {
      const now = latest.get(item.seq);
      return item.kind === "tool" && item.output === undefined && now?.kind === "tool" && now.output !== undefined ? { ...item, output: now.output, ok: now.ok } : item;
    }),
    ...agent.transcript.filter((item) => item.seq > through),
  ];
  return {
    ...agent,
    transcript: transcript.slice(-TRANSCRIPT_LIMIT),
    brief: detail.brief ?? agent.brief,
    files: agent.files.length > 0 ? agent.files : detail.files,
    memoryGiven: agent.memoryGiven.length > 0 ? agent.memoryGiven : detail.memoryGiven,
    handoff: agent.handoff ?? detail.handoff,
    diffStat: agent.diffStat ?? detail.diffStat,
    summary: agent.summary ?? detail.summary,
    worktree: agent.worktree ?? detail.worktree,
    branch: agent.branch ?? detail.branch,
    sessionId: agent.sessionId ?? detail.sessionId,
    firstRequest: agent.firstRequest ?? detail.firstRequest,
  };
}
