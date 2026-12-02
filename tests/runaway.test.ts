import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type HeavyConfig, type ReaperConfig } from "../src/config/config.js";
import type { EventLog } from "../src/events/log.js";
import type { ProcessReapedEvent, RunEvent } from "../src/events/types.js";
import { ContainerProbe, parseContainerLine, parseSize, type ContainerDeps } from "../src/processes/containers.js";
import { ProcessReaper, type ReaperDeps } from "../src/processes/reaper.js";
import type { ProcInfo, ProcTable } from "../src/processes/scan.js";
import { runEventLines, runawayLines } from "../src/projects/log-lines.js";
import { HeavySlots, installShims, newToken, startHeavyEndpoint, type HeavyHolder } from "../src/resources/heavy.js";
import { ProgressTracker, RunawayWatch, agentLimitBytes, autoCommandLimitBytes, commandLimitBytes, commandTimeoutMs, nodeRunawayDeps, type PressureView, type RunawayDeps } from "../src/resources/runaway.js";
import { foldEvents } from "../src/state/run-state.js";
import { tempDir } from "./helpers.js";

const GB = 1024 ** 3;
const MIN = 60_000;
const RUN = "20261019-run";
const SELF = 100;

function proc(pid: number, ppid: number, extra: Partial<ProcInfo> = {}): ProcInfo {
  return { pid, ppid, pgid: extra.pgid ?? pid, start: extra.start ?? `s${pid}`, name: extra.name ?? `p${pid}`, rssBytes: extra.rssBytes ?? 10 * 1024 * 1024, state: "S", cpuTicks: 0, ...extra };
}

/** A machine whose processes the test edits; signals are recorded and SIGTERM/SIGKILL remove the process. */
class FakeMachine {
  readonly table: ProcTable = new Map();
  readonly signals: [number, NodeJS.Signals][] = [];
  /** Pids that ignore every signal (stuck in the kernel). */
  readonly stuck = new Set<number>();
  clock = Date.now();

  constructor(rows: ProcInfo[]) {
    for (const row of [proc(1, 0, { name: "systemd" }), proc(SELF, 1, { name: "node" }), ...rows]) this.table.set(row.pid, row);
  }

  signal(pid: number, signal: NodeJS.Signals): boolean {
    this.signals.push([pid, signal]);
    if ((signal === "SIGTERM" || signal === "SIGKILL") && !this.stuck.has(pid)) this.table.delete(pid);
    return true;
  }

  reaperDeps(): ReaperDeps {
    return {
      scan: async () => new Map(this.table),
      same: (pid, start) => this.table.get(pid)?.start === start,
      startOf: (pid) => this.table.get(pid)?.start,
      signal: (pid, signal) => this.signal(pid, signal),
      sleep: async () => undefined,
      docker: async () => ({ stdout: "" }),
      selfPid: SELF,
    };
  }

  runawayDeps(): RunawayDeps {
    return { scan: async () => new Map(this.table), anonBytes: (info) => info.rssBytes, signal: (pid, signal) => this.signal(pid, signal), now: () => this.clock, clockTicks: 100, selfPid: SELF };
  }

  killed(): number[] {
    return [...new Set(this.signals.filter(([, signal]) => signal === "SIGTERM" || signal === "SIGKILL").map(([pid]) => pid))].sort((a, b) => a - b);
  }
}

/** A docker that knows a fixed set of running containers, for the probe. */
type FakeContainer = { id: string; name: string; run?: string; owner?: string; heavy?: string; bytes: number; cpu?: string };

function fakeDocker(list: () => FakeContainer[]): { deps: ContainerDeps; calls: string[][] } {
  const calls: string[][] = [];
  let now = Date.now();
  const deps: ContainerDeps = {
    platform: "darwin",
    read: () => undefined,
    now: () => (now += 10_000),
    docker: async (args) => {
      calls.push(args);
      const containers = list();
      if (args[0] === "ps" && args.includes("--format")) return containers.map((item) => [item.id, item.name, item.run ?? "", item.owner ?? "", item.heavy ?? ""].join("\t")).join("\n");
      if (args[0] === "stats") return containers.filter((item) => args.includes(item.id)).map((item) => `${item.id}\t${(item.bytes / GB).toFixed(2)}GiB / 251GiB\t${item.cpu ?? "50.00%"}`).join("\n");
      return "";
    },
  };
  return { deps, calls };
}

