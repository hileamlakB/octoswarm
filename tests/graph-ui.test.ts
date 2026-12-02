import { describe, expect, it } from "vitest";
import type { RunEvent } from "../src/events/types.js";
import { applyEvent, createRunState, foldEvents, type RunState } from "../src/state/run-state.js";
import { HUB_MAX_ZOOM, HUB_MIN_ZOOM, cameraMove, hubRing, hubViewport, type Box, type CameraFrame, type Viewport } from "../ui/src/lib/camera.js";
import { currentActivity, describeToolCall, fixPlurals, nodeActivity, shortCommand, shortPath } from "../ui/src/lib/activity.js";
import { buildGeometry, memoryPosition, memoryTrunkRoute, routeBetween, trunkPort } from "../ui/src/lib/edgeRoutes.js";
import { MEMORY_NODE_ID, buildFlowEdges } from "../ui/src/lib/flows.js";
import { GOAL_ID, TRUNK_ID, WRAP_CHILDREN, buildGraphModel, cameraFocus, groupIdFor, groupSize, layoutGraph, lineageOf, memberOffset, memoryFocus, nodeHandles, SIZES, trunkHandles, type GraphModel, type HandleSpec } from "../ui/src/lib/graphModel.js";
import { DIRECTION_KEY, MOTION_KEY, readDirection, readMotion, writeDirection, writeMotion, type KeyValueStore } from "../ui/src/lib/graphPrefs.js";
import { packetDuration, packetTone } from "../ui/src/lib/packets.js";
import { portOn, routeEdge, segmentHits, STUB, type Point, type Rect } from "../ui/src/lib/routing.js";

const WORKTREE = "/srv/games/ghost/.octoswarm/worktrees/run-1/engine";

function memoryStore(initial: Record<string, string> = {}): KeyValueStore & { data: Record<string, string> } {
  const data = { ...initial };
  return { data, getItem: (key) => data[key] ?? null, setItem: (key, value) => void (data[key] = value) };
}

let seq = 0;
const ts = (seconds: number): string => new Date(Date.UTC(2026, 9, 18, 8, 0, seconds)).toISOString();
function event(fields: Record<string, unknown>, seconds = seq): RunEvent {
  seq++;
  return { seq, ts: ts(seconds), ...fields } as RunEvent;
}

function spawn(agentId: string, parentId: string | undefined, role: string, title: string, extra: Record<string, unknown> = {}): RunEvent {
  return event({ type: "agent_spawned", agentId, parentId, role, backend: role === "orchestrator" ? "octoswarm" : "claude-code", model: "m", title, ...extra });
}

/** A GHOSTLINE-shaped run: orchestrator, planner, two workers, subagents (one nested), one merge. */
function ghostlineEvents(): RunEvent[] {
  seq = 0;
  return [
    event({ type: "run_started", runId: "r1", goal: "GHOSTLINE", repo: "/r", baseSha: "a", integrationBranch: "octoswarm/r1", budget: {} }),
    spawn("orchestrator", undefined, "orchestrator", "Orchestrator"),
    spawn("planner-1", "orchestrator", "planner", "Initial plan"),
    event({ type: "agent_finished", agentId: "planner-1", status: "done" }, 30),
    spawn("engine", "orchestrator", "worker", "Write the harness", { taskId: "engine", worktree: WORKTREE }),
    spawn("campaign", "orchestrator", "worker", "Write the mission bot", { taskId: "campaign" }),
    spawn("engine/a", "engine", "subagent", "Write M2 weapons tests"),
    spawn("engine/b", "engine", "subagent", "Write M3 guard AI tests"),
    spawn("engine/c", "engine", "subagent", "Review M2 tests"),
    spawn("engine/c/x", "engine/c", "subagent", "Check one case"),
    spawn("campaign/a", "campaign", "subagent", "Build mock env"),
    event({ type: "agent_finished", agentId: "engine/a", status: "done" }, 200),
    event({ type: "merge_started", taskId: "engine", agentId: "engine", files: [] }),
    event({ type: "merge_succeeded", taskId: "engine", agentId: "engine", sha: "3551abc", files: [], commits: 1, branch: "b" }),
  ];
}

