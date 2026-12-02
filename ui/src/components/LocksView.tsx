import { useMemo } from "react";
import type { LeaseRecord, RunState } from "../../../src/state/run-state";
import { coordinationOf, leaseEndLabel, locksView } from "../lib/coordination";
import { formatDuration, plural, timeOfDay } from "../lib/format";
import { BackendMark, EmptyState, Section, StatusText, Tag } from "./primitives";

interface LocksViewProps {
  state: RunState;
  version: string;
  /** Live wall clock, or the replay cursor's event time, so TTLs replay deterministically. */
  nowMs: number;
  onSelectAgent: (agentId: string) => void;
}

function Owner({ state, id, onSelect }: { state: RunState; id: string; onSelect: (agentId: string) => void }) {
  const agent = state.agents[id];
  if (!agent) return <span className="agent-ref">{id}</span>;
  return (
    <span className="agent-ref">
      <BackendMark backend={agent.backend} showLabel={false} />
      <button type="button" className="link" title={id} onClick={() => onSelect(id)}>
        {agent.title}
      </button>
    </span>
  );
}

function Mode({ exclusive }: { exclusive?: boolean }) {
  if (exclusive === undefined) return <span className="locks-none">-</span>;
  return exclusive ? <Tag tone="warning">Exclusive</Tag> : <Tag>Shared</Tag>;
}

function LeaseEnd({ lease }: { lease: LeaseRecord }) {
  const label = leaseEndLabel(lease);
  return <StatusText status={lease.status === "expired" ? "blocked" : "done"}>{label.charAt(0).toUpperCase() + label.slice(1)}</StatusText>;
}

/** Who holds which task or path lease, how long each has left, and what ended or was refused. */
export function LocksView({ state, version, nowMs, onSelectAgent }: LocksViewProps) {
  const coord = coordinationOf(state);
  const view = useMemo(() => locksView(coord, nowMs), [version, nowMs]);
  const empty = view.active.length + view.ended.length + view.denials.length + view.commitRejections.length === 0;
  if (empty) return <EmptyState title="No claims" />;

  return (
    <div className="locks-view">
      <Section title="Held now" aside={plural(view.active.length, "claim")}>
        {view.active.length === 0 ? (
          <EmptyState title="Nothing claimed" compact />
        ) : (
          <table className="locks-table locks-active">
            <thead>
              <tr><th>Holder</th><th>Target</th><th>Kind</th><th>Mode</th><th>Time left</th><th>Renewed</th><th>Claimed</th></tr>
            </thead>
            <tbody>
              {view.active.map(({ lease, remainingMs, overdue }) => (
                <tr key={lease.id} data-lease-id={lease.id}>
                  <td><Owner state={state} id={lease.agentId} onSelect={onSelectAgent} /></td>
                  <td className="mono">{lease.target}</td>
                  <td>{lease.kind}</td>
                  <td><Mode exclusive={lease.exclusive} /></td>
                  <td className={`mono ttl${overdue ? " overdue" : ""}`} title={`Expires ${timeOfDay(lease.expiresAt)} (TTL ${lease.ttlSeconds}s)`}>
                    {overdue ? "0s (expiring)" : formatDuration(remainingMs)}
                  </td>
                  <td>{lease.renewals.length === 0 ? <span className="locks-none">-</span> : `${lease.renewals.length}\u00d7 (last by ${lease.renewals.at(-1)?.by})`}</td>
                  <td className="locks-time">{timeOfDay(lease.claimedAt)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Section>

      {view.ended.length > 0 && (
        <Section title="Released and expired" aside={plural(view.ended.length, "claim")}>
          <table className="locks-table locks-ended">
            <thead>
              <tr><th>Holder</th><th>Target</th><th>Kind</th><th>Mode</th><th>Ended</th><th>Held</th></tr>
            </thead>
            <tbody>
              {view.ended.map((lease) => (
                <tr key={lease.id} data-lease-id={lease.id}>
                  <td><Owner state={state} id={lease.agentId} onSelect={onSelectAgent} /></td>
                  <td className="mono">{lease.target}</td>
                  <td>{lease.kind}</td>
                  <td><Mode exclusive={lease.exclusive} /></td>
                  <td>
                    <LeaseEnd lease={lease} /> <span className="locks-time">{lease.endedAt ? timeOfDay(lease.endedAt) : ""}</span>
                  </td>
                  <td className="mono">{formatDuration(Date.parse(lease.endedAt ?? lease.claimedAt) - Date.parse(lease.claimedAt))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {view.denials.length > 0 && (
        <Section title="Denied" aside={plural(view.denials.length, "request")}>
          <table className="locks-table locks-denied">
            <thead>
              <tr><th>Agent</th><th>Operation</th><th>Target</th><th>Mode</th><th>Reason</th><th>Held by</th><th>At</th></tr>
            </thead>
            <tbody>
              {view.denials.map((denial) => (
                <tr key={denial.seq}>
                  <td><Owner state={state} id={denial.agentId} onSelect={onSelectAgent} /></td>
                  <td>{denial.operation}</td>
                  <td className="mono">{denial.target ?? denial.leaseId ?? "-"}</td>
                  <td><Mode exclusive={denial.exclusive} /></td>
                  <td>{denial.reason}</td>
                  <td>
                    {denial.conflicts.length === 0
                      ? <span className="locks-none">-</span>
                      : denial.conflicts.map((conflict) => (
                          <div key={conflict.leaseId}>
                            <Owner state={state} id={conflict.agentId} onSelect={onSelectAgent} /> <span className="mono locks-time">{conflict.target}</span>
                          </div>
                        ))}
                  </td>
                  <td className="locks-time">{timeOfDay(denial.ts)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}

      {view.commitRejections.length > 0 && (
        <Section title="Rejected commits" aside={plural(view.commitRejections.length, "commit")}>
          <table className="locks-table locks-commits">
            <thead>
              <tr><th>Agent</th><th>Path</th><th>Leased by</th><th>Lease target</th><th>At</th></tr>
            </thead>
            <tbody>
              {view.commitRejections.flatMap((rejection) =>
                rejection.conflicts.map((conflict, index) => (
                  <tr key={`${rejection.seq}:${index}`}>
                    <td><Owner state={state} id={rejection.agentId} onSelect={onSelectAgent} /></td>
                    <td className="mono">{conflict.path}</td>
                    <td><Owner state={state} id={conflict.agentId} onSelect={onSelectAgent} /></td>
                    <td className="mono">{conflict.target}</td>
                    <td className="locks-time">{timeOfDay(rejection.ts)}</td>
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </Section>
      )}
    </div>
  );
}