function setup(rows: ProcInfo[], options: { reaper?: Partial<ReaperConfig>; heavy?: Partial<HeavyConfig>; view?: Partial<PressureView>; containers?: FakeContainer[] | ((slots: HeavySlots) => FakeContainer[]) } = {}) {
  const machine = new FakeMachine(rows);
  const events: RunEvent[] = [];
  const log = { append: (event: RunEvent) => (events.push(event), event) } as unknown as EventLog;
  const processes = new ProcessReaper(RUN, { reapOnExit: true, graceSeconds: 0, docker: true, guardKills: false }, machine.reaperDeps());
  const slots = new HeavySlots(2 * GB, () => ({ level: "ok", usedBytes: 0, softBytes: 1000 * GB }));
  const containers = options.containers;
  const docker = fakeDocker(() => (typeof containers === "function" ? containers(slots) : (containers ?? [])));
  const notes: { agentId: string; subject: string; body: string }[] = [];
  let view: PressureView = { pressure: false, severe: false, limitBytes: 64 * GB, ...options.view };
  const watch = new RunawayWatch({
    reaper: { ...DEFAULT_CONFIG.resources.reaper, ...options.reaper },
    heavy: { ...DEFAULT_CONFIG.resources.heavy, ...options.heavy },
    slots,
    processes,
    log,
    view: () => view,
    docker: true,
    probe: new ContainerProbe(docker.deps),
    deps: machine.runawayDeps(),
    taskOf: (agentId) => agentId.split("-")[0],
    notify: (agentId, subject, body) => notes.push({ agentId, subject, body }),
  });
  const reaped = (): ProcessReapedEvent[] => events.filter((event): event is ProcessReapedEvent => event.type === "process_reaped");
  return { machine, events, reaped, processes, slots, watch, docker, notes, setView: (next: Partial<PressureView>) => (view = { ...view, ...next }) };
}

/** An agent CLI (pid 200, owner t1-a1) whose shell (300) runs a heavy command's shim (400) and the command (401). */
function agentWithHeavy(command: Partial<ProcInfo> = {}): ProcInfo[] {
  return [
    proc(200, 1, { name: "claude", run: RUN, owner: "t1-a1" }),
    proc(300, 200, { name: "bash", run: RUN, owner: "t1-a1" }),
    proc(400, 300, { name: "godot", run: RUN, owner: "t1-a1" }),
    proc(401, 400, { name: "godot", run: RUN, owner: "t1-a1", ...command }),
  ];
}

function grant(slots: HeavySlots, name: string, agentId: string, pid: number): HeavyHolder {
  const { grant: holder } = slots.request(`shim:${pid}`, name, { agentId, pid });
  if (!holder) throw new Error("not granted");
  return holder;
}

