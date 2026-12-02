/**
 * A small run with every kind of message the dashboard shows: task briefs and handoffs, direct
 * messages with a reply, a broadcast one recipient never read, mail to the orchestrator read by a
 * planner pass, a refused send, the user's messages to agents (acknowledged, interrupting, dropped),
 * feedback the planner forwarded, a task request, system notices and a shared decision.
 * `scaledMessagingEvents` adds many workers and messages for performance checks.
 */
import type { RunEvent, TaskSpec } from "../../../src/events/types.js";

export const RUN_ID = "20261019-090000-messaging-fixture";
const T0 = Date.parse("2026-10-19T09:00:00.000Z");

export function at(seconds: number): string {
  return new Date(T0 + seconds * 1000).toISOString();
}

function task(id: string, title: string, revision = 1, request?: string): TaskSpec {
  return { id, title, objective: title, ownedPaths: [`src/${id}/**`], dependsOn: [], definitionOfDone: ["tests pass"], budget: {}, profile: "worker", revision, ...(request ? { request } : {}) };
}

type Draft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq" | "ts"> & { at: number } : never) : never;

const WORKER = { backend: "claude-code", model: "claude-opus-5-5" } as const;
const PLANNER = { backend: "codex", model: "gpt-6-astra" } as const;
const SEND = "mcp__octoswarm-coordination__send";

function worker(at: number, taskId: string, title: string, backend: { backend: string; model: string } = WORKER): Draft[] {
  const agentId = `${taskId}-a1`;
  return [
    { at, type: "task_status", taskId, status: "running", agentId, attempt: 1 },
    { at, type: "agent_spawned", agentId, parentId: "orchestrator", role: "worker", ...backend, title, taskId, brief: `# ${title}\n\nObjective: ${title}.\n\nDefinition of done: tests pass.` },
  ];
}

function finish(at: number, agentId: string, taskId: string, summary: string): Draft[] {
  return [
    { at, type: "agent_finished", agentId, status: "done", summary },
    { at, type: "handoff", agentId, taskId, kind: "handoff", content: `## Summary\n\n${summary}` },
    { at, type: "task_status", taskId, status: "done" },
  ];
}

