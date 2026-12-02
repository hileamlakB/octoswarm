/**
 * A small run that exercises every coordination event: direct, broadcast and orchestrator mail,
 * reads, path and task leases, a heartbeat renewal, expiry, release, a denied claim and a rejected
 * commit. `run/events.jsonl` is this list serialized, for browser smoke checks of the tracker.
 */
import type { RunEvent, TaskSpec } from "../../../src/events/types.js";

export const RUN_ID = "20261017-100000-coordination-fixture";
const T0 = Date.parse("2026-10-17T10:00:00.000Z");

export function at(seconds: number): string {
  return new Date(T0 + seconds * 1000).toISOString();
}

function task(id: string, title: string, ownedPaths: string[]): TaskSpec {
  return { id, title, objective: title, ownedPaths, dependsOn: [], definitionOfDone: ["tests pass"], budget: { maxMinutes: 30 }, profile: "worker", revision: 1 };
}

type Draft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq" | "ts"> & { at: number } : never) : never;

const DRAFTS: Draft[] = [
  { at: 0, type: "run_started", runId: RUN_ID, goal: "Coordination fixture: two workers share an API contract", repo: "~/code/fixture", baseSha: "abc1234def56", integrationBranch: `octoswarm/${RUN_ID}/integration`, concurrency: 2, budget: {} },
  { at: 0, type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
  { at: 1, type: "task_created", task: task("api", "Build the API", ["src/api/**"]) },
  { at: 1, type: "task_created", task: task("ui", "Build the UI", ["ui/**"]) },
  { at: 2, type: "agent_spawned", agentId: "w-api", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "claude-opus-5-5", title: "Build the API", taskId: "api", brief: "Build the API" },
  { at: 2, type: "agent_spawned", agentId: "w-ui", parentId: "orchestrator", role: "worker", backend: "codex", model: "gpt-6-astra", title: "Build the UI", taskId: "ui", brief: "Build the UI" },
  { at: 3, type: "agent_spawned", agentId: "w-api.1", parentId: "w-api", role: "subagent", backend: "claude-code", model: "claude-opus-5-5", title: "Write handlers" },
  { at: 4, type: "message", agentId: "w-api", role: "assistant", text: "I will claim src/api before editing it." },
  { at: 10, type: "lease_claimed", leaseId: "L1", agentId: "w-api", sessionId: "s-api", target: "src/api/**", kind: "path", exclusive: true, ttlSeconds: 120, expiresAt: at(130) },
  { at: 12, type: "lease_claimed", leaseId: "L2", agentId: "w-ui", sessionId: "s-ui", target: "ui", kind: "task", exclusive: true, ttlSeconds: 60, expiresAt: at(72) },
  { at: 14, type: "lease_denied", agentId: "w-ui", operation: "claim", target: "src/api/types.ts", kind: "path", exclusive: true, reason: "src/api/types.ts overlaps an exclusive claim", conflicts: [{ leaseId: "L1", agentId: "w-api", target: "src/api/**", kind: "path", exclusive: true, expiresAt: at(130) }] },
  { at: 20, type: "message_sent", messageId: "m1", from: "w-ui", to: "w-api", delivery: "direct", recipients: ["w-api"], subject: "API types", body: "Could you export the Order type from src/api/types.ts?", threadKey: "w-api,w-ui|api types" },
  { at: 25, type: "message_read", messageId: "m1", agentId: "w-api", from: "w-ui", threadKey: "w-api,w-ui|api types" },
  { at: 30, type: "message_sent", messageId: "m2", from: "w-api", to: "w-ui", delivery: "direct", recipients: ["w-ui"], subject: "Re: API types", body: "Exported. It is in src/api/types.ts now.", threadKey: "w-api,w-ui|api types" },
  { at: 32, type: "message_sent", messageId: "m3", from: "w-api", to: "all", delivery: "broadcast", recipients: ["orchestrator", "w-ui"], subject: "Schema frozen", body: "The order schema will not change again in this run.", threadKey: "all,w-api|schema frozen" },
  { at: 34, type: "message_read", messageId: "m3", agentId: "orchestrator", from: "w-api", threadKey: "all,w-api|schema frozen" },
  { at: 36, type: "message_sent", messageId: "m4", from: "w-ui", to: "orchestrator", delivery: "orchestrator", recipients: ["orchestrator"], subject: "Scope question", body: "Is the settings page in scope?", threadKey: "orchestrator,w-ui|scope question" },
  { at: 38, type: "message_sent", messageId: "m5", from: "orchestrator", to: "w-ui", delivery: "direct", recipients: ["w-ui"], subject: "Re: Scope question", body: "No, leave it for a later task.", threadKey: "orchestrator,w-ui|scope question" },
  { at: 40, type: "lease_claimed", leaseId: "L3", agentId: "w-ui", sessionId: "s-ui", target: "ui/**", kind: "path", exclusive: false, ttlSeconds: 300, expiresAt: at(340) },
  { at: 70, type: "lease_renewed", leaseId: "L1", agentId: "w-api", target: "src/api/**", expiresAt: at(190), by: "heartbeat" },
  { at: 72, type: "lease_expired", leaseId: "L2", agentId: "w-ui", target: "ui", expiredAt: at(72) },
  { at: 80, type: "commit_rejected", agentId: "w-ui", taskId: "ui", paths: ["src/api/types.ts", "ui/app.tsx"], conflicts: [{ path: "src/api/types.ts", leaseId: "L1", agentId: "w-api", target: "src/api/**", kind: "path", exclusive: true, expiresAt: at(190) }] },
  { at: 90, type: "lease_released", leaseId: "L1", agentId: "w-api", target: "src/api/**", reason: "released" },
  { at: 95, type: "agent_activity", agentId: "w-ui", activity: "Editing ui/app.tsx" },
];

export function coordinationFixtureEvents(): RunEvent[] {
  return DRAFTS.map(({ at: seconds, ...rest }, index) => ({ ...rest, seq: index + 1, ts: at(seconds) }) as RunEvent);
}

export function coordinationFixtureJsonl(): string {
  return coordinationFixtureEvents().map((event) => JSON.stringify(event)).join("\n") + "\n";
}
