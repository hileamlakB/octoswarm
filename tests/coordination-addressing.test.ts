import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Coordinator } from "../src/coordination/coordinator.js";
import { closeMatches, resolveRecipient, type DirectoryEntry } from "../src/coordination/recipients.js";
import { EventLog, readEvents } from "../src/events/log.js";
import { foldEvents } from "../src/state/run-state.js";
import { addressedText, buildMessageFeed, messageSteps } from "../ui/src/lib/messages.js";
import { tempDir } from "./helpers.js";

const open: Coordinator[] = [];
afterEach(() => {
  for (const coordinator of open.splice(0)) coordinator.close({ releaseLeases: false });
});

/** acceptance-engine has a failed first attempt and a running second one. */
const DIRECTORY: Omit<DirectoryEntry, "live">[] = [
  { agentId: "acceptance-engine-a1", taskId: "acceptance-engine", title: "Write the harness and complete M1-M4 acceptance tests" },
  { agentId: "acceptance-campaign-a1", taskId: "acceptance-campaign", title: "Write the mission bot and complete M5-M8 acceptance tests" },
  { agentId: "acceptance-engine-a2", taskId: "acceptance-engine", title: "Write the harness and complete M1-M4 acceptance tests" },
  { agentId: "levels-a1", taskId: "levels", title: "Build the levels" },
  { agentId: "levels-ui-a1", taskId: "levels-ui", title: "Build the levels" },
  { agentId: "child-a1", taskId: "child", title: "Spawned helper", parentId: "acceptance-campaign-a1" },
];

function setup(live: string[] = ["acceptance-engine-a2", "acceptance-campaign-a1", "levels-a1", "levels-ui-a1", "child-a1"]) {
  const path = join(tempDir("addr-"), "events.jsonl");
  const log = new EventLog(path, []);
  const coordinator = new Coordinator({ log, directory: () => DIRECTORY });
  open.push(coordinator);
  for (const id of live) coordinator.registerAgent(id);
  return { coordinator, events: () => readEvents(path) };
}

