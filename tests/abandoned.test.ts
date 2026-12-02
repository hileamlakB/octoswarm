import { describe, expect, it } from "vitest";
import type { RunEvent, TaskSpec } from "../src/events/types.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { attemptStatus, attemptsOf, classifyAttempts } from "../src/state/abandoned.js";
import { foldEvents } from "../src/state/run-state.js";
import { buildFlowEdges } from "../ui/src/lib/flows.js";
import { buildGraphModel, drawnParentOf, layoutGraph, lineageOf } from "../ui/src/lib/graphModel.js";
import { readHideAbandoned, writeHideAbandoned, type KeyValueStore } from "../ui/src/lib/graphPrefs.js";
import { attemptLabel, buildMessageFeed, conversationKey, foldMessagesOf, hideMessagesOf, messagesBetween } from "../ui/src/lib/messages.js";

const RUN = "r1";
const T0 = Date.parse("2026-10-18T10:00:00.000Z");

/** Events with seq and ts filled in, one second apart. */
function run(build: (b: Builder) => void): RunEvent[] {
  const b = new Builder();
  build(b);
  return b.events;
}

class Builder {
  readonly events: RunEvent[] = [];
  constructor() {
    this.push({ type: "run_started", runId: RUN, goal: "g", repo: "/repo", baseSha: "base", integrationBranch: `octoswarm/${RUN}/integration`, budget: {} });
    this.push({ type: "agent_spawned", agentId: "orchestrator", role: "orchestrator", backend: "octoswarm", model: "plan-in-code", title: "Orchestrator" });
  }
  push(event: Record<string, unknown>): this {
    const seq = this.events.length + 1;
    this.events.push({ seq, ts: new Date(T0 + seq * 1000).toISOString(), ...event } as RunEvent);
    return this;
  }
  tasks(...specs: (string | [string, { taskId: string; agentId: string }])[]): this {
    const tasks: TaskSpec[] = specs.map((entry) => {
      const [id, parent] = typeof entry === "string" ? [entry, undefined] : entry;
      return { id, title: id, objective: id, ownedPaths: [], dependsOn: [], definitionOfDone: [], budget: {}, profile: "worker", revision: 1, ...(parent ? { parent } : {}) } as TaskSpec;
    });
    return this.push({ type: "plan_revised", revision: 1, trigger: "start", agentId: "planner-1", summary: "", added: tasks.map((task) => task.id), cancelled: [], goalComplete: false, tasks });
  }
  attempt(taskId: string, n: number, parentId = "orchestrator"): this {
    const agentId = `${taskId}-a${n}`;
    this.push({ type: "task_status", taskId, status: "running", agentId, attempt: n });
    return this.push({ type: "agent_spawned", agentId, parentId, role: "worker", backend: "claude-code", model: "m", title: taskId, taskId, worktree: `/wt/${RUN}/${taskId}`, branch: `octoswarm/${RUN}/${taskId}`, brief: `do ${taskId}`, managed: parentId !== "orchestrator" });
  }
  subagent(id: string, parentId: string): this {
    return this.push({ type: "agent_spawned", agentId: id, parentId, role: "subagent", backend: "claude-code", model: "m", title: id });
  }
  finish(agentId: string, status: string): this {
    return this.push({ type: "agent_finished", agentId, status });
  }
  status(taskId: string, status: string, reason?: string): this {
    return this.push({ type: "task_status", taskId, status, ...(reason ? { reason } : {}) });
  }
  merge(taskId: string, kind: "merge_succeeded" | "merge_conflict" | "merge_skipped", into?: string): this {
    const fields = { taskId, agentId: `${taskId}-a1`, branch: `octoswarm/${RUN}/${taskId}`, branchSha: "b", baseSha: "a", ...(into ? { into } : {}) };
    this.push({ type: "merge_started", ...fields, files: ["f"] });
    if (kind === "merge_succeeded") return this.push({ type: kind, ...fields, sha: "m", files: ["f"], commits: 1 });
    if (kind === "merge_conflict") return this.push({ type: kind, ...fields, conflictFiles: ["f"] });
    return this.push({ type: kind, ...fields, reason: "already contained" });
  }
  /** A failed task with one finished attempt. */
  failed(taskId: string): this {
    return this.attempt(taskId, 1).finish(`${taskId}-a1`, "failed").status(taskId, "failed", "gave up");
  }
}

