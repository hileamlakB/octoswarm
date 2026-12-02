/**
 * Real processes: a fake Claude Code CLI detaches tools into new sessions (as Claude Code's Bash
 * tool does with process groups of its own), the attempt ends, and only its processes are gone.
 * Linux reads markers from /proc; macOS from `ps -E`.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCodeAdapter } from "../src/agents/claude-code.js";
import { EventLog, readEvents } from "../src/events/log.js";
import type { RunEvent } from "../src/events/types.js";
import { CommandGate, type GateProcesses } from "../src/gates/gate.js";
import { AgentRunner, type AgentLaunch, type AttemptProcesses } from "../src/orchestrator/agent-runner.js";
import { ProcessReaper, type ReapReport } from "../src/processes/reaper.js";
import { tempDir } from "./helpers.js";

const RUN = "20261019-reap-it";
const SESSION = "sess-reap";

/** Starts `sleep 300` in a new session (optionally ignoring SIGTERM), writes its pid, and returns at once. */
const DETACH = `import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [pidFile, mode] = process.argv.slice(2);
// macOS hides the environment of system binaries (/bin/sleep, /bin/sh) from ps; use node there.
const mac = process.platform === "darwin";
const command = mode === "stubborn"
  ? (mac ? [process.execPath, ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1e9)"]] : ["sh", ["-c", "trap '' TERM; while :; do sleep 1; done"]])
  : (mac ? [process.execPath, ["-e", "setInterval(() => {}, 1e9)"]] : ["sleep", ["300"]]);
const child = spawn(command[0], command[1], { detached: true, stdio: "ignore" });
child.unref();
writeFileSync(pidFile, String(child.pid));
`;

