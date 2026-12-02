import type { BackendCount, CheckGroup, ProjectStatus, ResourceStats } from "../../../src/projects/types";
import { weakestGroup } from "../../../src/projects/types";
import { backendIdentity } from "../lib/backends";
import { formatBytes, formatCpu, projectDisplayStatus, projectStatusLabel } from "../lib/format";
import { StatusText } from "./primitives";

export function ProjectStatusCell({ status, detail }: { status: ProjectStatus; detail?: string }) {
  return (
    <div className="cell-stack">
      <StatusText status={projectDisplayStatus(status)} live={status === "needs-you"}>{projectStatusLabel(status)}</StatusText>
      {detail && (
        <span className="cell-sub" title={detail}>
          {detail}
        </span>
      )}
    </div>
  );
}

/** Running count, then one chip per backend: swatch, short mark and how many agents. */
export function AgentsCell({ agents, active }: { agents: { running: number; total: number; backends: BackendCount[] }; active: boolean }) {
  if (agents.total === 0) return <span className="cell-none">{"\u2013"}</span>;
  return (
    <div className="agents-cell">
      {agents.backends.map((item) => {
        const identity = backendIdentity(item.backend);
        const shown = active ? item.running : item.total;
        const models = item.models.length > 0 ? ` (${item.models.join(", ")})` : "";
        return (
          <span
            key={item.backend}
            className={`agent-chip${active && item.running > 0 ? " is-running" : ""}`}
            title={`${identity.label}${models}: ${item.running} running, ${item.total} total`}
          >
            <span className={`backend-swatch tint-${identity.tint}`} aria-hidden="true" />
            <span className="agent-chip-mark">{identity.mark}</span>
            <span className="agent-chip-count">{shown}</span>
          </span>
        );
      })}
    </div>
  );
}

function tone(pass: number, total: number): string {
  if (total === 0) return "is-queued";
  return pass === total ? "is-done" : "is-failed";
}

export function ChecksCell({ groups }: { groups?: readonly CheckGroup[] }) {
  const weakest = groups ? weakestGroup(groups) : undefined;
  if (!groups || !weakest) return <span className="cell-none">{"\u2013"}</span>;
  return (
    <span className={`checks-cell ${tone(weakest.pass, weakest.total)}`} title={groups.map((group) => `${group.name} ${group.pass}/${group.total}`).join(", ")}>
      {weakest.pass}/{weakest.total}
    </span>
  );
}

/** Groups as rows, items (e.g. milestones) as columns. */
export function ChecksGrid({ groups }: { groups: readonly CheckGroup[] }) {
  const ids = [...new Set(groups.flatMap((group) => group.items.map((item) => item.id)))].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  return (
    <div className="checks-grid-wrap">
      <table className="data-table checks-grid">
        <thead>
          <tr>
            <th />
            {ids.map((id) => (
              <th key={id} className="num">
                {id}
              </th>
            ))}
            <th className="num">Total</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => (
            <tr key={group.name}>
              <th scope="row">{group.name}</th>
              {ids.map((id) => {
                const item = group.items.find((entry) => entry.id === id);
                return (
                  <td key={id} className="num">
                    {item ? <span className={`check-pill ${tone(item.pass, item.total)}`}>{item.pass}/{item.total}</span> : <span className="cell-none">{"\u2013"}</span>}
                  </td>
                );
              })}
              <td className="num">
                <span className={`check-pill ${tone(group.pass, group.total)}`}>
                  {group.pass}/{group.total}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function sumStats(stats: (ResourceStats | undefined)[]): ResourceStats | undefined {
  const present = stats.filter((item): item is ResourceStats => item !== undefined);
  if (present.length === 0) return undefined;
  return { cpuPct: present.reduce((sum, item) => sum + item.cpuPct, 0), memBytes: present.reduce((sum, item) => sum + item.memBytes, 0) };
}

/** CPU and memory, e.g. "12% 340 MB". */
export function StatsText({ stats }: { stats?: ResourceStats }) {
  if (!stats) return null;
  return (
    <span className="res-stats" title="CPU and memory of the process tree or container">
      <span>{formatCpu(stats.cpuPct)}</span>
      <span>{formatBytes(stats.memBytes)}</span>
    </span>
  );
}
