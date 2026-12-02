import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import type { RunEvent } from "../src/events/types.js";
import { describeReap } from "../src/processes/describe.js";
import { ProcessReaper, selectMembers, treeOf, type ReaperDeps } from "../src/processes/reaper.js";
import { dockerRunName, markersFromEnviron, parsePsLine, parseStat, type ProcInfo, type ProcTable } from "../src/processes/scan.js";
import { runEventLines } from "../src/projects/log-lines.js";
import { HeavySlots } from "../src/resources/heavy.js";
import { foldEvents } from "../src/state/run-state.js";

const RUN = "20261019-run";
const SELF = 100;

function proc(pid: number, ppid: number, extra: Partial<ProcInfo> = {}): ProcInfo {
  return { pid, ppid, pgid: extra.pgid ?? pid, start: extra.start ?? `s${pid}`, name: extra.name ?? `p${pid}`, rssBytes: extra.rssBytes ?? 1024 * 1024, ...extra };
}

function table(...rows: ProcInfo[]): ProcTable {
  return new Map(rows.map((row) => [row.pid, row]));
}

/** init, the supervisor (50) and the orchestrator (SELF), which is stamped by an outer run. */
const base = [proc(1, 0, { name: "systemd" }), proc(50, 1, { name: "bash" }), proc(SELF, 50, { name: "node", run: "outer", owner: "x" })];

const pids = (rows: ProcInfo[]): number[] => rows.map((row) => row.pid).sort((a, b) => a - b);

describe("reading processes", () => {
  it("parses /proc/<pid>/stat, names with spaces and parentheses included", () => {
    const stat = "4242 (Godot (main) x) S 1 4242 4242 0 -1 4194560 0 0 0 0 10 2 0 0 20 0 8 0 987654 100000 2560 18446744073709551615";
    expect(parseStat(4242, stat)).toEqual({ pid: 4242, name: "Godot (main) x", zombie: false, state: "S", ppid: 1, pgid: 4242, start: "987654", rssBytes: 2560 * 4096, cpuTicks: 12 });
    expect(parseStat(7, "7 (z) Z 1 7 7 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 55 0 0 0")?.zombie).toBe(true);
    expect(parseStat(7, "garbage")).toBeUndefined();
  });

  it("finds the run and owner markers in an environ block", () => {
    expect(markersFromEnviron(`PATH=/bin\0OCTOSWARM_RUN_ID=${RUN}\0OCTOSWARM_OWNER=t1-a2\0OCTOSWARM_AGENT_ID=t1-a2\0`)).toEqual({ run: RUN, owner: "t1-a2" });
    expect(markersFromEnviron("PATH=/bin\0")).toEqual({});
  });

  it("parses a macOS `ps -E` line, markers from the appended environment", () => {
    const line = `  812   1   812  204800 Ss   Sun Oct 18 22:00:09 2026     /Applications/Blender.app/Contents/MacOS/blender -b x.blend HOME=/u OCTOSWARM_RUN_ID=${RUN} OCTOSWARM_OWNER=t1-a1`;
    expect(parsePsLine(line, true)).toMatchObject({ pid: 812, ppid: 1, pgid: 812, rssBytes: 204800 * 1024, name: "blender", start: "Sun Oct 18 22:00:09 2026", run: RUN, owner: "t1-a1" });
    expect(parsePsLine(line, false)?.run).toBeUndefined();
  });

  it("reads container names from docker run command lines", () => {
    expect(dockerRunName(["docker", "run", "--rm", "--name", "gate-1", "img"])).toBe("gate-1");
    expect(dockerRunName(["docker", "--context", "x", "run", "--name=gate-2", "img"])).toBe("gate-2");
    expect(dockerRunName(["docker", "container", "run", "--name", "gate-3", "img"])).toBe("gate-3");
    expect(dockerRunName(["docker", "ps", "--name", "x"])).toBeUndefined();
    expect(dockerRunName(["docker", "run", "img"])).toBeUndefined();
  });
});