describe("graph preferences", () => {
  it("persists the layout direction, defaulting to left to right", () => {
    const store = memoryStore();
    expect(readDirection(store)).toBe("LR");
    writeDirection("TB", store);
    expect(store.data[DIRECTION_KEY]).toBe("TB");
    expect(readDirection(store)).toBe("TB");
    writeDirection("LR", store);
    expect(readDirection(store)).toBe("LR");
    expect(readDirection(memoryStore({ [DIRECTION_KEY]: "sideways" }))).toBe("LR");
    expect(readDirection(undefined)).toBe("LR");
  });

  it("turns animations off for reduced motion unless the user switched them on", () => {
    expect(readMotion(memoryStore(), false)).toBe(true);
    expect(readMotion(memoryStore(), true)).toBe(false);
    const store = memoryStore();
    writeMotion(true, store);
    expect(store.data[MOTION_KEY]).toBe("on");
    expect(readMotion(store, true)).toBe(true);
    writeMotion(false, store);
    expect(readMotion(store, false)).toBe(false);
  });
});

describe("node activity", () => {
  it("describes tool calls in a few words", () => {
    expect(describeToolCall("Write", `${WORKTREE}/src/ai/guard.ts`, WORKTREE)).toBe("Editing src/ai/guard.ts");
    expect(describeToolCall("Edit", JSON.stringify({ file_path: `${WORKTREE}/src/x.ts` }), WORKTREE)).toBe("Editing src/x.ts");
    expect(describeToolCall("Read", "/srv/games/other/.octoswarm/worktrees/run/task/tests/m2.mjs")).toBe("Reading tests/m2.mjs");
    expect(describeToolCall("Bash", "npm test")).toBe("Running npm test");
    expect(describeToolCall("shell", "/bin/bash -lc 'cd /srv/x && npm run build && npm test'")).toBe("Running npm run build");
    expect(describeToolCall("mcp__octoswarm-coordination__send", JSON.stringify({ to: "acceptance-engine", subject: "hi" }))).toBe("Messaging acceptance-engine");
    expect(describeToolCall("mcp__octoswarm-coordination__inbox", "{}")).toBe("Checking messages");
    expect(describeToolCall("Agent", "Write M2 weapons tests")).toBe("Starting Write M2 weapons tests");
    expect(describeToolCall("Grep", JSON.stringify({ pattern: "spawnGuard" }))).toBe("Searching spawnGuard");
    expect(describeToolCall("apply_patch", "*** Begin Patch\n*** Update File: src/a.ts\n@@")).toBe("Editing src/a.ts");
  });

  it("shortens paths and commands", () => {
    expect(shortPath("/home/me/.claude/projects/x/tool-results/b5f.txt")).toBe("x/tool-results/b5f.txt");
    expect(shortCommand(`/bin/bash -lc "pwd && rg --files"`)).toBe("pwd");
    expect(shortCommand(JSON.stringify({ command: ["npm", "test"] }))).toBe("npm test");
  });

  it("derives the live line from the latest tool call or activity event", () => {
    const events = ghostlineEvents();
    events.push(event({ type: "tool_call", agentId: "engine", callId: "c1", name: "Write", input: `${WORKTREE}/src/ai/guard.ts` }));
    events.push(event({ type: "agent_activity", agentId: "engine/b", activity: "thinking" }));
    events.push(event({ type: "agent_activity", agentId: "campaign/a", activity: "Bash" }));
    events.push(event({ type: "tool_call", agentId: "campaign", callId: "c2", name: "Bash", input: "npm test -- m5" }));
    events.push(event({ type: "agent_finished", agentId: "engine/c", status: "failed" }, 260));
    const state = foldEvents(events);
    expect(currentActivity(state.agents.engine!)).toBe("Editing src/ai/guard.ts");
    expect(nodeActivity(state.agents["engine/b"]!)).toBe("Thinking");
    expect(nodeActivity(state.agents["campaign/a"]!)).toBe("Running a command");
    expect(nodeActivity(state.agents.campaign!)).toBe("Running npm test -- m5");
    expect(nodeActivity(state.agents["engine/a"]!)).toBe("Done in 3m 14s");
    expect(nodeActivity(state.agents["engine/c"]!)).toMatch(/^Failed after /);
    expect(nodeActivity(state.agents["planner-1"]!)).toMatch(/^Done in /);
    expect(nodeActivity({ ...state.agents["engine/b"]!, status: "cut_off" })).toBe("Cut off when its parent finished");
  });
});