describe("runaway limits", () => {
  it("derive the heavy command limit from the machine", () => {
    expect(autoCommandLimitBytes(16 * GB) / GB).toBe(8);
    expect(autoCommandLimitBytes(64 * GB) / GB).toBe(8);
    expect(autoCommandLimitBytes(214 * GB) / GB).toBeCloseTo(26.75);
    expect(commandLimitBytes({ maxCommandGB: 10 }, 214 * GB)).toBe(10 * GB);
    expect(commandLimitBytes({ maxCommandGB: 0 }, 214 * GB)).toBe(0);
    expect(agentLimitBytes({}, {}, 64 * GB)).toBe(12 * GB);
    expect(agentLimitBytes({ maxAgentGB: 20 }, {}, 64 * GB)).toBe(20 * GB);
  });

  it("time a command by its typical run, at least 30 minutes, 120 before one finished", () => {
    expect(commandTimeoutMs({}, undefined)).toBe(120 * MIN);
    expect(commandTimeoutMs({}, 4 * MIN)).toBe(30 * MIN);
    expect(commandTimeoutMs({}, 20 * MIN)).toBe(100 * MIN);
    expect(commandTimeoutMs({ maxCommandMinutes: 45 }, 20 * MIN)).toBe(45 * MIN);
    expect(commandTimeoutMs({ maxCommandMinutes: 0 }, 20 * MIN)).toBe(0);
  });

  it("count no progress from CPU samples, and D state when asked", () => {
    const tracker = new ProgressTracker();
    const at = (minute: number) => 1_000_000 + minute * MIN;
    expect(tracker.record("a", at(0), 5, false, false, 20 * MIN)).toBe(0);
    expect(tracker.record("a", at(5), 5.5, false, false, 20 * MIN)).toBe(5 * MIN);
    expect(tracker.record("a", at(10), 60, false, false, 20 * MIN)).toBe(0);
    expect(tracker.record("d", at(0), 1, true, true, 20 * MIN)).toBe(0);
    expect(tracker.record("d", at(5), 1, false, true, 20 * MIN)).toBe(0);
    expect(tracker.record("d", at(10), 1, true, true, 20 * MIN)).toBe(0);
    expect(tracker.record("d", at(15), 1, true, true, 20 * MIN)).toBe(5 * MIN);
    expect(tracker.record("u", at(0), undefined, true, false, 20 * MIN)).toBe(0);
  });
});

describe("runaway config", () => {
  it("parses resources.reaper and the heavy command limits", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxCommandGB: 10, maxCommandMinutes: "auto" }, reaper: { hungMinutes: 15, pressureGraceMinutes: 1, estimateFactor: 3, maxAgentGB: 40, maxRepeats: 0 } } });
    expect(config.resources.heavy.maxCommandGB).toBe(10);
    expect(config.resources.heavy.maxCommandMinutes).toBeUndefined();
    expect(config.resources.reaper).toEqual({ enabled: true, estimateFactor: 3, maxAgentGB: 40, hungMinutes: 15, pressureGraceMinutes: 1, maxRepeats: 0 });
    expect(mergeConfig(DEFAULT_CONFIG, { resources: { reaper: false } }).resources.reaper.enabled).toBe(false);
    expect(DEFAULT_CONFIG.resources.reaper).toEqual({ enabled: true, estimateFactor: 2, hungMinutes: 10, pressureGraceMinutes: 2, maxRepeats: 2 });
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { reaper: { maxRepeats: 1.5 } } })).toThrow(/maxRepeats/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { reaper: { killAll: true } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { reaper: { estimateFactor: 0.5 } } })).toThrow(/estimateFactor/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { resources: { heavy: { maxCommandGB: -1 } } })).toThrow(/maxCommandGB/);
  });
});