describe("choosing an owner's processes", () => {
  const selection = { runId: RUN, owner: "t1-a1", roots: [] as { pid: number; start?: string }[], remembered: new Map<number, string>(), selfPid: SELF };

  it("takes a detached tool by its marker, and its unmarked children", () => {
    const rows = table(...base, proc(300, 1, { name: "blender", run: RUN, owner: "t1-a1" }), proc(301, 300, { name: "python" }), proc(400, 1, { name: "sleep" }));
    expect(pids(selectMembers(rows, selection))).toEqual([300, 301]);
  });

  it("takes the CLI's live tree and its process group, not another owner's processes of the same run", () => {
    const rows = table(
      ...base,
      proc(200, SELF, { name: "claude", run: RUN, owner: "t1-a1" }),
      proc(201, 200, { name: "bash", pgid: 201 }),
      proc(202, 201, { name: "godot", pgid: 201 }),
      proc(210, 200, { name: "bash", pgid: 200 }),
      proc(220, 200, { name: "odd", run: RUN, owner: "t2-a1" }),
      proc(221, 220, { name: "child-of-odd" }),
      proc(230, 1, { name: "orphan-in-group", pgid: 200 }),
      proc(500, SELF, { name: "claude", run: RUN, owner: "t2-a1" }),
    );
    expect(pids(selectMembers(rows, { ...selection, roots: [{ pid: 200, start: "s200" }] }))).toEqual([200, 201, 202, 210, 230]);
  });

  it("never takes the orchestrator or its ancestors, even when they carry the owner's marker", () => {
    const rows = table(proc(1, 0), proc(50, 1, { run: RUN, owner: "t1-a1" }), proc(SELF, 50, { run: RUN, owner: "t1-a1" }), proc(300, 1, { run: RUN, owner: "t1-a1" }));
    expect(pids(selectMembers(rows, selection))).toEqual([300]);
  });

  it("takes remembered processes only while they are the same process (pid reuse) and skips zombies", () => {
    const rows = table(...base, proc(600, 1, { start: "s600" }), proc(601, 1, { start: "reused" }), proc(602, 1, { start: "s602", zombie: true }));
    const remembered = new Map([[600, "s600"], [601, "s601"], [602, "s602"]]);
    expect(pids(selectMembers(rows, { ...selection, remembered }))).toEqual([600]);
  });

  it("ignores a root whose pid now belongs to another process", () => {
    const rows = table(...base, proc(200, 1, { start: "new" }), proc(201, 200));
    expect(selectMembers(rows, { ...selection, roots: [{ pid: 200, start: "old" }] })).toEqual([]);
  });

  it("leaves out an excluded tree (the live session's own processes during a sweep)", () => {
    const rows = table(...base, proc(200, SELF, { run: RUN, owner: "t1-a1" }), proc(300, 1, { run: RUN, owner: "t1-a1" }));
    expect(pids(selectMembers(rows, { ...selection, exclude: treeOf(rows, SELF) }))).toEqual([300]);
  });
});

interface FakeOptions {
  /** Pids that ignore SIGTERM. */
  stubborn?: number[];
  /** Pids owned by another user. */
  foreign?: number[];
  docker?: (args: string[]) => string | Error;
}

function fakeDeps(rows: ProcInfo[], options: FakeOptions = {}): { deps: ReaperDeps; signals: [number, string][]; dockerCalls: string[][] } {
  const live = new Map(rows.map((row) => [row.pid, row]));
  const signals: [number, string][] = [];
  const dockerCalls: string[][] = [];
  const deps: ReaperDeps = {
    scan: async () => new Map(live),
    same: (pid, start) => live.has(pid) && (start === undefined || live.get(pid)!.start === start),
    startOf: (pid) => live.get(pid)?.start,
    signal: (pid, signal) => {
      if (options.foreign?.includes(pid)) return false;
      signals.push([pid, signal]);
      if (signal === "SIGKILL" || !options.stubborn?.includes(pid)) live.delete(pid);
      return true;
    },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 5))),
    docker: async (args) => {
      dockerCalls.push(args);
      const out = options.docker?.(args) ?? "";
      if (out instanceof Error) throw out;
      return { stdout: out };
    },
    selfPid: SELF,
  };
  return { deps, signals, dockerCalls };
}