describe("graph grouping", () => {
  const state = foldEvents(ghostlineEvents());

  it("draws subagents inside their parent's group and everything else as cards", () => {
    const model = buildGraphModel(state, new Set());
    expect(model.cards).toEqual(["orchestrator", "planner-1", "engine", "campaign"]);
    expect(model.groups.map((group) => [group.id, group.parentId, group.members])).toEqual([
      [groupIdFor("engine"), "engine", ["engine/a", "engine/b", "engine/c"]],
      [groupIdFor("engine/c"), "engine/c", ["engine/c/x"]],
      [groupIdFor("campaign"), "campaign", ["campaign/a"]],
    ]);
    expect(model.groupOf["engine/b"]).toBe(groupIdFor("engine"));
    expect(model.visible).toContain("engine/c/x");
  });

  it("collapsing a group hides its members and what they started, and shrinks it to a pill", () => {
    const model = buildGraphModel(state, new Set([groupIdFor("engine")]));
    const engine = model.groups.find((group) => group.id === groupIdFor("engine"));
    expect(engine?.collapsed).toBe(true);
    expect(model.visible).not.toContain("engine/a");
    expect(model.visible).not.toContain("engine/c/x");
    expect(model.groups.some((group) => group.id === groupIdFor("engine/c"))).toBe(false);
    expect(groupSize(engine!)).toEqual({ width: SIZES.group.width, height: SIZES.group.collapsedHeight });
    expect(groupSize({ members: ["a", "b", "c"], collapsed: false }).height).toBe(memberOffset(2).y + SIZES.group.row + SIZES.group.pad);
  });

  it("focus covers ancestors, descendants, their groups, the goal and the merge trunk", () => {
    const model = buildGraphModel(state, new Set());
    const lineage = lineageOf(state, model, "engine/c");
    for (const id of ["engine/c", "engine", "orchestrator", GOAL_ID, "engine/c/x", groupIdFor("engine"), groupIdFor("engine/c"), TRUNK_ID]) expect(lineage.has(id)).toBe(true);
    for (const id of ["campaign", "campaign/a", "planner-1", "engine/a"]) expect(lineage.has(id)).toBe(false);
    const campaign = lineageOf(state, model, "campaign");
    expect(campaign.has(TRUNK_ID)).toBe(false);
    expect(campaign.has("campaign/a")).toBe(true);
  });

  it("lays out downstream in either direction, aligning each rank to its leading edge", () => {
    const model = buildGraphModel(state, new Set());
    const lr = layoutGraph(state, model, { direction: "LR", goal: true }).positions;
    const tb = layoutGraph(state, model, { direction: "TB", goal: true }).positions;
    expect(lr.orchestrator!.x).toBeGreaterThan(lr[GOAL_ID]!.x);
    expect(lr.engine!.x).toBeGreaterThan(lr.orchestrator!.x);
    expect(lr[groupIdFor("engine")]!.x).toBeGreaterThan(lr.engine!.x);
    expect(tb.orchestrator!.y).toBeGreaterThan(tb[GOAL_ID]!.y);
    expect(tb[groupIdFor("engine")]!.y).toBeGreaterThan(tb.engine!.y);
    expect(tb[groupIdFor("engine")]!.y).toBe(tb[groupIdFor("campaign")]!.y);
    expect(lr[groupIdFor("engine")]!.x).toBe(lr[groupIdFor("campaign")]!.x);
  });
});