const verdict = (events: RunEvent[], taskId: string) => classifyAttempts(foldEvents(events)).tasks.get(taskId);

describe("classifying attempts", () => {
  it("abandons a failed task's attempts that nothing continued, merged or claimed, and hides what they spawned", () => {
    const events = run((b) => b.tasks("t1", "t2").attempt("t1", 1).subagent("t1-sub", "t1-a1").finish("t1-sub", "done").finish("t1-a1", "failed").status("t1", "failed", "gave up").attempt("t2", 1));
    const result = classifyAttempts(foldEvents(events));
    expect(result.tasks.get("t1")).toMatchObject({ abandoned: true, agentIds: ["t1-a1"], branch: `octoswarm/${RUN}/t1` });
    expect(result.attempts.get("t1-a1")).toEqual({ abandoned: true });
    expect([...result.hidden].sort()).toEqual(["t1-a1", "t1-sub"]);
    expect(result.attempts.get("t2-a1")).toEqual({ abandoned: false, reason: "active" });
  });

  it("never abandons a continued attempt: an interrupted attempt queued to resume, or one a later attempt continues", () => {
    const queued = run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "interrupted").status("t1", "queued"));
    expect(classifyAttempts(foldEvents(queued)).attempts.get("t1-a1")).toEqual({ abandoned: false, reason: "active" });

    const continued = run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "failed").status("t1", "queued").attempt("t1", 2));
    const result = classifyAttempts(foldEvents(continued));
    expect(result.attempts.get("t1-a1")).toEqual({ abandoned: false, reason: "continued" });
    expect(result.attempts.get("t1-a2")).toEqual({ abandoned: false, reason: "active" });
    expect(result.hidden.size).toBe(0);
  });

  it("abandons a whole chain once its last attempt is abandoned too", () => {
    const events = run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "failed").status("t1", "queued").attempt("t1", 2).finish("t1-a2", "failed").status("t1", "failed"));
    const result = classifyAttempts(foldEvents(events));
    expect(result.attempts.get("t1-a1")).toEqual({ abandoned: true });
    expect(result.attempts.get("t1-a2")).toEqual({ abandoned: true });
  });

  it("keeps merged work: done tasks, merged or already-contained branches, and conflicts the planner is asked to merge", () => {
    expect(verdict(run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "done").merge("t1", "merge_succeeded").status("t1", "done")), "t1")).toMatchObject({ abandoned: false, reason: "done" });
    expect(verdict(run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "done").merge("t1", "merge_succeeded").status("t1", "failed", "final check failed")), "t1")).toMatchObject({ abandoned: false, reason: "merged" });
    expect(verdict(run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "done").merge("t1", "merge_skipped").status("t1", "cancelled")), "t1")).toMatchObject({ abandoned: false, reason: "merged" });
    expect(verdict(run((b) => b.tasks("t1").attempt("t1", 1).finish("t1-a1", "done").merge("t1", "merge_conflict").status("t1", "failed", "merge conflict")), "t1")).toMatchObject({ abandoned: false, reason: "conflict" });
  });

  it("keeps a parent whose managed child merged into it, or whose child is still unsettled", () => {
    const merged = run((b) =>
      b
        .tasks("p", ["c", { taskId: "p", agentId: "p-a1" }])
        .attempt("p", 1)
        .attempt("c", 1, "p-a1")
        .finish("c-a1", "done")
        .merge("c", "merge_succeeded", `octoswarm/${RUN}/p`)
        .status("c", "done")
        .finish("p-a1", "failed")
        .status("p", "failed"),
    );
    expect(verdict(merged, "p")).toMatchObject({ abandoned: false, reason: "merged-children" });

    const running = run((b) => b.tasks("p", ["c", { taskId: "p", agentId: "p-a1" }]).attempt("p", 1).attempt("c", 1, "p-a1").finish("p-a1", "failed").status("p", "failed"));
    expect(verdict(running, "p")).toMatchObject({ abandoned: false, reason: "children" });

    const both = run((b) => b.tasks("p", ["c", { taskId: "p", agentId: "p-a1" }]).attempt("p", 1).attempt("c", 1, "p-a1").finish("c-a1", "cancelled").status("c", "cancelled").finish("p-a1", "failed").status("p", "failed"));
    const result = classifyAttempts(foldEvents(both));
    expect(result.tasks.get("p")?.abandoned).toBe(true);
    expect(result.tasks.get("c")?.abandoned).toBe(true);
    expect(result.hidden.has("c-a1")).toBe(true);
  });

  it("keeps an attempt holding an unexpired claim", () => {
    const events = run((b) =>
      b
        .tasks("t1")
        .attempt("t1", 1)
        .push({ type: "lease_claimed", leaseId: "l1", agentId: "t1-a1", sessionId: "s", target: "src/a.ts", kind: "path", exclusive: true, ttlSeconds: 600, expiresAt: new Date(T0 + 600_000).toISOString() })
        .finish("t1-a1", "failed")
        .status("t1", "failed"),
    );
    const state = foldEvents(events);
    expect(classifyAttempts(state).tasks.get("t1")).toMatchObject({ abandoned: false, reason: "claims" });
    expect(classifyAttempts(state, { nowMs: T0 + 601_000 }).tasks.get("t1")?.abandoned).toBe(true);
  });

  it("keeps tasks the planner accepted, retried or that are still working", () => {
    expect(verdict(run((b) => b.tasks("t1").failed("t1").status("t1", "gating")), "t1")).toMatchObject({ abandoned: false, reason: "active" });
    expect(verdict(run((b) => b.tasks("t1").failed("t1").status("t1", "queued")), "t1")).toMatchObject({ abandoned: false, reason: "active" });
    expect(verdict(run((b) => b.tasks("t1").attempt("t1", 1).status("t1", "failed")), "t1")).toMatchObject({ abandoned: false, reason: "running" });
  });
});