describe("runaway heavy commands", () => {
  it("are stopped over the memory limit; the shim is spared to tell the agent, which also gets a message", async () => {
    const { machine, slots, watch, reaped, notes } = setup(agentWithHeavy({ rssBytes: 16 * GB }), { heavy: { maxCommandGB: 10 } });
    const holder = grant(slots, "godot", "t1-a1", 400);

    await watch.tick();

    expect(machine.killed()).toEqual([401]);
    expect(reaped()).toEqual([expect.objectContaining({ owner: "t1-a1", agentId: "t1-a1", taskId: "t1", kind: "heavy", name: "godot", reason: "memory", limitBytes: 10 * GB, pressure: "none" })]);
    expect(reaped()[0]!.bytes).toBeGreaterThanOrEqual(16 * GB);
    expect(holder.reaped).toMatch(/^killed by Octoswarm: godot used 16\.0 GB, over the 10\.0 GB limit for one heavy command/);
    expect(notes).toEqual([expect.objectContaining({ agentId: "t1-a1", subject: "Octoswarm stopped godot" })]);
    expect(notes[0]!.body).toContain(holder.reaped!);
  });

  it("carry their signature and repeat count, and warn the agent at maxRepeats that an unchanged rerun is refused", async () => {
    const { slots, watch, reaped } = setup(agentWithHeavy({ rssBytes: 16 * GB }), { heavy: { maxCommandGB: 10 }, reaper: { maxRepeats: 2 } });
    const { grant: holder } = slots.request("ticket:t1-a1:godot:4242", "godot", { agentId: "t1-a1", pid: 400, ticket: true });
    (watch as unknown as { options: { repeats: (signature: string) => number } }).options.repeats = (signature) => (signature === "t1:godot:4242" ? 1 : 0);
    await watch.tick();
    expect(reaped()[0]).toMatchObject({ signature: "t1:godot:4242", repeat: 2 });
    expect(holder!.reaped).toContain("This exact command has now been stopped 2 times in this task (most memory: 16.0 GB); running it again unchanged will be refused.");
  });

  it("are stopped past their time limit", async () => {
    const { machine, slots, watch, reaped } = setup(agentWithHeavy(), { heavy: { maxCommandMinutes: 30 } });
    grant(slots, "godot", "t1-a1", 400);
    await watch.tick();
    expect(reaped()).toEqual([]);
    machine.clock += 31 * MIN;
    await watch.tick();
    expect(reaped()).toEqual([expect.objectContaining({ reason: "timeout", limitMs: 30 * MIN })]);
    expect(reaped()[0]!.message).toMatch(/godot ran 31 min, past its 30 min limit/);
  });

  it("making no progress are stopped only while memory is under pressure", async () => {
    const { machine, slots, watch, reaped, setView } = setup(agentWithHeavy({ name: "godot", rssBytes: 3 * GB, cpuTicks: 500 }), { heavy: { maxCommandMinutes: 0 } });
    grant(slots, "godot", "t1-a1", 400);
    for (let minute = 0; minute <= 12; minute++) {
      await watch.tick();
      machine.clock += MIN;
    }
    expect(reaped()).toEqual([]);
    setView({ pressure: true });
    await watch.tick();
    expect(machine.killed()).toEqual([401]);
    expect(reaped()).toEqual([expect.objectContaining({ reason: "hung", pressure: "pressure" })]);
    expect(reaped()[0]!.limitMs).toBeGreaterThanOrEqual(10 * MIN);
  });

  it("that keep using CPU are not hung", async () => {
    const { machine, slots, watch, reaped } = setup(agentWithHeavy({ cpuTicks: 0 }), { heavy: { maxCommandMinutes: 0 }, view: { pressure: true } });
    grant(slots, "godot", "t1-a1", 400);
    for (let minute = 0; minute <= 12; minute++) {
      machine.table.get(401)!.cpuTicks! += 60 * 100;
      await watch.tick();
      machine.clock += MIN;
    }
    expect(reaped()).toEqual([]);
  });

  it("under severe pressure, over their learned estimate, go largest first, one per look", async () => {
    const rows = [
      ...agentWithHeavy({ rssBytes: 9 * GB }),
      proc(210, 1, { name: "claude", run: RUN, owner: "t2-a1" }),
      proc(310, 210, { name: "bash", run: RUN, owner: "t2-a1" }),
      proc(410, 310, { name: "godot", run: RUN, owner: "t2-a1" }),
      proc(411, 410, { name: "godot", run: RUN, owner: "t2-a1", rssBytes: 12 * GB }),
    ];
    const { machine, slots, watch, reaped } = setup(rows, { heavy: { maxCommandGB: 0, maxCommandMinutes: 0 }, view: { pressure: true, severe: true } });
    const learn = slots.request("learn", "godot", {}).grant!;
    learn.peakBytes = 4 * GB;
    slots.release(learn.id);
    grant(slots, "godot", "t1-a1", 400);
    grant(slots, "godot", "t2-a1", 410);

    await watch.tick();
    expect(machine.killed()).toEqual([411]);
    expect(reaped()).toEqual([expect.objectContaining({ owner: "t2-a1", reason: "estimate", limitBytes: 4 * GB, pressure: "severe" })]);
    await watch.tick();
    expect(machine.killed()).toEqual([401, 411]);
  });

  it("stuck in the kernel: the shim is told to stop waiting", async () => {
    const { machine, slots, watch, reaped } = setup(agentWithHeavy({ rssBytes: 16 * GB, state: "D" }), { heavy: { maxCommandGB: 10 } });
    grant(slots, "godot", "t1-a1", 400);
    machine.stuck.add(401);
    await watch.tick();
    expect(machine.signals).toContainEqual([400, "SIGUSR1"]);
    expect(reaped()[0]).toMatchObject({ survivors: 1, forced: 1 });
    await watch.tick();
    expect(reaped()).toHaveLength(1);
  });
});