describe("graph camera", () => {
  const screen = { width: 1280, height: 720 };
  const still = { follow: false, userMoved: false };
  const following = { follow: true, userMoved: false };

  function streamed(count: number): RunEvent[] {
    seq = 0;
    const events = [
      event({ type: "run_started", runId: "r1", goal: "G", repo: "/r", baseSha: "a", integrationBranch: "octoswarm/r1", budget: {} }),
      spawn("orchestrator", undefined, "orchestrator", "Orchestrator"),
    ];
    for (let i = 0; i < count; i++) events.push(spawn(`w${i}`, "orchestrator", "worker", `Worker ${i}`, { taskId: `w${i}` }));
    events.push(spawn("w1/a", "w1", "subagent", "Sub"), spawn("w1/b", "w1", "subagent", "Sub"));
    for (let i = 0; i < count; i++) events.push(event({ type: "agent_finished", agentId: `w${i}`, status: "done" }));
    return events;
  }

  function view(events: RunEvent[], cursor: number, direction: "LR" | "TB") {
    const state = foldEvents(events.slice(0, cursor));
    const model = buildGraphModel(state, new Set());
    const layout = layoutGraph(state, model, { direction, goal: true });
    const hub = state.agentOrder[0];
    const frame: CameraFrame = { runId: state.runId, hub: hub && model.cards.includes(hub) ? hub : undefined, direction, nodes: model.visible.length + model.groups.length + (hub ? 1 : 0) };
    const box = (id: string): Box => {
      const group = model.groups.find((item) => item.id === id);
      const size = id === GOAL_ID ? SIZES.goal : group ? groupSize(group) : state.agents[id]?.role === "orchestrator" ? SIZES.orchestrator : SIZES.card;
      return { ...layout.positions[id]!, width: size.width, height: size.height };
    };
    const opening = (): Viewport => hubViewport({ hub: box(hub!), goal: box(GOAL_ID), ring: hubRing(state, model, hub!).map(box) }, direction, screen)!;
    return { state, model, layout, frame, box, opening };
  }

  const onScreen = (box: Box, viewport: Viewport): boolean =>
    box.x * viewport.zoom + viewport.x >= 0 &&
    box.y * viewport.zoom + viewport.y >= 0 &&
    (box.x + box.width) * viewport.zoom + viewport.x <= screen.width &&
    (box.y + box.height) * viewport.zoom + viewport.y <= screen.height;

  it("stays still while agents stream in and while the replay is scrubbed, in either direction", () => {
    const events = streamed(20);
    for (const direction of ["TB", "LR"] as const) {
      const moves: [number, string][] = [];
      let before: CameraFrame | undefined;
      for (let cursor = 0; cursor <= events.length; cursor++) {
        const { frame, layout } = view(events, cursor, direction);
        const move = cameraMove(before, frame, still);
        if (move) moves.push([cursor, move]);
        before = frame;
        // The hub stays put as its children arrive, so a still camera keeps it in place on screen.
        if (frame.hub) expect(layout.positions.orchestrator).toEqual({ x: -SIZES.orchestrator.width / 2, y: -SIZES.orchestrator.height / 2 });
      }
      expect(moves).toEqual([[2, "hub"]]);
      for (const cursor of [30, 8, events.length, 3]) {
        const { frame } = view(events, cursor, direction);
        expect(cameraMove(before, frame, still)).toBeUndefined();
        before = frame;
      }
      // Replaying from the start empties the graph; the orchestrator's return frames it again.
      const empty = view(events, 0, direction).frame;
      expect(cameraMove(before, empty, still)).toBeUndefined();
      expect(cameraMove(empty, view(events, 2, direction).frame, still)).toBe("hub");
    }
    const tb = view(events, 10, "TB").frame;
    expect(cameraMove(tb, view(events, 10, "LR").frame, still)).toBe("hub");
    expect(cameraMove(tb, { ...tb, runId: "r2" }, still)).toBe("hub");
    expect(cameraMove(tb, view(events, 11, "TB").frame, following)).toBe("follow");
    expect(cameraMove(view(events, 11, "TB").frame, tb, following)).toBeUndefined();
    expect(cameraMove(tb, view(events, 11, "TB").frame, { follow: true, userMoved: true })).toBeUndefined();
    // The opening view is framed again once the history has loaded, unless the user moved meanwhile.
    expect(cameraMove({ ...tb, loading: true }, tb, still)).toBe("hub");
    expect(cameraMove({ ...tb, loading: true }, tb, { follow: false, userMoved: true })).toBeUndefined();
  });

  it("opens centred on the orchestrator, with the goal and first ring readable", () => {
    for (const direction of ["TB", "LR"] as const) {
      const run = view(ghostlineEvents(), ghostlineEvents().length, direction);
      const viewport = run.opening();
      const hub = run.box("orchestrator");
      const centre = direction === "TB" ? (hub.x + hub.width / 2) * viewport.zoom + viewport.x : (hub.y + hub.height / 2) * viewport.zoom + viewport.y;
      expect(centre).toBeCloseTo(direction === "TB" ? screen.width / 2 : screen.height / 2);
      expect(viewport.zoom).toBeGreaterThanOrEqual(HUB_MIN_ZOOM);
      expect(viewport.zoom).toBeLessThanOrEqual(HUB_MAX_ZOOM);
      for (const id of [GOAL_ID, "orchestrator", ...hubRing(run.state, run.model, "orchestrator")]) expect(onScreen(run.box(id), viewport), `${direction} ${id}`).toBe(true);
    }
  });

  it("at the start of a replay leaves room where the first agents appear", () => {
    const events = streamed(4);
    for (const direction of ["TB", "LR"] as const) {
      const viewport = view(events, 2, direction).opening();
      const later = view(events, 6, direction);
      for (const id of ["orchestrator", "w0", "w1"]) expect(onScreen(later.box(id), viewport), `${direction} ${id}`).toBe(true);
    }
  });

  it("does not shrink a huge run to fit: the hub's neighbourhood stays readable", () => {
    const events = streamed(300);
    for (const direction of ["TB", "LR"] as const) {
      const run = view(events, events.length, direction);
      const viewport = run.opening();
      const { minX, minY, maxX, maxY } = run.layout.bounds;
      const fitAll = Math.min(screen.width / (maxX - minX), screen.height / (maxY - minY));
      expect(fitAll).toBeLessThan(HUB_MIN_ZOOM / 2);
      expect(viewport.zoom).toBe(HUB_MIN_ZOOM);
      expect(onScreen(run.box("orchestrator"), viewport)).toBe(true);
    }
  });
});