describe("replaying pruned attempts", () => {
  const pruned = (b: Builder): Builder =>
    b.tasks("t1").failed("t1").push({ type: "attempt_pruned", taskId: "t1", agentIds: ["t1-a1"], worktree: `/wt/${RUN}/t1`, branch: `octoswarm/${RUN}/t1`, branchSha: "abc", bytes: 2048, by: "orchestrator" });

  it("marks the task and its attempts as having no worktree, and stays abandoned", () => {
    const state = foldEvents(run(pruned));
    expect(state.tasks["t1"]?.pruned).toMatchObject({ worktree: `/wt/${RUN}/t1`, branchSha: "abc", bytes: 2048 });
    expect(state.agents["t1-a1"]?.worktreePruned).toBe(true);
    expect(classifyAttempts(state).hidden.has("t1-a1")).toBe(true);
  });

  it("clears the mark when the worktree is recreated, and records a deleted branch", () => {
    const restored = foldEvents(run((b) => pruned(b).push({ type: "worktree_restored", taskId: "t1", worktree: `/wt/${RUN}/t1`, branch: `octoswarm/${RUN}/t1`, reason: "accepted by the planner" })));
    expect(restored.tasks["t1"]?.pruned).toBeUndefined();
    expect(restored.agents["t1-a1"]?.worktreePruned).toBeUndefined();
    const deleted = foldEvents(run((b) => pruned(b).push({ type: "branch_pruned", taskId: "t1", branch: `octoswarm/${RUN}/t1`, sha: "abc" })));
    expect(deleted.tasks["t1"]?.branchPruned).toMatchObject({ sha: "abc" });
  });

  it("describes the new events in the run log", () => {
    const events = run((b) => pruned(b).push({ type: "branch_pruned", taskId: "t1", branch: `octoswarm/${RUN}/t1`, sha: "abc" }));
    const text = events.flatMap((event) => runEventLines(event)).map((line) => line.text).join("\n");
    expect(text).toContain("pruned abandoned t1: removed its worktree (2.0 KB)");
    expect(text).toContain("deleted abandoned t1's branch");
  });
});

