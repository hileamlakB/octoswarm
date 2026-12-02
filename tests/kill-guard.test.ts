import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import { readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";
import { testTiersForBrief } from "../src/orchestrator/briefs.js";
import { KillGuard } from "../src/processes/kill-guard.js";
import { tempDir } from "./helpers.js";

const run = promisify(execFile);
const started: ChildProcess[] = [];
const alive = (child: ChildProcess): boolean => {
  try {
    process.kill(child.pid!, 0);
    return child.exitCode === null && child.signalCode === null;
  } catch {
    return false;
  }
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

/** A `sleep` with a unique argument, stamped for `owner`; `group`: a process group of its own, like a gate. */
function sleeper(tag: string, owner: string | undefined, group = false, binary = "sleep"): ChildProcess {
  const env = { ...process.env, OCTOSWARM_RUN_ID: "r1", ...(owner ? { OCTOSWARM_OWNER: owner } : {}) };
  if (!owner) delete env.OCTOSWARM_OWNER;
  const child = spawn(binary, [tag], { env, detached: group, stdio: "ignore" });
  started.push(child);
  return child;
}

/**
 * An executable called `name` whose process is named `name`, for killall. Linux names a script's process
 * after the script; a renamed symlink fails there (uutils' multi-call `sleep` refuses to run under another
 * name, and Node 24 renames its main thread). macOS names a script's process after its interpreter, so
 * there it is a symlink to `sleep`.
 */
function namedSleeper(name: string): string {
  const binary = join(tempDir("octo-guard-bin-"), name);
  if (process.platform === "linux") {
    writeFileSync(binary, "#!/bin/sh\nwhile :; do sleep 1; done\n", { mode: 0o755 });
  } else {
    symlinkSync(execFileSync("sh", ["-c", "command -v sleep"], { encoding: "utf8" }).trim(), binary);
  }
  return binary;
}

async function guarded(dir: string, owner: string | undefined, command: string): Promise<{ code: number; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: `${dir}:${process.env.PATH ?? ""}` };
  if (owner) env.OCTOSWARM_OWNER = owner;
  else delete env.OCTOSWARM_OWNER;
  try {
    // exec: procps `pkill -f` would otherwise match, and kill, the shell whose command line holds the pattern.
    const { stderr } = await run("sh", ["-c", `exec ${command}`], { env });
    return { code: 0, stderr };
  } catch (error) {
    const failure = error as { code: number; stderr: string };
    return { code: failure.code, stderr: failure.stderr };
  }
}

afterEach(() => {
  for (const child of started.splice(0)) if (alive(child)) child.kill("SIGKILL");
});

/** Linux shows every same-user process's environment; elsewhere the guard may only have the protected list. */
const environments = process.platform === "linux";

describe("kill guard", () => {
  it("lists the orchestrator and live gate process groups", () => {
    const guard = new KillGuard(tempDir("octo-guard-"), 4242);
    guard.protect("gate:a:1", 100);
    guard.protect("gate:a:1", 101);
    guard.protect("gate:b:2", 200);
    expect(readFileSync(join(guard.dir, "protected"), "utf8")).toBe("p 4242\ng 100\ng 101\ng 200\n");
    guard.release("gate:a:1");
    expect(readFileSync(join(guard.dir, "protected"), "utf8")).toBe("p 4242\ng 200\n");
  });

  it("pkill -f spares a gate's process group and signals the caller's own process", async () => {
    const guard = new KillGuard(tempDir("octo-guard-"));
    const gate = sleeper("611.25", "gate:t:1", true);
    const mine = sleeper("611.25", "agent-a1");
    await settle();
    guard.protect("gate:t:1", gate.pid!);
    const result = await guarded(guard.dir, "agent-a1", "pkill -f 'sleep 611.25'");
    await settle();
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("left 1 matching process(es) alone");
    expect(alive(gate)).toBe(true);
    expect(alive(mine)).toBe(false);
  }, 30_000);

  it("killall with a signal spares the gate too, and exits 1 when nothing of the caller's matched", async () => {
    const guard = new KillGuard(tempDir("octo-guard-"));
    // A name of its own, so the test cannot match anything else on the machine.
    const name = `ogate${process.pid % 100_000}`;
    const gate = sleeper("612.25", "gate:t:1", true, namedSleeper(name));
    await settle();
    guard.protect("gate:t:1", gate.pid!);
    const result = await guarded(guard.dir, "agent-a1", `killall -9 ${name}`);
    await settle();
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("left 1 matching process(es) alone");
    expect(alive(gate)).toBe(true);
  }, 30_000);

  it.runIf(environments)("signals only the caller's processes where environments are readable", async () => {
    const guard = new KillGuard(tempDir("octo-guard-"));
    const other = sleeper("613.25", "agent-b1");
    const unstamped = sleeper("613.25", undefined);
    const mine = sleeper("613.25", "agent-a1");
    await settle();
    const result = await guarded(guard.dir, "agent-a1", "pkill -KILL -f 'sleep 613.25'");
    await settle();
    expect(result.code).toBe(0);
    expect(result.stderr).toContain("left 2 matching process(es) alone");
    expect(alive(other)).toBe(true);
    expect(alive(unstamped)).toBe(true);
    expect(alive(mine)).toBe(false);
  }, 30_000);

  it("behaves like the real pkill outside an Octoswarm agent", async () => {
    const guard = new KillGuard(tempDir("octo-guard-"));
    const gate = sleeper("614.25", "gate:t:1", true);
    await settle();
    guard.protect("gate:t:1", gate.pid!);
    const result = await guarded(guard.dir, undefined, "pkill -f 'sleep 614.25'");
    await settle();
    expect(result.code).toBe(0);
    expect(alive(gate)).toBe(false);
  }, 30_000);
});

describe("worker briefs about the merge queue and processes", () => {
  it("describes mergeInQueue accurately: an untested queue, green promotions only, failures reported", () => {
    const queue = testTiersForBrief(mergeConfig(DEFAULT_CONFIG, { tests: { merge: ["npm test"] } })).queue ?? "";
    expect(queue).toContain("untested merge queue");
    expect(queue).toContain("the base branch only ever moves to a head that passed (a green promotion)");
    expect(queue).toContain("A failed promotion is not reverted: the failure and the merges since the last green commit go to the planner");
    expect(queue).not.toMatch(/reverts merges/);
  });

  it("tells workers to stop only their own processes, never with broad pkill/killall patterns", () => {
    const template = readFileSync(join(import.meta.dirname, "..", "prompts", "worker.md"), "utf8");
    expect(template).toContain("Stop only processes you started, by the PID you noted (`kill <pid>`)");
    expect(template).toContain("Never use broad patterns such as `pkill -f <script>` or `killall <program>`");
    expect(template).not.toMatch(/pkill -f [^<]/);
  });
});