describe("flow packets", () => {
  it("colours packets by what moved and scales travel time with edge length", () => {
    expect(packetTone("spawn", false)).toBe("spawn");
    expect(packetTone("spawn", true)).toBe("result");
    expect(packetTone("return", false)).toBe("result");
    expect(packetTone("message", false)).toBe("message");
    expect(packetTone("merge", false, "merged")).toBe("merge");
    expect(packetTone("merge", false, "conflict")).toBe("conflict");
    expect(packetDuration(10)).toBe(600);
    expect(packetDuration(240)).toBe(660);
    expect(packetDuration(5000)).toBe(900);
  });
});

describe("plural fixes", () => {
  it("replaces (s) with the right form", () => {
    expect(fixPlurals("Running 1 task(s)")).toBe("Running 1 task");
    expect(fixPlurals("Running 3 task(s)")).toBe("Running 3 tasks");
    expect(fixPlurals("Merged 1,204 file(s)")).toBe("Merged 1,204 files");
    expect(fixPlurals("Nothing to fix")).toBe("Nothing to fix");
  });
});

function crosses(points: Point[], rect: Rect): boolean {
  for (let i = 1; i < points.length; i++) if (segmentHits(points[i - 1]!, points[i]!, rect)) return true;
  return false;
}

describe("edge routing", () => {
  it("puts ports on the border, or on the circle for round nodes", () => {
    const card = { x: 0, y: 0, width: 200, height: 60 };
    expect(portOn(card, "right")).toEqual({ x: 200, y: 30, side: "right" });
    expect(portOn(card, "left", 12)).toEqual({ x: 0, y: 42, side: "left" });
    const hub = { x: 0, y: 0, width: 56, height: 56, round: true };
    const port = portOn(hub, "right", 12);
    expect(Math.hypot(port.x - 28, port.y - 28)).toBeCloseTo(28, 5);
  });

  it("starts and ends on the ports, leaves them square on and goes around nodes in the way", () => {
    const from = portOn({ x: 0, y: 0, width: 100, height: 40 }, "right");
    const to = portOn({ x: 400, y: 0, width: 100, height: 40 }, "left");
    const wall = { x: 180, y: -40, width: 120, height: 120 };
    const points = routeEdge({ from: [from], to: [to], obstacles: [wall] });
    expect(points[0]).toMatchObject({ x: from.x, y: from.y });
    expect(points.at(-1)).toMatchObject({ x: to.x, y: to.y });
    expect(points[1]!.y).toBe(from.y);
    expect(points[1]!.x - from.x).toBeGreaterThanOrEqual(STUB);
    expect(crosses(points, wall)).toBe(false);
    for (let i = 1; i < points.length; i++) expect(points[i]!.x === points[i - 1]!.x || points[i]!.y === points[i - 1]!.y).toBe(true);
  });

  it("routes between laid-out nodes without crossing the orchestrator label or other cards", () => {
    const state = foldEvents(ghostlineEvents());
    const model = buildGraphModel(state, new Set());
    const layout = layoutGraph(state, model, { direction: "LR", goal: false });
    const boxes = model.cards.map((id) => ({ id, type: id === "orchestrator" ? "orchestrator" : "agent", ...layout.positions[id]!, ...(id === "orchestrator" ? SIZES.orchestrator : SIZES.card) }));
    const geometry = buildGeometry(boxes, "LR");
    const points = routeBetween(geometry, "campaign", "orchestrator");
    expect(points.length).toBeGreaterThanOrEqual(2);
    for (const extra of geometry.extras.values()) expect(crosses(points.slice(1, -1), extra)).toBe(false);
    const hub = boxes.find((box) => box.id === "orchestrator")!;
    const mem = memoryPosition(hub, "LR");
    const trunk = memoryTrunkRoute(buildGeometry([...boxes, { id: MEMORY_NODE_ID, type: "memory", ...mem, ...SIZES.memory }], "LR"), MEMORY_NODE_ID, "orchestrator");
    expect(trunk.at(-1)!.y).toBeCloseTo(hub.y + hub.height, 0);
  });
});