describe("hiding abandoned attempts on the dashboard", () => {
  const events = run((b) =>
    b
      .tasks("dead", "live")
      .attempt("dead", 1)
      .attempt("live", 1)
      .subagent("dead-sub", "dead-a1")
      .push({ type: "message_sent", messageId: "to-live", from: "dead-a1", to: "live-a1", delivery: "direct", recipients: ["live-a1"], subject: "api shape", body: "b", threadKey: "k1" })
      .push({ type: "message_sent", messageId: "unread", from: "live-a1", to: "dead-a1", delivery: "direct", recipients: ["dead-a1"], subject: "never read", body: "b", threadKey: "k2" })
      .push({ type: "message_sent", messageId: "read", from: "live-a1", to: "dead-a1", delivery: "direct", recipients: ["dead-a1"], subject: "was read", body: "b", threadKey: "k3" })
      .push({ type: "message_read", messageId: "read", agentId: "dead-a1", from: "live-a1", threadKey: "k3" })
      .push({ type: "message_sent", messageId: "self", from: "dead-a1", to: "dead-sub", delivery: "direct", recipients: ["dead-sub"], subject: "internal", body: "b", threadKey: "k4" })
      .finish("dead-sub", "done")
      .finish("dead-a1", "failed")
      .status("dead", "failed"),
  );
  const state = foldEvents(events);
  const { hidden } = classifyAttempts(state);

  it("leaves abandoned attempts and their subagents off the graph, with no edges to or from them", () => {
    const model = buildGraphModel(state, new Set(), hidden);
    expect(model.visible).not.toContain("dead-a1");
    expect(model.visible).not.toContain("dead-sub");
    expect(model.visible).toContain("live-a1");
    const edges = buildFlowEdges(state, model.visible, { dependencies: true, memory: true, goal: true });
    expect(edges.some((edge) => hidden.has(edge.source) || hidden.has(edge.target))).toBe(false);
    expect(buildGraphModel(state, new Set()).visible).toContain("dead-a1");
  });

  it("keeps mail a live agent received or the abandoned attempt read; hides the rest with it", () => {
    const feed = buildMessageFeed(state);
    const shown = new Set(hideMessagesOf(state, feed, hidden).items.map((item) => item.id));
    expect(shown.has("to-live")).toBe(true);
    expect(shown.has("read")).toBe(true);
    expect(shown.has("unread")).toBe(false);
    expect(shown.has("self")).toBe(false);
    expect(shown.has("brief:dead-a1")).toBe(false);
    expect(shown.has("brief:live-a1")).toBe(true);
    const filtered = hideMessagesOf(state, feed, hidden);
    expect(filtered.byAgent.get("dead-sub")).toBeUndefined();
    expect(hideMessagesOf(state, feed, new Set())).toBe(feed);
  });

  it("hides old attempts by default, until switched off", () => {
    const store = new Map<string, string>();
    const storage: KeyValueStore = { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => void store.set(key, value) };
    expect(readHideAbandoned(storage)).toBe(true);
    writeHideAbandoned(false, storage);
    expect(readHideAbandoned(storage)).toBe(false);
  });
});