describe("reaping an owner", () => {
  const config = { reapOnExit: true, graceSeconds: 0.05, docker: true, guardKills: true };

  it("sends SIGTERM to every process, SIGKILL only to those still running after the grace period", async () => {
    const rows = [
      ...base,
      proc(300, 1, { name: "blender", run: RUN, owner: "a1", rssBytes: 3 * 1024 ** 3 }),
      proc(301, 1, { name: "godot", run: RUN, owner: "a1", rssBytes: 600 * 1024 ** 2 }),
      proc(302, 1, { name: "sh", run: RUN, owner: "a1", rssBytes: 1024 ** 2 }),
      proc(900, 1, { name: "unrelated" }),
    ];
    const { deps, signals } = fakeDeps(rows, { stubborn: [301] });
    const report = await new ProcessReaper(RUN, config, deps).reap("a1");
    expect(report).toMatchObject({ owner: "a1", processes: 3, forced: 1, survivors: 0, freedBytes: 3 * 1024 ** 3 + 600 * 1024 ** 2 + 1024 ** 2 });
    expect(report?.heaviest.map((item) => item.name)).toEqual(["blender", "godot", "sh"]);
    expect(signals.filter(([, signal]) => signal === "SIGTERM").map(([pid]) => pid).sort()).toEqual([300, 301, 302]);
    expect(signals.filter(([, signal]) => signal === "SIGKILL")).toEqual([[301, "SIGKILL"]]);
    expect(signals.some(([pid]) => pid === 900 || pid === SELF)).toBe(false);
  });

  it("does not count processes it may not signal (a root docker client under sudo)", async () => {
    const { deps } = fakeDeps([...base, proc(300, 1, { run: RUN, owner: "a1" }), proc(301, 300, { name: "docker" })], { foreign: [301] });
    expect(await new ProcessReaper(RUN, config, deps).reap("a1")).toMatchObject({ processes: 1, forced: 0 });
  });

  it("removes containers its processes named and containers labelled for the owner", async () => {
    const rows = [...base, proc(300, 1, { run: RUN, owner: "gate:t1:x", name: "docker", argv: ["docker", "run", "--rm", "--name", "gate-x", "img"] })];
    const { deps, dockerCalls } = fakeDeps(rows, {
      docker: (args) => (args.includes("--filter") ? "labelled-1\n" : args[0] === "ps" ? "gate-x\nlabelled-1\nother\n" : "gate-x\nlabelled-1\n"),
    });
    const report = await new ProcessReaper(RUN, config, deps).reap("gate:t1:x");
    expect(report?.containers.sort()).toEqual(["gate-x", "labelled-1"]);
    expect(dockerCalls[0]).toEqual(["ps", "-a", "--filter", `label=octoswarm.run=${RUN}`, "--filter", "label=octoswarm.owner=gate:t1:x", "--format", "{{.Names}}"]);
    expect(dockerCalls.at(-1)?.slice(0, 2)).toEqual(["rm", "-f"]);
  });

  it.each([
    ["denied", Object.assign(new Error("permission denied while trying to connect to the Docker daemon socket"), { stderr: "" })],
    ["hung and killed at the timeout", Object.assign(new Error("Command failed: docker ps -a"), { stderr: "", killed: true, signal: "SIGKILL" })],
  ])("stops asking docker once it is not usable (%s)", async (_, failure) => {
    const { deps, dockerCalls } = fakeDeps([...base], { docker: () => failure });
    const reaper = new ProcessReaper(RUN, config, deps);
    await reaper.reap("a1");
    await reaper.reap("a2");
    expect(dockerCalls).toHaveLength(1);
  });

  it("does nothing with reapOnExit off", async () => {
    const { deps, signals } = fakeDeps([...base, proc(300, 1, { run: RUN, owner: "a1" })]);
    expect(await new ProcessReaper(RUN, { ...config, reapOnExit: false }, deps).reap("a1")).toBeUndefined();
    expect(signals).toEqual([]);
  });

  it("follows remembered processes that lost their parent and marker (a host without readable environments)", async () => {
    const rows = [...base, proc(200, SELF, { name: "claude" }), proc(201, 200, { name: "blender" })];
    const { deps, signals } = fakeDeps(rows);
    const reaper = new ProcessReaper(RUN, { ...config, docker: false }, deps);
    reaper.track("a1", 200);
    await reaper.snapshot();
    // The CLI exits; its tool is reparented to init.
    const scan = deps.scan;
    deps.scan = async () => {
      const current = await scan(true);
      current.delete(200);
      current.set(201, { ...current.get(201)!, ppid: 1 });
      return current;
    };
    expect(await reaper.reap("a1")).toMatchObject({ processes: 1 });
    expect(signals).toContainEqual([201, "SIGTERM"]);
  });

  it("sweeps every owner of the run left by an earlier session, never the live session's tree", async () => {
    const rows = [
      ...base,
      proc(300, 1, { name: "blender", run: RUN, owner: "t1-a1" }),
      proc(310, 1, { name: "npm", run: RUN, owner: "gate:t2:ab" }),
      proc(320, SELF, { name: "claude", run: RUN, owner: "t3-a1" }),
      proc(330, 1, { name: "other-run", run: "another", owner: "t1-a1" }),
    ];
    const { deps, signals } = fakeDeps(rows);
    const reports = await new ProcessReaper(RUN, { ...config, docker: false }, deps).sweep();
    expect(reports.map((report) => report.owner).sort()).toEqual(["gate:t2:ab", "t1-a1"]);
    expect(signals.map(([pid]) => pid).sort()).toEqual([300, 310]);
  });

  it("describes what it stopped", () => {
    expect(describeReap({ processes: 3, forced: 1, freedBytes: 3.6 * 1024 ** 3, heaviest: [{ name: "blender", rssBytes: 3 * 1024 ** 3 }, { name: "godot", rssBytes: 600 * 1024 ** 2 }], containers: ["c"] })).toBe(
      "3 processes (blender 3.0 GB, godot 600 MB), 3.6 GB freed, 1 needed SIGKILL, 1 container removed",
    );
  });
});