describe("gates", () => {
  it("are never stopped as runaways, but their containers count toward their estimate", async () => {
    const rows = [proc(500, 1, { name: "sh", run: RUN, owner: "gate:t1:abc" }), proc(501, 500, { name: "node", run: RUN, owner: "gate:t1:abc", rssBytes: 40 * GB })];
    const { machine, slots, watch, reaped, processes } = setup(rows, {
      heavy: { maxCommandGB: 1, maxCommandMinutes: 1 },
      view: { pressure: true, severe: true },
      containers: [{ id: "c1", name: "gate-export", run: RUN, owner: "gate:t1:abc", bytes: 6 * GB }],
    });
    processes.track("gate:t1:abc", 500);
    const holder = slots.request("gate:1", "merge check", { gate: true, estimateKey: "merge check: export #1" }).grant!;
    slots.attach(holder.id, 500);
    for (let minute = 0; minute <= 15; minute++) {
      await watch.tick();
      machine.clock += MIN;
    }
    expect(reaped()).toEqual([]);
    expect(machine.killed()).toEqual([]);
    expect(holder.externalBytes).toBeCloseTo(6 * GB, -7);
    slots.observe(() => ({ bytes: 40 * GB, pids: [500, 501] }), () => true);
    slots.release(holder.id);
    expect(slots.learnedEstimate("merge check: export #1")).toBeGreaterThanOrEqual(46 * GB - GB / 10);
  });
});

