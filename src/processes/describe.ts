/** Wording for reaped processes, shared with the UI, so this file imports nothing from Node. */

export interface ReapSummary {
  processes: number;
  forced: number;
  freedBytes: number;
  heaviest: { name: string; rssBytes: number }[];
  containers?: string[];
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export interface RunawaySummary {
  name: string;
  kind: "heavy" | "agent";
  reason: "memory" | "estimate" | "timeout" | "hung";
  bytes: number;
  limitBytes?: number;
  durationMs: number;
  limitMs?: number;
}

const minutes = (ms: number): string => `${Math.max(1, Math.round(ms / 60_000))} min`;

/** "godot: 16.0 GB, over the 10.0 GB limit" / "godot: ran 31 min, limit 30 min" / "godot: hung 12 min under memory pressure". */
export function describeRunaway(reap: RunawaySummary): string {
  const used = formatBytes(reap.bytes);
  if (reap.reason === "memory") return `${reap.name}: ${used}, over the ${formatBytes(reap.limitBytes ?? 0)} ${reap.kind === "agent" ? "per-agent" : "per-command"} limit`;
  if (reap.reason === "estimate") return `${reap.name}: ${used}, several times its usual ${formatBytes(reap.limitBytes ?? 0)}, under severe memory pressure`;
  if (reap.reason === "timeout") return `${reap.name}: ran ${minutes(reap.durationMs)}, limit ${minutes(reap.limitMs ?? 0)}`;
  return `${reap.name}: hung ${minutes(reap.limitMs ?? 0)} under memory pressure (${used})`;
}

/** "3 processes (blender 2.1 GB, godot 600 MB), 2.9 GB freed, 1 container removed". */
export function describeReap(report: ReapSummary): string {
  const parts = [`${report.processes} ${report.processes === 1 ? "process" : "processes"}`];
  if (report.heaviest.length > 0) parts[0] += ` (${report.heaviest.map((item) => `${item.name} ${formatBytes(item.rssBytes)}`).join(", ")})`;
  if (report.freedBytes > 0) parts.push(`${formatBytes(report.freedBytes)} freed`);
  if (report.forced > 0) parts.push(`${report.forced} needed SIGKILL`);
  const containers = report.containers?.length ?? 0;
  if (containers > 0) parts.push(`${containers} ${containers === 1 ? "container" : "containers"} removed`);
  return parts.join(", ");
}