describe("memory edges", () => {
  function withMemory(): RunEvent[] {
    const events = ghostlineEvents();
    for (let i = 0; i < 25; i++) events.push(event({ type: "memory_write", agentId: "engine", kind: i % 2 ? "fact" : "progress", file: i % 3 ? "facts.md" : "progress.md", text: `note ${i}` }));
    events.push(event({ type: "memory_read", agentId: "campaign", slices: [{ source: "plan", kind: "plan", chars: 400 }] }));
    events.push(event({ type: "memory_write", agentId: "engine/b", kind: "fact", file: "facts.md", text: "one" }));
    return events;
  }

  it("draws one edge per agent with its counts, plus a single trunk to the orchestrator", () => {
    const state = foldEvents(withMemory());
    const model = buildGraphModel(state, new Set());
    const edges = buildFlowEdges(state, model.visible, { dependencies: false, memory: true });
    const memory = edges.filter((edge) => edge.data.kind === "memory");
    expect(memory.map((edge) => edge.source).sort()).toEqual(["campaign", "engine", "engine/b"]);
    const engine = memory.find((edge) => edge.source === "engine")!;
    expect(engine.data).toMatchObject({ writes: 25, reads: 0, wroteLast: true });
    expect(memory.find((edge) => edge.source === "campaign")!.data).toMatchObject({ writes: 0, reads: 1, wroteLast: false });
    const trunks = edges.filter((edge) => edge.data.kind === "memory-trunk");
    expect(trunks).toHaveLength(1);
    expect(trunks[0]).toMatchObject({ source: MEMORY_NODE_ID, target: "orchestrator" });
    expect(trunks[0]!.data.info).toContain("26 entries in 2 files from 2 agents");
    expect(trunks[0]!.data.info).toContain("1 brief");
    expect(buildFlowEdges(state, model.visible, { dependencies: false, memory: false }).some((edge) => edge.data.kind.startsWith("memory"))).toBe(false);
  });

  it("focuses memory on the agents that touched it", () => {
    const state = foldEvents(withMemory());
    const focus = memoryFocus(state, buildGraphModel(state, new Set()));
    for (const id of [MEMORY_NODE_ID, "orchestrator", "engine", "campaign", "engine/b"]) expect(focus.has(id)).toBe(true);
    expect(focus.has("planner-1")).toBe(false);
  });
});