const DRAFTS: Draft[] = [
  { at: 0, type: "run_started", runId: RUN_ID, goal: "Messaging fixture: an items API, its web UI and docs", title: "Items app", repo: "~/code/items", baseSha: "abc1234def56", integrationBranch: `octoswarm/${RUN_ID}/integration`, budget: {} },
  { at: 0, type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" },
  { at: 1, type: "agent_spawned", agentId: "planner-1", parentId: "orchestrator", role: "planner", ...PLANNER, title: "Initial plan", brief: "# Initial plan\n\nSplit the goal into tasks." },
  { at: 30, type: "agent_finished", agentId: "planner-1", status: "done" },
  { at: 30, type: "plan_revised", revision: 1, trigger: "Initial planning.", agentId: "planner-1", summary: "Three parallel tasks.", added: ["api", "ui", "docs"], cancelled: [], goalComplete: false, tasks: [task("api", "Build the items API"), task("ui", "Build the web UI"), task("docs", "Write the docs")] },
  ...worker(31, "api", "Build the items API"),
  ...worker(31, "ui", "Build the web UI", PLANNER),
  ...worker(31, "docs", "Write the docs"),
  { at: 40, type: "tool_call", agentId: "ui-a1", callId: "c1", name: SEND, input: JSON.stringify({ to: "api", subject: "GET /items response shape?", body: "Is it {items, nextCursor}?" }) },
  { at: 40, type: "message_rejected", from: "ui-a1", to: "api", subject: "GET /items response shape?", reason: 'unknown recipient "api" (use an agent id, "orchestrator" or "all")' },
  { at: 40, type: "tool_result", agentId: "ui-a1", callId: "c1", ok: false, output: 'not_found: unknown recipient "api" (use an agent id, "orchestrator" or "all")' },
  { at: 41, type: "message_sent", messageId: "m1", from: "ui-a1", to: "api-a1", delivery: "direct", recipients: ["api-a1"], subject: "GET /items response shape?", body: "Is it {items, nextCursor}? I need it for the list view.", threadKey: "api-a1,ui-a1|get /items response shape?" },
  { at: 50, type: "message_read", messageId: "m1", agentId: "api-a1", from: "ui-a1", threadKey: "api-a1,ui-a1|get /items response shape?" },
  { at: 55, type: "message_sent", messageId: "m2", from: "api-a1", to: "ui-a1", delivery: "direct", recipients: ["ui-a1"], subject: "Re: GET /items response shape?", body: "Yes: { items: Item[], nextCursor?: string }.", threadKey: "api-a1,ui-a1|get /items response shape?" },
  { at: 60, type: "message_read", messageId: "m2", agentId: "ui-a1", from: "api-a1", threadKey: "api-a1,ui-a1|get /items response shape?" },
  { at: 70, type: "message_sent", messageId: "m3", from: "api-a1", to: "all", delivery: "broadcast", recipients: ["ui-a1", "docs-a1", "orchestrator"], subject: "Schema frozen", body: "The item schema will not change again in this run.", threadKey: "all,api-a1|schema frozen" },
  { at: 75, type: "message_read", messageId: "m3", agentId: "ui-a1", from: "api-a1", threadKey: "all,api-a1|schema frozen" },
  { at: 80, type: "user_steer", steerId: "s1", agentId: "ui-a1", text: "Use pnpm, not npm.", source: "ui", by: { via: "dashboard", user: "hileamlak" } },
  { at: 84, type: "steer_delivered", steerId: "s1", agentId: "ui-a1", method: "hook" },
  { at: 86, type: "message", agentId: "ui-a1", role: "assistant", text: "Switching to pnpm." },
  { at: 90, type: "message_sent", messageId: "m4", from: "api-a1", to: "orchestrator", delivery: "orchestrator", recipients: ["orchestrator"], subject: "Test defect: duplicate ids in fixtures/items.json", body: "Two fixtures share id 7, so the uniqueness test can never pass.", threadKey: "api-a1,orchestrator|test defect: duplicate ids in fixtures/items.json" },
  { at: 95, type: "user_steer", steerId: "s2", agentId: "planner", text: "Drop the CSV export; users want JSON only.", source: "ui" },
  { at: 100, type: "agent_spawned", agentId: "ui-a1/x1", parentId: "ui-a1", role: "subagent", ...PLANNER, title: "Review form validation", taskId: "ui" },
  ...finish(110, "docs-a1", "docs", "Docs written for the items API."),
  { at: 112, type: "user_steer", steerId: "s3", agentId: "docs-a1", text: "Also add a FAQ page.", source: "cli" },
  { at: 113, type: "steer_dropped", steerId: "s3", reason: "its attempt ended before the message reached it" },
  { at: 120, type: "agent_spawned", agentId: "planner-2", parentId: "orchestrator", role: "planner", ...PLANNER, title: "Plan revision 2", brief: "# Plan revision 2" },
  { at: 150, type: "agent_finished", agentId: "planner-2", status: "done" },
  {
    at: 150,
    type: "plan_revised",
    revision: 2,
    trigger: "The user sent feedback. Agents wrote to the orchestrator.",
    agentId: "planner-2",
    summary: "Fix the fixture; tell the API worker to drop CSV.",
    added: ["fix-fixture"],
    cancelled: [],
    goalComplete: false,
    tasks: [task("fix-fixture", "Fix duplicate fixture ids", 2)],
    feedback: ["s2"],
    mail: ["m3", "m4"],
    forwards: [{ steerId: "f1", agentId: "api-a1", text: "The user dropped the CSV export: remove /export.csv and keep JSON only." }],
  },
  { at: 150, type: "message_read", messageId: "m3", agentId: "orchestrator", from: "api-a1", threadKey: "all,api-a1|schema frozen" },
  { at: 150, type: "message_read", messageId: "m4", agentId: "orchestrator", from: "api-a1", threadKey: "api-a1,orchestrator|test defect: duplicate ids in fixtures/items.json" },
  { at: 152, type: "steer_delivered", steerId: "f1", agentId: "api-a1", method: "hook" },
  { at: 155, type: "message", agentId: "api-a1", role: "assistant", text: "Removing the CSV route." },
  ...worker(156, "fix-fixture", "Fix duplicate fixture ids"),
  { at: 160, type: "user_steer", steerId: "s4", agentId: "api-a1", text: "Stop: keep the v1 route names.", interrupt: true, source: "ui" },
  { at: 161, type: "steer_delivered", steerId: "s4", agentId: "api-a1", method: "interrupt" },
  { at: 170, type: "message_sent", messageId: "m5", from: "orchestrator", to: "fix-fixture-a1", delivery: "direct", recipients: ["fix-fixture-a1"], subject: "Claims carried over from your earlier attempt", body: "You now hold these claims; renew or release them by the new id.\n- L9: exclusive path \"fixtures/**\"", threadKey: "fix-fixture-a1,orchestrator|claims carried over from your earlier attempt" },
  { at: 172, type: "message_read", messageId: "m5", agentId: "fix-fixture-a1", from: "orchestrator", threadKey: "fix-fixture-a1,orchestrator|claims carried over from your earlier attempt" },
  { at: 175, type: "continuation_requested", agentId: "ui-a1", reason: "unfinished", continuation: 1, max: 2, sessionId: "sess-ui", message: "You ended your turn but said the form is not finished. Continue." },
  { at: 180, type: "user_steer", steerId: "s5", agentId: "planner", text: "Add JSON export tests\n\nCover the JSON export end to end.", source: "ui", task: { title: "Add JSON export tests", description: "Cover the JSON export end to end.", mode: "planner" } },
  { at: 200, type: "agent_spawned", agentId: "planner-3", parentId: "orchestrator", role: "planner", ...PLANNER, title: "Plan revision 3", brief: "# Plan revision 3" },
  { at: 220, type: "agent_finished", agentId: "planner-3", status: "done" },
  { at: 220, type: "plan_revised", revision: 3, trigger: "The user asked for a task.", agentId: "planner-3", summary: "Add the requested tests.", added: ["json-tests"], cancelled: [], goalComplete: false, tasks: [task("json-tests", "Add JSON export tests", 3, "s5")], feedback: ["s5"] },
  ...worker(221, "json-tests", "Add JSON export tests"),
  { at: 230, type: "memory_write", agentId: "api-a1", kind: "decision", file: "decisions.md", text: "[api] Use cursor pagination for every list endpoint.", taskId: "api" },
  { at: 238, type: "message_sent", messageId: "m6", from: "ui-a1", to: "api-a1", delivery: "direct", recipients: ["api-a1"], subject: "Can you add ?limit=", body: "The list view wants a page size.", threadKey: "api-a1,ui-a1|can you add ?limit=" },
  ...finish(240, "api-a1", "api", "Items API with cursor pagination."),
  ...finish(242, "ui-a1", "ui", "Web UI with list and form views."),
  ...finish(244, "fix-fixture-a1", "fix-fixture", "Fixture ids are unique."),
  ...finish(246, "json-tests-a1", "json-tests", "JSON export covered."),
  { at: 250, type: "run_finished", status: "completed", reason: "goal complete" },
];

function sequence(drafts: Draft[]): RunEvent[] {
  return drafts
    .map((draft, index) => ({ draft, index }))
    .sort((a, b) => a.draft.at - b.draft.at || a.index - b.index)
    .map(({ draft: { at: seconds, ...rest } }, index) => ({ ...rest, seq: index + 1, ts: at(seconds) }) as RunEvent);
}

export function messagingFixtureEvents(): RunEvent[] {
  return sequence(DRAFTS);
}

/** The story plus `workers` extra workers exchanging `messages` direct messages and broadcasts, most of them read. */
export function scaledMessagingEvents(workers: number, messages: number): RunEvent[] {
  let seed = 7;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const extra: Draft[] = [];
  const ids: string[] = [];
  for (let index = 0; index < workers; index++) {
    const taskId = `lane-${index}`;
    ids.push(`${taskId}-a1`);
    extra.push({ at: 32, type: "task_created", task: task(taskId, `Lane ${index}`) });
    extra.push(...worker(32, taskId, `Lane ${index}`));
  }
  for (let index = 0; index < messages && ids.length > 1; index++) {
    const from = ids[Math.floor(random() * ids.length)] ?? "";
    const broadcast = random() < 0.05;
    const to = broadcast ? "all" : (ids.filter((id) => id !== from)[Math.floor(random() * (ids.length - 1))] ?? "");
    const recipients = broadcast ? ids.filter((id) => id !== from).slice(0, 20) : [to];
    const second = 33 + (index / messages) * 200;
    const subject = `Lane note ${index}`;
    const threadKey = `${[from, to].sort().join(",")}|${subject.toLowerCase()}`;
    extra.push({ at: second, type: "message_sent", messageId: `x${index}`, from, to, delivery: broadcast ? "broadcast" : "direct", recipients, subject, body: `Message ${index} from ${from}.`, threadKey });
    for (const recipient of recipients) if (random() < 0.7) extra.push({ at: second + 1, type: "message_read", messageId: `x${index}`, agentId: recipient, from, threadKey });
  }
  for (const id of ids) extra.push(...finish(248, id, id.slice(0, -3), "Lane done."));
  return sequence([...DRAFTS, ...extra]);
}