describe("heavy-command slots of an ended attempt", () => {
  it("are freed with its queue places, and the next waiter gets one", () => {
    const slots = new HeavySlots(1024, () => ({ level: "ok", usedBytes: 0, softBytes: 1500 }));
    expect(slots.request("shim:1", "blender", { agentId: "a1", pid: 1 }).grant).toBeDefined();
    expect(slots.request("shim:2", "blender", { agentId: "a2", pid: 2 }).waiter).toBeDefined();
    slots.request("shim:3", "godot", { agentId: "a1", pid: 3 });
    const released = slots.releaseAgent("a1");
    expect(released.map((holder) => holder.agentId)).toEqual(["a1"]);
    const snapshot = slots.snapshot();
    expect(snapshot.holders.map((holder) => holder.agentId)).toEqual(["a2"]);
    expect(snapshot.queue).toEqual([]);
  });
});

describe("the processes setting", () => {
  it("reaps by default with a 10 s grace period", () => {
    expect(DEFAULT_CONFIG.processes).toEqual({ reapOnExit: true, graceSeconds: 10, docker: true, guardKills: true });
  });

  it("accepts a boolean or an object, and rejects unknown keys and bad values", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { processes: false }).processes.reapOnExit).toBe(false);
    expect(mergeConfig(DEFAULT_CONFIG, { processes: false }).processes.guardKills).toBe(true);
    expect(mergeConfig(DEFAULT_CONFIG, { processes: { graceSeconds: 3, docker: false } }).processes).toEqual({ reapOnExit: true, graceSeconds: 3, docker: false, guardKills: true });
    expect(mergeConfig(DEFAULT_CONFIG, { processes: { guardKills: false } }).processes.guardKills).toBe(false);
    expect(() => mergeConfig(DEFAULT_CONFIG, { processes: { guardKills: "no" } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { processes: { reap: true } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { processes: { graceSeconds: -1 } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { processes: { reapOnExit: "yes" } })).toThrow(ConfigError);
  });
});

describe("processes_reaped in the run state", () => {
  it("lands in the agent's trace and totals, and in the log view", () => {
    const events = [
      { seq: 1, ts: "2026-10-19T05:00:00.000Z", type: "agent_spawned", agentId: "t1-a1", parentId: "orchestrator", role: "worker", backend: "claude-code", model: "m", title: "T1", taskId: "t1" },
      { seq: 2, ts: "2026-10-19T05:10:00.000Z", type: "processes_reaped", reason: "attempt", agentId: "t1-a1", taskId: "t1", processes: 2, forced: 0, freedBytes: 2 * 1024 ** 3, heaviest: [{ name: "blender", rssBytes: 2 * 1024 ** 3 }], heavySlots: 1, graceSeconds: 10 },
      { seq: 3, ts: "2026-10-19T05:20:00.000Z", type: "processes_reaped", reason: "gate", agentId: "t1-a1", taskId: "t1", gate: "command: npm test", processes: 1, forced: 1, freedBytes: 1024 ** 2, heaviest: [], containers: ["gate-1"], graceSeconds: 10 },
    ] as RunEvent[];
    const agent = foldEvents(events).agents["t1-a1"]!;
    expect(agent.reaped).toEqual({ processes: 3, freedBytes: 2 * 1024 ** 3 + 1024 ** 2 });
    expect(agent.transcript.filter((item) => item.kind === "reaped")).toMatchObject([
      { reason: "attempt", processes: 2 },
      { reason: "gate", gate: "command: npm test", containers: ["gate-1"] },
    ]);
    expect(events.flatMap(runEventLines).map((line) => line.text)).toContain("left 2 processes (blender 2.0 GB), 2.0 GB freed running; stopped");
  });
});