describe("wide fan-outs", () => {
  function wide(count: number): RunEvent[] {
    seq = 0;
    const events = [
      event({ type: "run_started", runId: "r1", goal: "G", repo: "/r", baseSha: "a", integrationBranch: "octoswarm/r1", budget: {} }),
      spawn("orchestrator", undefined, "orchestrator", "Orchestrator"),
    ];
    for (let i = 0; i < count; i++) events.push(spawn(`w${i}`, "orchestrator", "worker", `Worker ${i}`, { taskId: `w${i}` }));
    events.push(spawn("w3/a", "w3", "subagent", "Sub"));
    events.push(event({ type: "agent_finished", agentId: "w3/a", status: "done" }));
    for (let i = 0; i < count; i++) if (i !== 10) events.push(event({ type: "agent_finished", agentId: `w${i}`, status: "done" }));
    return events;
  }

  it("wraps a wide rank into columns under the orchestrator when laid out top down", () => {
    const state = foldEvents(wide(20));
    const model = buildGraphModel(state, new Set());
    const layout = layoutGraph(state, model, { direction: "TB", goal: false });
    const hub = layout.positions.orchestrator!;
    const xs = new Set(Array.from({ length: 20 }, (_, i) => layout.positions[`w${i}`]!.x));
    expect(xs.size).toBeGreaterThan(1);
    expect(xs.size).toBeLessThan(20);
    for (let i = 0; i < 20; i++) expect(layout.positions[`w${i}`]!.y).toBeGreaterThan(hub.y);
    expect(layout.positions[groupIdFor("w3")]!.y).toBeGreaterThan(layout.positions.w3!.y);
    const comb = layout.combs.w0!;
    expect(comb[0]!.y).toBe(hub.y + SIZES.orchestrator.height);
    expect(comb.at(-1)!.x).toBe(layout.positions.w0!.x);
    const lr = layoutGraph(state, model, { direction: "LR", goal: false });
    expect(Object.keys(lr.combs)).toHaveLength(0);
    const narrow = foldEvents(wide(WRAP_CHILDREN));
    expect(Object.keys(layoutGraph(narrow, buildGraphModel(narrow, new Set()), { direction: "TB", goal: false }).combs)).toHaveLength(0);
  });

  it("frames a running agent with its neighbours and the orchestrator", () => {
    const state = foldEvents(wide(20));
    const model = buildGraphModel(state, new Set());
    const layout = layoutGraph(state, model, { direction: "LR", goal: false });
    const { work, withRoot } = cameraFocus(state, model, undefined, { positions: layout.positions, direction: "LR" });
    expect(work).toContain("w10");
    expect(work.length).toBe(5);
    expect(work).not.toContain("orchestrator");
    expect(withRoot[0]).toBe("orchestrator");
    const byY = Array.from({ length: 20 }, (_, i) => `w${i}`).sort((a, b) => layout.positions[a]!.y - layout.positions[b]!.y);
    const at = byY.indexOf("w10");
    expect(new Set(work)).toEqual(new Set(byY.slice(at - 2, at + 3)));
  });
});

