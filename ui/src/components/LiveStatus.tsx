import type { AgentNode } from "../../../src/state/run-state";
import { liveStatus, nodeActivity } from "../lib/activity";
import { formatClock, formatDuration, timeOfDay } from "../lib/format";
import { useNow } from "../lib/now";

/** Silence on a streaming response worth pointing out on the card. */
const QUIET_MS = 60_000;

function liveTitle(agent: AgentNode, text: string, quietFor: number): string {
  const at = agent.progress?.activeAt;
  return at ? `${text}\nLast output at ${timeOfDay(at)} (${formatDuration(quietFor)} ago)` : text;
}

/**
 * A running card's second line: the live status while a response streams in or a tool runs long
 * ("Writing plan · 4m 12s · 18k tokens"), otherwise its activity and how long it has run.
 */
export function RunningCardActivity({ agent }: { agent: AgentNode }) {
  const now = useNow();
  const live = liveStatus(agent, now);
  if (!live) {
    return (
      <>
        <span className="agent-card-doing">{nodeActivity(agent)}</span>
        <span className="node-clock">{formatClock(now - Date.parse(agent.spawnedAt))}</span>
      </>
    );
  }
  const quiet = live.quietFor >= QUIET_MS ? ` \u00b7 quiet ${formatDuration(live.quietFor)}` : "";
  return (
    <span className="agent-card-doing is-live" title={liveTitle(agent, live.text + quiet, live.quietFor)}>
      {live.text}
      {quiet}
    </span>
  );
}
