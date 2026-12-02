import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { TaskSpec } from "../src/events/types.js";
import { ProjectMemory, memoryCutSummary, parseHandoff, selectMemory } from "../src/memory/memory.js";
import { briefPlan, renderPlan, stuckForPlanner } from "../src/orchestrator/briefs.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { createRunState } from "../src/state/run-state.js";
import type { TaskStatus } from "../src/events/types.js";
import { tempDir } from "./helpers.js";

const HANDOFF = `# Handoff

## Summary
Implemented the storage layer with a JSON file.

## Decisions
- Store todos in ~/.todo.json for simplicity
- None

## Facts
- Tests run with \`npm test\` (node:test)

## Open questions
- Should completed todos be archived?

## Next steps
1. Add a delete command
`;

function task(id: string, dependsOn: string[]): TaskSpec {
  return { id, title: id, objective: "x", ownedPaths: [], dependsOn, definitionOfDone: [], budget: { maxMinutes: 10 }, profile: "worker", revision: 1 };
}

describe("handoff parsing", () => {
  it("extracts sections and skips placeholder bullets", () => {
    const parsed = parseHandoff(HANDOFF);
    expect(parsed.summary).toBe("Implemented the storage layer with a JSON file.");
    expect(parsed.decisions).toEqual(["Store todos in ~/.todo.json for simplicity"]);
    expect(parsed.facts).toEqual(["Tests run with `npm test` (node:test)"]);
    expect(parsed.decisionsNeeded).toEqual([{ question: "Should completed todos be archived?", options: [] }]);
    expect(parsed.notes).toEqual([]);
    expect(parsed.nextSteps).toEqual(["Add a delete command"]);
  });

  it("reads decisions in the new format, with options, recommendation and default", () => {
    const parsed = parseHandoff(`## Summary
Done.

## Notes
- The fixtures are generated; regenerate with \`npm run fixtures\`.

## Needs a decision
- Q: Which database should the service use
  in production?
  Options: A) Postgres B) SQLite; C) Both, behind a flag
  Recommended: A, because the deploy target already runs it
  If no answer: Postgres is used.
- Q: Should guests see prices?
  A) Yes
  B) No, only after sign-up
  Recommended: B
- The schema has no hitboxes for crouching guards.
- None
`);
    expect(parsed.decisionsNeeded).toEqual([
      {
        question: "Which database should the service use in production?",
        options: [
          { key: "A", text: "Postgres" },
          { key: "B", text: "SQLite" },
          { key: "C", text: "Both, behind a flag" },
        ],
        recommended: "A",
        reason: "the deploy target already runs it",
        ifUnanswered: "Postgres is used.",
      },
      { question: "Should guests see prices?", options: [{ key: "A", text: "Yes" }, { key: "B", text: "No, only after sign-up" }], recommended: "B", reason: undefined, ifUnanswered: undefined },
    ]);
    expect(parsed.notes).toEqual(["The fixtures are generated; regenerate with `npm run fixtures`.", "The schema has no hitboxes for crouching guards."]);
  });

  it("reads legacy open questions as notes unless they are phrased as questions", () => {
    const parsed = parseHandoff(`## Summary
Froze the acceptance tests.

## Open questions
- Deep paths of most M2-M4 tests have only been reviewed, not executed, because the skeleton stops at the first assertion. A runtime worker who finds a test defect must report it to the planner with evidence (tests are frozen).
- The schema doesn't define guard hitboxes for crouching or moving guards (m2.headshot allows 12 shots).
- Some thresholds (elite detection near max range within 8 s, footsteps heard through walls) are now stated in the schema as requirements.
- Should elite guards hear footsteps through walls?
`);
    expect(parsed.notes).toHaveLength(3);
    expect(parsed.decisionsNeeded).toEqual([{ question: "Should elite guards hear footsteps through walls?", options: [] }]);
  });

  it("falls back to the first line when there are no sections", () => {
    expect(parseHandoff("Could not install dependencies: registry unreachable.").summary).toBe("Could not install dependencies: registry unreachable.");
  });
});