describe("edges after a fast fan-out", () => {
  /** Where React Flow puts an edge's end on a handle (getHandlePosition in @xyflow/system). */
  function handlePoint(handle: HandleSpec, at: { x: number; y: number }): Point {
    const x = at.x + handle.x;
    const y = at.y + handle.y;
    if (handle.position === "left") return { x, y: y + handle.height / 2 };
    if (handle.position === "right") return { x: x + handle.width, y: y + handle.height / 2 };
    if (handle.position === "top") return { x: x + handle.width / 2, y };
    return { x: x + handle.width / 2, y: y + handle.height };
  }

  /** The handles AgentGraph declares on a laid-out card or group. */
  function handlesOf(state: RunState, model: GraphModel, id: string, direction: "LR" | "TB", fromSide: boolean): HandleSpec[] {
    const group = model.groups.find((item) => item.id === id);
    if (group) return nodeHandles(groupSize(group), direction, { source: false });
    return nodeHandles(state.agents[id]?.role === "orchestrator" ? SIZES.orchestrator : SIZES.card, direction, { fromSide });
  }

  function burst(count: number): RunEvent[] {
    seq = 0;
    const events = [
      event({ type: "run_started", runId: "r1", goal: "G", repo: "/r", baseSha: "a", integrationBranch: "octoswarm/r1", budget: {} }),
      spawn("orchestrator", undefined, "orchestrator", "Orchestrator"),
    ];
    for (let i = 0; i < count; i++) {
      events.push(spawn(`w${i}`, "orchestrator", "worker", `Worker ${i}`, { taskId: `w${i}` }));
      if (i % 7 === 3) events.push(spawn(`w${i}/s`, `w${i}`, "subagent", `Helper ${i}`));
    }
    return events;
  }

  it("puts handles on the border, facing the parent and the children, in either direction", () => {
    const card = { width: 288, height: 52 };
    const at = { x: 100, y: 40 };
    const ends = (direction: "LR" | "TB", fromSide = false) => Object.fromEntries(nodeHandles(card, direction, { fromSide }).map((handle) => [`${handle.id}:${handle.type}:${handle.position}`, handlePoint(handle, at)]));
    expect(ends("LR")).toEqual({ "in:target:left": { x: 100, y: 66 }, "out:source:right": { x: 388, y: 66 } });
    expect(ends("TB")).toEqual({ "in:target:top": { x: 244, y: 40 }, "out:source:bottom": { x: 244, y: 92 } });
    expect(ends("TB", true)["in:target:left"]).toEqual({ x: 100, y: 66 });
    expect(nodeHandles(SIZES.goal, "LR", { target: false }).map((handle) => handle.type)).toEqual(["source"]);
    expect(nodeHandles(groupSize({ members: ["a"], collapsed: false }), "TB", { source: false }).map((handle) => handle.type)).toEqual(["target"]);
  });

  it("declares both ends of every tree edge at every step of a burst, so no edge waits on the DOM", () => {
    const events = burst(100);
    let routed = 0;
    for (const direction of ["LR", "TB"] as const) {
      const state = createRunState();
      events.forEach((item, index) => {
        applyEvent(state, item);
        if (index % 9 !== 0 && index !== events.length - 1) return;
        const model = buildGraphModel(state, new Set());
        const layout = layoutGraph(state, model, { direction, goal: false });
        const children = [...model.cards.filter((id) => state.agents[id]?.parentId).map((id) => [id, state.agents[id]!.parentId!] as const), ...model.groups.map((group) => [group.id, group.parentId] as const)];
        for (const [id, parentId] of children) {
          const source = model.groupOf[parentId] ?? parentId;
          const out = handlesOf(state, model, source, direction, layout.combs[source] !== undefined).find((handle) => handle.id === "out");
          const into = handlesOf(state, model, id, direction, layout.combs[id] !== undefined).find((handle) => handle.id === "in");
          expect(out?.type, `${source} -> ${id}`).toBe("source");
          expect(into?.type, `${source} -> ${id}`).toBe("target");
          // A wrapped fan-out draws its own route; it must end where the card's handle is.
          const comb = layout.combs[id];
          if (!comb) continue;
          expect(comb.at(-1)).toEqual(handlePoint(into!, layout.positions[id]!));
          routed++;
        }
      });
      expect(state.agentOrder).toHaveLength(115);
    }
    expect(routed).toBeGreaterThan(100);
  });

  it("keeps a collapsed group's edge, and puts the trunk's handles where merge routes end", () => {
    const state = foldEvents(ghostlineEvents());
    const collapsed = buildGraphModel(state, new Set([groupIdFor("engine")]));
    const group = collapsed.groups.find((item) => item.id === groupIdFor("engine"))!;
    expect(nodeHandles(groupSize(group), "LR", { source: false })).toEqual([{ id: "in", type: "target", position: "left", x: 0, y: SIZES.group.collapsedHeight / 2 - 1, width: 2, height: 2 }]);
    for (const direction of ["LR", "TB"] as const) {
      const trunk = { x: 500, y: 300, width: 196, height: 120 };
      const seqs = state.merges.map((record) => record.seq);
      expect(seqs.length).toBeGreaterThan(0);
      const handles = trunkHandles(trunk, direction, seqs);
      seqs.forEach((mergeSeq, index) => {
        const handle = handles.find((item) => item.id === `m-${mergeSeq}`)!;
        expect(handle.type).toBe("target");
        const port = trunkPort(trunk, index, direction);
        expect(handlePoint(handle, trunk)).toEqual({ x: port.x, y: port.y });
      });
    }
  });
});