/** Pass 0 detaches a render and a stubborn helper and says it is still waiting; pass 1 records what it still sees. */
const FAKE_CLI = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.env.FAKE_DIR;
const callsFile = join(dir, "calls");
const pass = existsSync(callsFile) ? Number(readFileSync(callsFile, "utf8")) : 0;
writeFileSync(callsFile, String(pass + 1));
const out = (record) => process.stdout.write(JSON.stringify(record) + "\\n");
out({ type: "system", subtype: "init", session_id: "${SESSION}", model: "m" });
let text;
if (pass === 0) {
  execFileSync(process.execPath, [join(dir, "detach.mjs"), join(dir, "render.pid")]);
  execFileSync(process.execPath, [join(dir, "detach.mjs"), join(dir, "stubborn.pid"), "stubborn"]);
  text = "I'm still waiting on the render before I can finish.";
} else {
  const alive = ["render.pid", "stubborn.pid"].filter((name) => { try { process.kill(Number(readFileSync(join(dir, name), "utf8")), 0); return true; } catch { return false; } });
  writeFileSync(join(dir, "seen-by-pass-1.json"), JSON.stringify(alive));
  text = "The render finished and is committed. All done.";
}
out({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text }] } });
out({ type: "result", subtype: "success", session_id: "${SESSION}", result: text, total_cost_usd: 0.01 });
`;

function gone(pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return /^[ZX]$/.test(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0] ?? "");
    } catch {
      return true;
    }
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

async function eventually(check: () => boolean, ms = 3000): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

const bystanders: ChildProcess[] = [];

function bystander(env: Record<string, string> = {}): number {
  const child = spawn("sleep", ["300"], { detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  child.unref();
  bystanders.push(child);
  return child.pid!;
}

function readPid(dir: string, name: string): number {
  return Number(readFileSync(join(dir, name), "utf8"));
}

afterEach(() => {
  for (const child of bystanders.splice(0)) {
    try {
      process.kill(child.pid!, "SIGKILL");
    } catch {
      // Gone already.
    }
  }
});

describe.runIf(process.platform === "linux" || process.platform === "darwin")("leftover processes of a real attempt", () => {
  it("survive the attempt's own resume, are reaped when it ends, and nothing else is touched", async () => {
    const dir = tempDir("octo-reap-");
    writeFileSync(join(dir, "detach.mjs"), DETACH);
    const cli = join(dir, "claude");
    writeFileSync(cli, FAKE_CLI.replace("#!/usr/bin/env node\n", `#!${process.execPath}\n`));
    chmodSync(cli, 0o755);
    const unrelated = bystander();
    const reaper = new ProcessReaper(RUN, { reapOnExit: true, graceSeconds: 1, docker: false, guardKills: false });
    const otherAgent = bystander(reaper.stamp("t2-a1"));
    const reports: ReapReport[] = [];
    const tracked: number[] = [];
    const processes: AttemptProcesses = {
      track: (agentId, pid) => {
        tracked.push(pid);
        reaper.track(agentId, pid);
      },
      end: async (agentId) => {
        const report = await reaper.reap(agentId);
        if (report) reports.push(report);
      },
    };
    const log = new EventLog(join(dir, "events.jsonl"));
    const runner = new AgentRunner(log, dir, { PATH: process.env.PATH ?? "", FAKE_DIR: dir }, {}, undefined, undefined, undefined, (agentId) => reaper.stamp(agentId), processes);
    const launch: AgentLaunch = {
      agentId: "t1-a1", parentId: "orchestrator", role: "worker", title: "Render", profile: { backend: "claude-code", model: "m" }, prompt: "# Task t1",
      cwd: dir, readOnly: false, allowSubagents: true, writableDirs: [], taskId: "t1", continuation: { max: 2 }, resultGraceMs: 0,
    };

    const outcome = await runner.run(new ClaudeCodeAdapter({ command: cli }), launch, new AbortController().signal);

    expect(outcome).toMatchObject({ continuations: 1, result: { ok: true } });
    expect(tracked).toHaveLength(2);
    // The resumed pass still saw both tools: nothing is reaped between passes of one attempt.
    expect(JSON.parse(readFileSync(join(dir, "seen-by-pass-1.json"), "utf8"))).toEqual(["render.pid", "stubborn.pid"]);
    const render = readPid(dir, "render.pid");
    const stubborn = readPid(dir, "stubborn.pid");
    expect(await eventually(() => gone(render) && gone(stubborn))).toBe(true);
    expect(gone(unrelated)).toBe(false);
    expect(gone(otherAgent)).toBe(false);
    expect(reports).toHaveLength(1);
    expect(reports[0]!.processes).toBeGreaterThanOrEqual(2);
    expect(reports[0]!.forced).toBeGreaterThanOrEqual(1);
    expect(reports[0]!.heaviest.map((item) => item.name).join(" ")).toMatch(/sleep|sh|node/);
    const finished = readEvents(join(dir, "events.jsonl")).filter((event): event is Extract<RunEvent, { type: "agent_finished" }> => event.type === "agent_finished");
    expect(finished.at(-1)).toMatchObject({ agentId: "t1-a1", status: "done" });
  });

  it("a gate command's detached leftovers go with it, on success and on timeout", async () => {
    const dir = tempDir("octo-reap-gate-");
    writeFileSync(join(dir, "detach.mjs"), DETACH);
    const reaper = new ProcessReaper(RUN, { reapOnExit: true, graceSeconds: 1, docker: false, guardKills: false });
    const unrelated = bystander();
    const reaped: string[] = [];
    let next = 0;
    const processes: GateProcesses = {
      owner: () => `gate:t1:${next++}`,
      stamp: (owner) => reaper.stamp(owner),
      track: (owner, pid) => reaper.track(owner, pid),
      reap: async (owner) => {
        const report = await reaper.reap(owner);
        if (report && report.processes > 0) reaped.push(owner);
      },
    };
    const node = JSON.stringify(process.execPath);
    const passing = new CommandGate(`${node} detach.mjs server.pid && echo started`, 60_000);
    expect(await passing.check({ taskId: "t1", worktree: dir, baseRef: "main", env: { PATH: process.env.PATH ?? "" }, processes })).toEqual({ passed: true, detail: "exit 0" });
    expect(await eventually(() => gone(readPid(dir, "server.pid")))).toBe(true);

    const hanging = new CommandGate(`${node} detach.mjs render.pid stubborn && sleep 300`, 500);
    const result = await hanging.check({ taskId: "t1", worktree: dir, baseRef: "main", env: { PATH: process.env.PATH ?? "" }, processes });
    expect(result.passed).toBe(false);
    expect(result.detail).toMatch(/^timed out/);
    expect(existsSync(join(dir, "render.pid")) && (await eventually(() => gone(readPid(dir, "render.pid"))))).toBe(true);
    expect(reaped).toEqual(["gate:t1:0", "gate:t1:1"]);
    expect(gone(unrelated)).toBe(false);
  });
});