describe("ProjectMemory", () => {
  it("persists plain markdown files with attribution", () => {
    const dir = join(tempDir("octo-mem-"), "memory");
    const memory = new ProjectMemory(dir);
    expect(memory.init("Build a todo CLI")).toMatchObject({ kind: "goal", file: "GOAL.md" });
    expect(memory.init("Build a todo CLI")).toBeUndefined();
    memory.append("decision", "Use TypeScript\nwith strict mode", "plan r1");
    memory.append("fact", "npm test runs vitest", "storage");
    memory.writeHandoff("storage", HANDOFF);
    const snapshot = new ProjectMemory(dir).read();
    expect(snapshot.goal).toContain("Build a todo CLI");
    expect(snapshot.decisions).toEqual(["[plan r1] Use TypeScript with strict mode"]);
    expect(snapshot.facts).toEqual(["[storage] npm test runs vitest"]);
    expect(snapshot.handoffs.storage).toBe(HANDOFF);
    expect(readFileSync(join(dir, "decisions.md"), "utf8")).toMatch(/^# Decisions/);
  });
});

describe("selectMemory", () => {
  it("prioritizes goal, plan and dependency handoffs and records slices", () => {
    const snapshot = {
      goal: "# Goal\n\nBuild a todo CLI\n",
      plan: "# Plan\n\n| id |\n",
      decisions: ["[r1] Use TypeScript"],
      facts: ["[storage] JSON file at ~/.todo.json"],
      questions: [],
      notes: [],
      progress: [],
      handoffs: { storage: HANDOFF, docs: "## Summary\nWrote the README." },
    };
    const brief = selectMemory(snapshot, task("cli", ["storage"]), 10_000);
    expect(brief.text).toContain("Handoff from dependency storage");
    expect(brief.text).toContain("docs: Wrote the README.");
    expect(brief.slices.map((slice) => slice.source)).toEqual(["GOAL.md", "PLAN.md", "handoffs/storage.md", "facts.md", "decisions.md", "handoffs/*"]);
  });

  it("stays within the character budget", () => {
    const snapshot = { goal: "g".repeat(5000), plan: "p".repeat(5000), decisions: [], facts: [], questions: [], notes: [], progress: [], handoffs: {} };
    const brief = selectMemory(snapshot, undefined, 6000);
    const total = brief.slices.reduce((sum, slice) => sum + slice.chars, 0);
    expect(total).toBeLessThanOrEqual(6000);
    expect(brief.text).toContain("more chars not shown: the brief's memory budget is full");
    expect(brief.slices.find((slice) => slice.kind === "plan")?.fullChars).toBe(5000);
  });
});

describe("selectMemory budget shares", () => {
  const BUDGET = 24_000;
  // The GHOSTLINE m3 brief: a 7.2k goal, a 10.4k plan and 26.5k of decisions (144 entries) left
  // 0.7k for decisions; the planner's plan-r2 decisions were the ones dropped.
  const decisions = [
    ...Array.from({ length: 60 }, (_, i) => `[m${i % 9}] early choice ${i}: ${"filler words about rendering ".repeat(4)}`),
    "[plan r2] m5 owns the audio graph; workers must not add a second AudioContext",
    "[plan r2] The lobby protocol is JSON over the existing websocket, versioned with a v field",
    ...Array.from({ length: 82 }, (_, i) => `[m${i % 9}] later choice ${i}: ${"more filler about shaders ".repeat(4)}`),
  ];
  const snapshot = {
    goal: `# Goal\n\n${"Build a multiplayer ghost game. ".repeat(225)}`,
    plan: `# Plan\n\n${"| t | cancelled task with a long objective and owned paths |\n".repeat(180)}`,
    decisions,
    facts: ["[m2] vite dev server needs --host for the e2e tests"],
    questions: [],
    notes: [],
    progress: [],
    handoffs: { m2: `## Summary\n\nLobby done.\n\n${"detail ".repeat(400)}`, m1: "## Summary\n\nScaffold done." },
  };
  const m3: TaskSpec = { ...task("m3", ["m2"]), title: "Lobby audio cues", objective: "Play cues in the lobby using the audio graph" };

  it("gives decisions their own share however long the goal and plan are", () => {
    const brief = selectMemory(snapshot, m3, BUDGET);
    const total = brief.slices.reduce((sum, slice) => sum + slice.chars, 0);
    expect(total).toBeLessThanOrEqual(BUDGET);
    const decisionSlice = brief.slices.find((slice) => slice.kind === "decision");
    expect(decisionSlice?.chars).toBeGreaterThanOrEqual(BUDGET * 0.15 - 100);
    expect(decisionSlice?.omitted).toBeGreaterThan(0);
    expect(brief.text).toContain("older or less related entries not shown");
  });

  it("keeps the planner's decisions and the latest ones, in file order", () => {
    const brief = selectMemory(snapshot, m3, BUDGET);
    expect(brief.text).toContain("m5 owns the audio graph");
    expect(brief.text).toContain("lobby protocol is JSON");
    expect(brief.text).toContain("later choice 81:");
    expect(brief.text).not.toContain("early choice 0:");
    expect(brief.text.indexOf("m5 owns the audio graph")).toBeLessThan(brief.text.indexOf("later choice 81:"));
  });

  it("keeps the dependency handoff, the facts and a summary of other work", () => {
    const brief = selectMemory(snapshot, m3, BUDGET);
    expect(brief.text).toContain("### Handoff from dependency m2");
    expect(brief.text).toContain("vite dev server needs --host");
    expect(brief.text).toContain("m1: Scaffold done.");
  });

  it("gives space a section does not need to the others", () => {
    const small = { ...snapshot, goal: "# Goal\n\nShort goal.", plan: "# Plan\n\nOne task." };
    const decisionChars = (s: typeof snapshot): number => selectMemory(s, m3, BUDGET).slices.find((slice) => slice.kind === "decision")?.chars ?? 0;
    expect(decisionChars(small)).toBeGreaterThan(decisionChars(snapshot) + 5000);
  });

  it("uses the compact plan when one is passed", () => {
    const brief = selectMemory(snapshot, m3, BUDGET, { plan: "Revision 2. Lobby first.\n\nDone (3): m1, m2, m4." });
    expect(brief.text).toContain("Done (3): m1, m2, m4.");
    expect(brief.slices.find((slice) => slice.kind === "plan")?.fullChars).toBeUndefined();
  });

  it("summarizes what was cut in one line", () => {
    const brief = selectMemory(snapshot, m3, BUDGET);
    const summary = memoryCutSummary(brief.slices);
    expect(summary).toMatch(/decisions\.md [\d.]+k of [\d.]+k chars \(\d+ entries left out\)/);
    expect(summary).toContain("GOAL.md");
    expect(memoryCutSummary(selectMemory(snapshot, m3, 1_000_000).slices)).toBeUndefined();
  });
});

describe("briefPlan", () => {
  function stateWith(tasks: [string, TaskStatus, string[]][]) {
    const state = createRunState();
    state.planRevision = 3;
    for (const [id, status, dependsOn] of tasks) {
      state.tasks[id] = { spec: { ...task(id, dependsOn), title: `Title ${id}`, ownedPaths: [`src/${id}/**`] }, status, agentIds: [], attempt: 1, createdAt: "", rev: 1 };
      state.taskOrder.push(id);
    }
    return state;
  }

  it("lists open tasks and summarizes done and cancelled ones in one line each", () => {
    const state = stateWith([
      ["a", "done", []],
      ["b", "cancelled", []],
      ["c", "running", ["a"]],
      ["d", "queued", ["c"]],
      ["e", "cancelled", []],
    ]);
    const plan = briefPlan(state, "Lobby first.");
    expect(plan).toContain("Revision 3. Lobby first.");
    expect(plan).toContain("| c | Title c | running | a |");
    expect(plan).toContain("| d | Title d | queued | c |");
    expect(plan).not.toContain("Title a");
    expect(plan).not.toContain("src/c/**");
    expect(plan).toContain("Done (1): a.");
    expect(plan).toContain("Cancelled (2): b, e.");
    expect(plan.length).toBeLessThan(renderPlan(state, "Lobby first.").length);
  });

  it("tells the planner which open tasks wait on dead dependencies, and why", () => {
    const state = stateWith([
      ["old-merge", "cancelled", []],
      ["broken", "failed", []],
      ["running", "running", []],
      ["after-cancelled", "pending", ["old-merge", "running"]],
      ["after-failed", "queued", ["broken"]],
      ["chained", "pending", ["after-cancelled"]],
      ["fine", "pending", ["running"]],
    ]);
    const text = stuckForPlanner(state) ?? "";
    expect(text).toContain("- `after-cancelled` waits on `old-merge` (cancelled)\n");
    expect(text).toContain("- `after-failed` waits on `broken` (failed)\n");
    expect(text).toContain("- `chained` waits on `after-cancelled` (itself stuck)\n");
    expect(text).not.toContain("`fine`");
    expect(text).toContain("`unblock`");
    expect(stuckForPlanner(stateWith([["a", "done", []], ["b", "pending", ["a"]]]))).toBeUndefined();
  });

  it("has no table when every task is finished", () => {
    const plan = briefPlan(stateWith([["a", "done", []]]), "All done.");
    expect(plan).not.toContain("| id |");
    expect(plan).toContain("Done (1): a.");
  });
});

describe("memory cut log line", () => {
  it("warns when a brief's memory was cut and stays quiet otherwise", () => {
    const base = { seq: 7, ts: "2026-10-18T00:00:00Z", type: "memory_read" as const, agentId: "m3-a1" };
    const [cut] = runEventLines({ ...base, slices: [{ source: "decisions.md", kind: "decision", chars: 3600, fullChars: 26500, omitted: 120 }] });
    expect(cut?.level).toBe("warn");
    expect(cut?.text).toContain("decisions.md 3600 of 26500 chars");
    expect(runEventLines({ ...base, slices: [{ source: "GOAL.md", kind: "goal", chars: 100 }] })).toEqual([]);
  });
});