describe("folding earlier attempts into the attempt that continued them", () => {
  const message = (id: string, from: string, to: string) => ({ type: "message_sent", messageId: id, from, to, delivery: "direct", recipients: [to], subject: id, body: "b", threadKey: id });
  const events = run((b) =>
    b
      .tasks("t1", "t2", "t3", ["c", { taskId: "t1", agentId: "t1-a1" }])
      .attempt("t1", 1)
      .push({ type: "agent_session", agentId: "t1-a1", sessionId: "s1" })
      .attempt("t2", 1)
      .subagent("t1-sub", "t1-a1")
      .attempt("c", 1, "t1-a1")
      .push(message("old-out", "t1-a1", "t2-a1"))
      .push(message("old-in", "t2-a1", "t1-a1"))
      .finish("t1-sub", "done")
      .finish("t1-a1", "interrupted")
      .push({ type: "run_resumed", interruptedAgents: [] })
      .status("t1", "queued")
      .attempt("t1", 2)
      .push({ type: "agent_session", agentId: "t1-a2", sessionId: "s2", resumedFrom: "s1" })
      .push(message("new-out", "t1-a2", "t2-a1"))
      .finish("t1-a2", "done")
      .merge("t1", "merge_succeeded")
      .status("t1", "done")
      .attempt("t3", 1)
      .finish("t3-a1", "done")
      .status("t3", "done")
      .attempt("t3", 2)
      .finish("t3-a2", "failed")
      .status("t3", "done"),
  );
  const state = foldEvents(events);
  const totals = JSON.stringify(state.totals);
  const { hidden, folded } = classifyAttempts(state);
  const model = buildGraphModel(state, new Set(), hidden, folded);

  it("draws each task once, as its latest attempt, or the attempt that finished a done task", () => {
    expect([...folded]).toEqual([
      ["t1-a1", "t1-a2"],
      ["t3-a2", "t3-a1"],
    ]);
    const workers = model.cards.filter((id) => state.agents[id]?.role === "worker");
    expect(workers.sort()).toEqual(["c-a1", "t1-a2", "t2-a1", "t3-a1"]);
    expect(model.foldedOf.get("t1-a2")).toEqual(["t1-a1"]);
    expect(buildGraphModel(state, new Set()).cards).toContain("t1-a1");
    expect(JSON.stringify(state.totals)).toBe(totals);
  });

  it("hangs what a folded attempt spawned off the attempt that continued it, so no edge dangles", () => {
    expect(model.groups.find((group) => group.members.includes("t1-sub"))?.parentId).toBe("t1-a2");
    expect(drawnParentOf(state, model, "c-a1")).toBe("t1-a2");
    const edges = buildFlowEdges(state, model.visible, { dependencies: true, memory: true, goal: true, fold: model.foldInto });
    const visible = new Set(model.visible);
    expect(edges.filter((edge) => ![edge.source, edge.target].every((id) => visible.has(id) || id.startsWith("__")))).toEqual([]);
    expect(edges.find((edge) => edge.id === "spawn:c-a1")?.source).toBe("t1-a2");
    expect(edges.find((edge) => edge.data.kind === "merge")?.source).toBe("t1-a2");
    const out = edges.filter((edge) => edge.data.kind === "message" && edge.source === "t1-a2" && edge.target === "t2-a1");
    expect(out).toHaveLength(1);
    expect(out[0]?.data.count).toBe(2);
    expect(edges.some((edge) => edge.data.kind === "message" && edge.source === "t2-a1" && edge.target === "t1-a2")).toBe(true);
    const layout = layoutGraph(state, model, { direction: "TB", goal: false });
    expect(layout.positions["c-a1"]).toBeDefined();
    expect(layout.positions["t1-a1"]).toBeUndefined();
    const lineage = lineageOf(state, model, "t1-a2");
    expect(lineage.has("c-a1")).toBe(true);
    expect(lineage.has("group:t1-a2")).toBe(true);
    expect(lineageOf(state, model, "t1-a1").has("t1-a2")).toBe(true);
  });

  it("moves folded attempts' messages into the continuing attempt's thread, labelled with where they came from", () => {
    const feed = foldMessagesOf(state, buildMessageFeed(state), folded);
    const old = feed.byId.get("old-out");
    expect(old).toMatchObject({ from: "t1-a2", to: ["t2-a1"], folded: ["t1-a1"], conversation: conversationKey(state, "t1-a2", "t2-a1") });
    expect(feed.byId.get("old-in")).toMatchObject({ from: "t2-a1", to: ["t1-a2"], folded: ["t1-a1"] });
    expect(feed.byId.get("new-out")?.folded).toBeUndefined();
    expect(feed.byAgent.get("t1-a2")).toEqual(expect.arrayContaining(["old-out", "old-in", "new-out"]));
    expect(feed.byAgent.get("t1-a1")).toEqual(expect.arrayContaining(["old-out", "old-in"]));
    expect(messagesBetween(state, feed, "t1-a2", "t2-a1").map((item) => item.id)).toEqual(expect.arrayContaining(["old-out", "old-in", "new-out"]));
    expect(attemptLabel(state, "t1-a1")).toBe("attempt 1, interrupted");
    expect(foldMessagesOf(state, feed, new Map())).toBe(feed);
  });

  it("lists a task's attempts with whether the next one continued each session", () => {
    expect(attemptsOf(state, "t1-a2").map(({ agent, number, sessionContinued }) => [agent.id, number, sessionContinued])).toEqual([
      ["t1-a1", 1, true],
      ["t1-a2", 2, undefined],
    ]);
    expect(attemptsOf(state, "t3-a1").map((entry) => entry.sessionContinued)).toEqual([false, undefined]);
  });

  it("labels an earlier attempt the old runner left marked running as superseded", () => {
    const stale = foldEvents(run((b) => b.tasks("t1").attempt("t1", 1).attempt("t1", 2)));
    expect(classifyAttempts(stale).folded.get("t1-a1")).toBe("t1-a2");
    expect(attemptStatus(stale, stale.agents["t1-a1"]!)).toBe("superseded");
    expect(attemptStatus(stale, stale.agents["t1-a2"]!)).toBe("running");
    expect(attemptLabel(stale, "t1-a1")).toBe("attempt 1, superseded");
  });
});