describe("containers", () => {
  it("labelled for a heavy command count as its memory, are stopped with it, and raise its estimate", async () => {
    const { machine, slots, watch, reaped, docker } = setup(agentWithHeavy({ rssBytes: GB }), {
      heavy: { maxCommandGB: 10 },
      containers: [{ id: "c-export", name: "export-1", run: RUN, owner: "t1-a1", bytes: 15 * GB }],
    });
    const holder = grant(slots, "godot", "t1-a1", 400);
    await watch.tick();
    expect(reaped()).toEqual([expect.objectContaining({ reason: "memory", containers: ["c-export"] })]);
    expect(reaped()[0]!.bytes).toBeGreaterThan(15 * GB);
    expect(docker.calls).toContainEqual(["stop", "-t", "10", "c-export"]);
    expect(machine.killed()).toEqual([401]);
    expect(holder.externalBytes).toBeCloseTo(15 * GB, -7);
    slots.release(holder.id);
    expect(slots.learnedEstimate("godot")).toBeGreaterThanOrEqual(15 * GB);
  });

  it("labelled for an agent running two heavy commands count toward the agent, unless the heavy label names one", async () => {
    const rows = [...agentWithHeavy({ rssBytes: GB }), proc(402, 300, { name: "blender", run: RUN, owner: "t1-a1" }), proc(403, 402, { name: "blender", run: RUN, owner: "t1-a1", rssBytes: GB })];
    const heavy = { maxCommandGB: 0, maxCommandMinutes: 0 };
    const unlabelled = setup(rows, { heavy, containers: [{ id: "c2", name: "render", run: RUN, owner: "t1-a1", bytes: 3 * GB }] });
    const godot = grant(unlabelled.slots, "godot", "t1-a1", 400);
    const blender = grant(unlabelled.slots, "blender", "t1-a1", 402);
    await unlabelled.watch.tick();
    expect(godot.externalBytes ?? 0).toBe(0);
    expect(blender.externalBytes ?? 0).toBe(0);

    const labelled = setup(rows, { heavy, containers: (slots) => [{ id: "c3", name: "render", run: RUN, owner: "t1-a1", heavy: slots.running().find((holder) => holder.name === "blender")?.id, bytes: 3 * GB }] });
    const g = grant(labelled.slots, "godot", "t1-a1", 400);
    const b = grant(labelled.slots, "blender", "t1-a1", 402);
    await labelled.watch.tick();
    expect(g.externalBytes ?? 0).toBe(0);
    expect(b.externalBytes).toBeCloseTo(3 * GB, -7);
  });

  it("started by `docker run --name` in an agent's tool count toward the agent", async () => {
    const rows = [proc(200, 1, { name: "claude", run: RUN, owner: "t1-a1" }), proc(300, 200, { name: "bash", run: RUN, owner: "t1-a1" }), proc(301, 300, { name: "docker", run: RUN, owner: "t1-a1", argv: ["docker", "run", "--rm", "--name", "big-job", "img"] })];
    const { machine, watch, reaped, processes, docker } = setup(rows, { reaper: { maxAgentGB: 8 }, containers: [{ id: "c9", name: "big-job", bytes: 9 * GB }] });
    processes.track("t1-a1", 200);
    await watch.tick();
    expect(reaped()).toEqual([expect.objectContaining({ kind: "agent", reason: "memory", limitBytes: 8 * GB, containers: ["c9"] })]);
    expect(machine.killed()).toEqual([300, 301]);
    expect(machine.table.has(200)).toBe(true);
    expect(docker.calls).toContainEqual(["stop", "-t", "10", "c9"]);
  });

  it("parse docker's output", () => {
    expect(parseSize("15.2GiB")).toBeCloseTo(15.2 * GB);
    expect(parseSize("512MiB")).toBe(512 * 1024 ** 2);
    expect(parseSize("1.5GB")).toBe(1.5e9);
    expect(parseSize("n/a")).toBeUndefined();
    expect(parseContainerLine("abc\tjob\t20261019-run\tt1-a1\t")).toEqual({ id: "abc", name: "job", run: "20261019-run", owner: "t1-a1" });
    expect(parseContainerLine("")).toBeUndefined();
  });

  it("read the working set, CPU and D state from the container's cgroup on Linux", async () => {
    const files: Record<string, string> = {
      "/proc/77/cgroup": "0::/system.slice/docker-abc.scope\n",
      "/sys/fs/cgroup/system.slice/docker-abc.scope/memory.current": String(10 * GB),
      "/sys/fs/cgroup/system.slice/docker-abc.scope/memory.stat": `anon ${8 * GB}\nactive_file ${GB}\ninactive_file ${GB}\n`,
      "/sys/fs/cgroup/system.slice/docker-abc.scope/cpu.stat": "usage_usec 4500000\n",
      "/sys/fs/cgroup/system.slice/docker-abc.scope/cgroup.procs": "77\n78\n",
      "/proc/77/stat": "77 (godot) S 1 77 77 0",
      "/proc/78/stat": "78 (godot) D 77 77 77 0",
    };
    const probe = new ContainerProbe({ platform: "linux", now: () => 0, read: (path) => files[path], docker: async (args) => (args[0] === "inspect" ? "abc\t77\n" : "") });
    expect((await probe.usage(["abc"])).get("abc")).toEqual({ bytes: 8 * GB, cpuSeconds: 4.5, dState: true });
  });

  it("are left alone when docker is not installed", async () => {
    const probe = new ContainerProbe({ platform: "linux", now: () => 0, read: () => undefined, docker: async () => Promise.reject(Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" })) });
    expect(await probe.list()).toEqual([]);
    expect(probe.usable()).toBe(false);
  });
});

describe("agents", () => {
  const rows = [
    proc(200, 1, { name: "claude", run: RUN, owner: "t1-a1", rssBytes: GB }),
    proc(300, 200, { name: "bash", run: RUN, owner: "t1-a1" }),
    proc(301, 300, { name: "python", run: RUN, owner: "t1-a1", rssBytes: 11 * GB }),
    proc(310, 200, { name: "bash", run: RUN, owner: "t1-a1" }),
    proc(311, 310, { name: "vite", run: RUN, owner: "t1-a1", rssBytes: GB }),
  ];

  it("over their limit lose their largest tool, never the CLI", async () => {
    const { machine, watch, reaped, processes, notes } = setup(rows, { reaper: { maxAgentGB: 12 } });
    processes.track("t1-a1", 200);
    await watch.tick();
    expect(machine.killed()).toEqual([300, 301]);
    expect(reaped()).toEqual([expect.objectContaining({ kind: "agent", name: "python", reason: "memory", limitBytes: 12 * GB })]);
    expect(reaped()[0]!.message).toMatch(/your processes and containers used 13\.\d GB together, over the 12\.0 GB limit per agent/);
    expect(notes[0]).toMatchObject({ agentId: "t1-a1", subject: "Octoswarm stopped python" });
  });

  it("with a tool in uninterruptible sleep and no CPU lose it under pressure; idle tools stay", async () => {
    const stuck = rows.map((row) => (row.pid === 301 ? { ...row, state: "D" } : row));
    const { machine, watch, reaped, processes } = setup(stuck, { reaper: { maxAgentGB: 0 }, view: { pressure: true } });
    processes.track("t1-a1", 200);
    for (let minute = 0; minute <= 11; minute++) {
      await watch.tick();
      machine.clock += MIN;
    }
    expect(machine.killed()).toEqual([300, 301]);
    expect(reaped()).toEqual([expect.objectContaining({ kind: "agent", name: "python", reason: "hung" })]);
    expect(machine.table.has(311)).toBe(true);
  });
});

describe("reaps in the run's record", () => {
  const event: ProcessReapedEvent = {
    seq: 5, ts: "2026-10-19T14:02:11.000Z", type: "process_reaped", owner: "t3-a1", agentId: "t3-a1", taskId: "t3", kind: "heavy", name: "godot", reason: "memory",
    bytes: 16 * GB, limitBytes: 10 * GB, durationMs: 9 * MIN, pressure: "severe", message: "killed by Octoswarm: godot used 16.0 GB", processes: 3, forced: 1, survivors: 0, containers: ["c1"],
  };

  it("fold into the run state and show in the log and in status", () => {
    const state = foldEvents([{ seq: 1, ts: "2026-10-19T14:00:00.000Z", type: "run_started", runId: RUN, goal: "g", config: DEFAULT_CONFIG } as unknown as RunEvent, event]);
    expect(state.resources?.reaps).toEqual([expect.objectContaining({ agentId: "t3-a1", name: "godot", reason: "memory", bytes: 16 * GB })]);
    expect(runEventLines(event)[0]?.text).toMatch(/stopped a runaway heavy command, godot: 16\.0 GB, over the 10\.0 GB per-command limit, 1 container\(s\) stopped/);
    expect(runawayLines(state)).toEqual(["  runaways: 1 stopped", "    14:02:11Z t3-a1 godot: 16.0 GB, over the 10.0 GB per-command limit"]);
  });
});

const run = promisify(execFile);

describe.runIf(process.platform === "linux" || process.platform === "darwin")("a real runaway heavy command", () => {
  const children: number[] = [];
  afterEach(() => {
    for (const pid of children.splice(0)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone.
      }
    }
  });

  async function harness(script: string, heavy: Partial<HeavyConfig>) {
    try {
      await run("curl", ["--version"]);
    } catch {
      return undefined;
    }
    const dir = tempDir("octo-runaway-");
    const realDir = join(dir, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "fakeheavy"), script);
    chmodSync(join(realDir, "fakeheavy"), 0o755);
    const slots = new HeavySlots(GB, () => ({ level: "ok", usedBytes: 0, softBytes: 1000 * GB }));
    const token = newToken();
    const endpoint = await startHeavyEndpoint(slots, token, { waiting: () => "waiting", queued: () => "queued", released: (holder) => holder.reaped, changed: () => undefined });
    const shims = installShims(join(dir, "heavy"), ["fakeheavy"], `${realDir}:/usr/bin:/bin`, endpoint.url, token);
    const processes = new ProcessReaper(RUN, { reapOnExit: true, graceSeconds: 1, docker: false, guardKills: false });
    const events: RunEvent[] = [];
    const watch = new RunawayWatch({
      reaper: DEFAULT_CONFIG.resources.reaper,
      heavy: { ...DEFAULT_CONFIG.resources.heavy, ...heavy },
      slots,
      processes,
      log: { append: (event: RunEvent) => (events.push(event), event) } as unknown as EventLog,
      view: () => ({ pressure: false, severe: false, limitBytes: 64 * GB }),
      docker: false,
      deps: nodeRunawayDeps,
    });
    const env = { ...process.env, PATH: `${shims.binDir}:${realDir}:/usr/bin:/bin`, OCTOSWARM_AGENT_ID: "t1-a1", ...processes.stamp("t1-a1") };
    return { slots, endpoint, watch, events, env, dir };
  }

  it("over its memory limit is stopped, and the agent's tool call ends with the reason", async () => {
    const node = process.execPath;
    const h = await harness(`#!/bin/sh\nexec ${JSON.stringify(node)} -e "const b = Buffer.alloc(400 * 1024 * 1024, 1); setInterval(() => b[0]++, 1000)"\n`, { maxCommandGB: 0.2 });
    if (!h) return;
    try {
      const call = run("sh", ["-c", "fakeheavy scene.tscn 2>&1; echo rc=$?"], { env: h.env, cwd: h.dir });
      await expect.poll(() => h.slots.running()[0]?.pid, { timeout: 10_000 }).toBeDefined();
      await expect
        .poll(async () => {
          await h.watch.tick();
          return h.events.length;
        }, { timeout: 20_000, interval: 300 })
        .toBe(1);
      const { stdout } = await call;
      expect(stdout).toMatch(/octoswarm: killed by Octoswarm: fakeheavy used \d+ MB, over the 205 MB limit for one heavy command/);
      expect(stdout).toMatch(/rc=(137|143)\n$/);
      expect(h.events[0]).toMatchObject({ type: "process_reaped", reason: "memory", kind: "heavy", owner: "t1-a1" });
      expect(h.slots.running()).toEqual([]);
      expect(h.slots.learnedEstimate("fakeheavy")).toBeGreaterThan(0.2 * 1024 ** 3);
    } finally {
      await h.endpoint.close();
    }
  }, 40_000);

  it("that cannot be killed: SIGUSR1 makes its shim return with the reason while the command lingers", async () => {
    const h = await harness(`#!/bin/sh\necho $$ > "$PWD/real.pid"\nexec >/dev/null 2>&1\ntrap '' TERM\nwhile :; do sleep 1; done\n`, {});
    if (!h) return;
    try {
      const call = run("sh", ["-c", "fakeheavy 2>&1; echo rc=$?"], { env: h.env, cwd: h.dir });
      await expect.poll(() => h.slots.running()[0]?.pid, { timeout: 10_000 }).toBeDefined();
      const holder = h.slots.running()[0]!;
      await expect.poll(() => existsSync(join(h.dir, "real.pid")), { timeout: 10_000 }).toBe(true);
      children.push(Number(readFileSync(join(h.dir, "real.pid"), "utf8")));
      h.slots.markReaped(holder.id, "killed by Octoswarm: fakeheavy hung 12 min (no CPU progress, stuck in uninterruptible I/O)");
      process.kill(holder.pid!, "SIGUSR1");
      const { stdout } = await call;
      expect(stdout).toBe("octoswarm: killed by Octoswarm: fakeheavy hung 12 min (no CPU progress, stuck in uninterruptible I/O)\nrc=137\n");
    } finally {
      await h.endpoint.close();
    }
  }, 40_000);

  it("past its time limit is stopped even when it ignores SIGTERM", async () => {
    const h = await harness(`#!/bin/sh\ntrap '' TERM\nsleep 600 &\nwait $!\nwait $!\n`, { maxCommandMinutes: 0.01 });
    if (!h) return;
    try {
      const call = run("sh", ["-c", "fakeheavy 2>&1; echo rc=$?"], { env: h.env, cwd: h.dir });
      await expect.poll(() => h.slots.running()[0]?.pid, { timeout: 10_000 }).toBeDefined();
      await new Promise((resolve) => setTimeout(resolve, 1_000));
      await h.watch.tick();
      const { stdout } = await call;
      expect(stdout).toMatch(/octoswarm: killed by Octoswarm: fakeheavy ran 1 min, past its 1 min limit/);
      expect(h.events[0]).toMatchObject({ reason: "timeout" });
      expect((h.events[0] as ProcessReapedEvent).forced).toBeGreaterThanOrEqual(1);
    } finally {
      await h.endpoint.close();
    }
  }, 40_000);
});