describe("recipient addressing", () => {
  it("delivers mail addressed by task id to the task's live attempt, and records how it resolved", () => {
    const { coordinator, events } = setup();
    const sent = coordinator.send("acceptance-campaign-a1", "acceptance-engine", "ctx facilities", "please add helpers");
    expect(sent).toMatchObject({ to: "acceptance-engine-a2", recipients: ["acceptance-engine-a2"], addressedAs: "acceptance-engine", resolvedVia: "task" });
    expect(coordinator.inbox("acceptance-engine-a2").map((m) => m.subject)).toEqual(["ctx facilities"]);
    const event = events().find((e) => e.type === "message_sent");
    expect(event).toMatchObject({ to: "acceptance-engine-a2", delivery: "direct", addressedAs: "acceptance-engine", resolvedVia: "task" });
    expect(events().some((e) => e.type === "message_rejected")).toBe(false);
  });

  it("falls back to the latest attempt when nobody runs the task", () => {
    const { coordinator } = setup(["acceptance-campaign-a1"]);
    expect(coordinator.send("acceptance-campaign-a1", "task:acceptance-engine", "s", "b").to).toBe("acceptance-engine-a2");
  });

  it("accepts titles, aliases, case and punctuation differences, and keeps agent ids and all working", () => {
    const { coordinator } = setup();
    const from = "acceptance-campaign-a1";
    expect(coordinator.send(from, "Write the harness and complete M1-M4 acceptance tests", "s", "b")).toMatchObject({ to: "acceptance-engine-a2", resolvedVia: "title" });
    expect(coordinator.send(from, "Acceptance_Engine", "s", "b")).toMatchObject({ to: "acceptance-engine-a2", resolvedVia: "task" });
    expect(coordinator.send(from, "planner", "s", "b")).toMatchObject({ to: "orchestrator", recipients: ["orchestrator"], addressedAs: "planner", resolvedVia: "alias" });
    expect(coordinator.send(from, "orchestrator", "s", "b")).toEqual(expect.not.objectContaining({ addressedAs: expect.anything() }));
    expect(coordinator.send(from, "acceptance-engine-a1", "s", "b")).toEqual(expect.not.objectContaining({ addressedAs: expect.anything() }));
    expect(coordinator.send("child-a1", "parent", "s", "b")).toMatchObject({ to: "acceptance-campaign-a1", resolvedVia: "alias" });
    expect(coordinator.send(from, "everyone", "s", "b").to).toBe("all");
    expect(() => coordinator.send(from, "parent", "s", "b")).toThrow(/not spawned by another agent/);
  });

  it("refuses ambiguous and unknown names with close matches and who is running, and records the candidates", () => {
    const { coordinator, events } = setup();
    expect(() => coordinator.send("acceptance-campaign-a1", "Build the levels", "s", "b")).toThrow(/matches more than one recipient: task "levels".*task "levels-ui"/);
    let message = "";
    try {
      coordinator.send("acceptance-campaign-a1", "acceptance-engin", "s", "b");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/unknown recipient "acceptance-engin"/);
    expect(message).toMatch(/Did you mean "acceptance-engine"/);
    expect(message).toMatch(/Running now: .*acceptance-engine \(acceptance-engine-a2\)/);
    expect(message).toMatch(/rather than broadcasting/);
    expect(() => coordinator.send("acceptance-engine-a2", "acceptance-engine", "s", "b")).toThrow(/yourself \("acceptance-engine" is your own task\)/);
    const rejected = events().filter((e) => e.type === "message_rejected");
    expect(rejected[1]).toMatchObject({ to: "acceptance-engin", candidates: expect.arrayContaining(["acceptance-engine"]) });
  });

  it("matches words cut short or misspelt, and lists the closest running agents first", () => {
    const { coordinator } = setup();
    expect(() => coordinator.send("levels-a1", "accept-engin", "s", "b")).toThrow(/Did you mean "acceptance-engine"/);
    expect(closeMatches("acceptence-campain", DIRECTORY.map((entry) => ({ ...entry, live: true })))[0]).toBe("acceptance-campaign");
    expect(closeMatches("xyz-qq", DIRECTORY.map((entry) => ({ ...entry, live: true })))).toEqual([]);

    const crowd: DirectoryEntry[] = [
      { agentId: "acceptance-engine-a1", taskId: "acceptance-engine", title: "Harness", live: true },
      ...Array.from({ length: 300 }, (_, index) => ({ agentId: `t${index}-a1`, taskId: `t${index}`, title: `Task ${index}`, live: true })),
      { agentId: "sender-a1", taskId: "sender", live: true },
    ];
    let message = "";
    try {
      resolveRecipient("accept-engin", "sender-a1", crowd, new Set());
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toMatch(/Did you mean "acceptance-engine"\?/);
    expect(message).toMatch(/Running now: acceptance-engine \(acceptance-engine-a1\), t299 \(t299-a1\),/);
    expect(message).toMatch(/and 289 more/);
  });

  it("caps the running list and the suggestions at fan-out scale", () => {
    const directory: DirectoryEntry[] = Array.from({ length: 400 }, (_, index) => ({ agentId: `t${index}-a1`, taskId: `t${index}`, title: `Task ${index}`, live: true }));
    expect(() => resolveRecipient("nope-at-all", "t0-a1", directory, new Set())).toThrow(/and 387 more/);
    expect(closeMatches("t12", directory).length).toBeLessThanOrEqual(5);
    const started = performance.now();
    for (let i = 0; i < 200; i++) resolveRecipient(`t${i}`, "t0-a1", directory, new Set());
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("shows the address and the agent it reached in the Messages view", () => {
    const { coordinator, events } = setup();
    coordinator.send("acceptance-campaign-a1", "acceptance-engine", "ctx facilities", "please add helpers");
    const state = foldEvents(events());
    const message = state.coordination!.messages[0]!;
    expect(message).toMatchObject({ addressedAs: "acceptance-engine", resolvedVia: "task" });
    expect(addressedText(message)).toBe("To \u201cacceptance-engine\u201d (agent acceptance-engine-a2, the agent on that task)");
    const item = buildMessageFeed(state).items.find((entry) => entry.id === message.id)!;
    expect(messageSteps(state, item).map((step) => step.text)).toContain(addressedText(message));
  });
});
