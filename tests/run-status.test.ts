import { copyFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readEvents } from "../src/events/log.js";
import { foldEvents, inferFinishedStatus, settleAbandonedRun } from "../src/state/run-state.js";
import { runPaths, summarizeRun } from "../src/state/run-store.js";
import { tempDir } from "./helpers.js";

const demo = join(import.meta.dirname, "..", "examples", "demo");
const demoEvents = readEvents(join(demo, "events.jsonl"));
const finalTypes = new Set(["agent_finished", "run_finished"]);
/** The demo log as a killed process leaves it: everything up to the closing events. */
const truncated = demoEvents.slice(0, demoEvents.findLastIndex((event) => !finalTypes.has(event.type)) + 1);

function runDir(lines: readonly unknown[], lockPid?: number): string {
  const dir = tempDir("octo-status-");
  copyFileSync(join(demo, "manifest.json"), join(dir, "manifest.json"));
  writeFileSync(join(dir, "events.jsonl"), lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  if (lockPid !== undefined) writeFileSync(runPaths(dir).lock, String(lockPid));
  return dir;
}

describe("finished run status", () => {
  it("reads the final event when the log has one", () => {
    const summary = summarizeRun(runDir(demoEvents));
    expect(summary?.status).toBe("completed");
    expect(summary?.statusInferred).toBe(false);
  });

  it("infers completed when the final events are missing and no process holds the run", () => {
    expect(foldEvents(truncated).status).toBe("running");
    const summary = summarizeRun(runDir(truncated));
    expect(summary?.status).toBe("completed");
    expect(summary?.statusInferred).toBe(true);
  });

  it("closes out the orchestrator and the active count when settling", () => {
    const state = foldEvents(truncated);
    expect(state.agents.orchestrator?.status).toBe("running");
    settleAbandonedRun(state);
    expect(state.status).toBe("completed");
    expect(state.agents.orchestrator?.status).toBe("done");
    expect(Object.values(state.agents).filter((agent) => agent.status === "running")).toEqual([]);
    expect(state.totals.active).toBe(0);
    expect(state.endedAt).toBe(truncated.at(-1)?.ts);
  });

  it("keeps a run running while a live process holds its lock", () => {
    const summary = summarizeRun(runDir(truncated, process.pid));
    expect(summary?.status).toBe("running");
    expect(summary?.statusInferred).toBe(false);
  });

  it("infers stopped when tasks were left unfinished, and marks running agents interrupted", () => {
    const cut = truncated.findIndex((event) => event.type === "task_status" && event.status === "running");
    const state = foldEvents(truncated.slice(0, cut + 1));
    const runningWorkers = Object.values(state.agents).filter((agent) => agent.status === "running" && agent.role !== "orchestrator");
    expect(inferFinishedStatus(state)).toBe("stopped");
    settleAbandonedRun(state);
    expect(state.status).toBe("stopped");
    expect(state.agents.orchestrator?.status).toBe("interrupted");
    for (const agent of runningWorkers) expect(state.agents[agent.id]?.status).toBe("interrupted");
  });

  it("completes a finish-when-done plan only once every task finished", () => {
    const state = foldEvents(truncated);
    state.goalComplete = false;
    state.finishWhenDone = true;
    expect(inferFinishedStatus(state)).toBe("stopped");
    for (const task of Object.values(state.tasks)) if (task.status !== "done") task.status = "cancelled";
    expect(inferFinishedStatus(state)).toBe("completed");
  });

  it("completes an older single-task log whose task merged", () => {
    const state = foldEvents(truncated);
    state.goalComplete = false;
    state.planRevision = 1;
    const [first] = state.taskOrder;
    state.taskOrder = first ? [first] : [];
    for (const id of state.taskOrder) if (state.tasks[id]) (state.tasks[id] as { status: string }).status = "done";
    expect(inferFinishedStatus(state)).toBe("completed");
    state.planRevision = 2;
    expect(inferFinishedStatus(state)).toBe("stopped");
  });

  it("leaves a finished run untouched", () => {
    const state = foldEvents(demoEvents);
    const before = JSON.stringify(state);
    settleAbandonedRun(state);
    expect(JSON.stringify(state)).toBe(before);
  });

  describe("after stops, pauses and resumes", () => {
    const cut = truncated.findIndex((event) => event.type === "task_status" && event.status === "running");
    const midRun = truncated.slice(0, cut + 1);
    const then = (...events: Record<string, unknown>[]): unknown[] => {
      const last = midRun.at(-1)!;
      return [...midRun, ...events.map((event, index) => ({ ...event, seq: last.seq + index + 1, ts: last.ts }))];
    };
    const stop = { type: "stop_requested", reason: "received SIGTERM", signal: "SIGTERM" };
    const resume = { type: "run_resumed", interruptedAgents: [], requeuedTasks: [] };
    const failed = { type: "run_finished", status: "failed", reason: "git add -A failed" };

    it("is running again once a paused run resumed", () => {
      const summary = summarizeRun(runDir(then(stop, resume), process.pid));
      expect(summary).toMatchObject({ status: "running", statusInferred: false });
    });

    it("is running again after a failed finish and a resume, however many times", () => {
      const summary = summarizeRun(runDir(then(failed, resume, stop, resume, failed, resume), process.pid));
      expect(summary).toMatchObject({ status: "running", statusInferred: false, endedAt: undefined });
    });

    it("stays stopped while paused with no process, until it resumes", () => {
      expect(summarizeRun(runDir(then(stop)))).toMatchObject({ status: "stopped", statusInferred: true });
      expect(summarizeRun(runDir(then(stop, resume, stop)))).toMatchObject({ status: "stopped", statusInferred: true });
    });

    it("keeps a run that finished after its last resume finished, even while a process holds the lock", () => {
      expect(summarizeRun(runDir(then(resume, { type: "run_finished", status: "stopped", reason: "stopped by the user" }), process.pid))).toMatchObject({ status: "stopped", statusInferred: false });
      expect(summarizeRun(runDir(then(resume, failed), process.pid))).toMatchObject({ status: "failed", statusInferred: false });
    });
  });
});
