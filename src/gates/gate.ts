/**
 * Gates decide whether a finished task may be merged. Only trivial gates ship by default;
 * verifiers (test suites, reviewers, evaluators) plug in through the same interface.
 */
import { spawn } from "node:child_process";
import { SHARD_PLACEHOLDER, TOTAL_PLACEHOLDER, type GateConfig } from "../config/config.js";
import { commitCount, git, GitError } from "../git/git.js";
import type { EnvMap } from "../config/env.js";

const OUTPUT_TAIL = 64 * 1024;
/** Without a reaper (`processes.reapOnExit` off): SIGTERM to the command's group, then SIGKILL after this. */
const KILL_GRACE_MS = 10_000;

/** Marks what a gate command starts and stops what it leaves behind; see processes/reaper.ts. */
export interface GateProcesses {
  /** A fresh owner id for one command run. */
  owner(): string;
  /** Environment that marks the command, and everything it starts, as `owner`'s. */
  stamp(owner: string): EnvMap;
  /** The command's shell started; its process group is `owner`'s too. */
  track(owner: string, pid: number): void;
  /** Stops whatever of `owner` still runs (SIGTERM, grace, SIGKILL) and records it. */
  reap(owner: string, gate: string): Promise<void>;
}

export interface GateContext {
  taskId: string;
  worktree: string;
  baseRef: string;
  env: EnvMap;
  processes?: GateProcesses;
  /** Called with the pid of each command the gate starts (its heavy slot measures the process tree). */
  onSpawn?: (pid: number) => void;
}

export interface GateResult {
  passed: boolean;
  detail: string;
  /**
   * The command died from SIGTERM or SIGKILL (or exited 143 / 137, a shell reporting one) that
   * Octoswarm did not send (not its timeout): something else on the machine killed it.
   */
  killed?: GateKill;
}

export interface GateKill {
  signal: "SIGTERM" | "SIGKILL";
  /** Set when the shell exited with 128 + the signal instead of dying from it. */
  exitCode?: number;
}

const KILL_EXITS: Record<number, GateKill["signal"]> = { 143: "SIGTERM", 137: "SIGKILL" };

/** How a command that did not time out ended, when it was killed by SIGTERM or SIGKILL. */
export function killOf(code: number | null, signal: NodeJS.Signals | null): GateKill | undefined {
  if (signal === "SIGTERM" || signal === "SIGKILL") return { signal };
  const exit = code !== null ? KILL_EXITS[code] : undefined;
  return exit ? { signal: exit, exitCode: code! } : undefined;
}

export interface Gate {
  readonly name: string;
  /** The result depends only on the files checked out, so a pass on the same tree can be reused. */
  readonly reusable: boolean;
  check(context: GateContext): Promise<GateResult>;
}

export class HasCommitsGate implements Gate {
  readonly name = "has-commits";
  readonly reusable = false;

  async check(context: GateContext): Promise<GateResult> {
    const count = await commitCount(context.worktree, context.baseRef);
    return { passed: count > 0, detail: count > 0 ? `${count} commit(s) ahead of integration` : "No commits on task branch" };
  }
}

/** `{shard}` and `{total}` filled in for one shard of a sharded command. */
export function shardCommand(command: string, shard: number, total: number): string {
  return command.replaceAll(SHARD_PLACEHOLDER, String(shard)).replaceAll(TOTAL_PLACEHOLDER, String(total));
}

/**
 * Runs a user-supplied shell command in the task worktree; exit code 0 passes. With shards, runs
 * one process per shard at once (`{shard}`/`{total}` filled in, and OCTOSWARM_SHARD /
 * OCTOSWARM_SHARD_TOTAL set); it passes when every shard passes.
 */
export class CommandGate implements Gate {
  readonly name: string;
  readonly reusable = true;

  constructor(
    private readonly command: string,
    private readonly timeoutMs: number,
    private readonly shards = 1,
  ) {
    this.name = `command: ${command}`;
  }

  async check(context: GateContext): Promise<GateResult> {
    if (this.shards <= 1) return this.runOne(this.command, context.worktree, context.env, context.processes, context.onSpawn);
    const runs = Array.from({ length: this.shards }, (_, index) => {
      const shard = index + 1;
      const env = { ...context.env, OCTOSWARM_SHARD: String(shard), OCTOSWARM_SHARD_TOTAL: String(this.shards) };
      return this.runOne(shardCommand(this.command, shard, this.shards), context.worktree, env, context.processes, context.onSpawn).then((result) => ({ shard, ...result }));
    });
    const results = await Promise.all(runs);
    const failed = results.filter((result) => !result.passed);
    if (failed.length === 0) return { passed: true, detail: `exit 0 on all ${this.shards} shards` };
    const detail = failed.map((result) => `shard ${result.shard}/${this.shards}: ${result.detail}`).join("\n");
    // Killed only when no shard failed on its own.
    const killed = failed.every((result) => result.killed) ? failed[0]!.killed : undefined;
    return { passed: false, detail, ...(killed ? { killed } : {}) };
  }

  /**
   * Runs one shell command in a process group of its own. A timeout stops its whole tree (and,
   * with a reaper, what it detached), as does its end: nothing a check started outlives it.
   */
  private async runOne(command: string, cwd: string, env: EnvMap, processes?: GateProcesses, onSpawn?: (pid: number) => void): Promise<GateResult> {
    const owner = processes?.owner();
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let stopping: Promise<void> | undefined;
    const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null } | { error: Error }>((resolve) => {
      const child = spawn(command, { cwd, env: owner && processes ? { ...env, ...processes.stamp(owner) } : env, shell: true, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      if (owner && processes && child.pid !== undefined) processes.track(owner, child.pid);
      if (child.pid !== undefined) onSpawn?.(child.pid);
      child.stdout.on("data", (chunk: Buffer) => (stdout = (stdout + chunk.toString("utf8")).slice(-OUTPUT_TAIL)));
      child.stderr.on("data", (chunk: Buffer) => (stderr = (stderr + chunk.toString("utf8")).slice(-OUTPUT_TAIL)));
      const killGroup = (signal: NodeJS.Signals): void => {
        try {
          if (child.pid) process.kill(-child.pid, signal);
        } catch {
          // Already gone.
        }
      };
      const timer = setTimeout(() => {
        timedOut = true;
        if (owner && processes) stopping = processes.reap(owner, this.name);
        else {
          killGroup("SIGTERM");
          setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS).unref();
        }
      }, this.timeoutMs);
      child.once("error", (error) => {
        clearTimeout(timer);
        resolve({ error });
      });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
    if (owner && processes) await (stopping ?? processes.reap(owner, this.name));
    if ("error" in outcome) throw outcome.error;
    if (outcome.code === 0 && !timedOut) return { passed: true, detail: "exit 0" };
    const output = `${stdout}\n${stderr}`.trim().split("\n").slice(-15).join("\n");
    const how = timedOut ? "timed out" : outcome.code === null ? `killed by ${outcome.signal}` : `exit ${outcome.code}`;
    const killed = timedOut ? undefined : killOf(outcome.code, outcome.signal);
    return { passed: false, detail: `${how}${output ? `\n${output}` : ""}`, ...(killed ? { killed } : {}) };
  }
}

export function createGates(configs: readonly GateConfig[]): Gate[] {
  return configs.map((config) =>
    config.type === "has-commits" ? new HasCommitsGate() : new CommandGate(config.run, (config.timeoutMinutes ?? 15) * 60_000, config.shards),
  );
}

/**
 * The tree a gate would check: HEAD's tree when no tracked file differs from it. Unset when the
 * checkout has uncommitted tracked changes, so its result could not be tied to a tree.
 */
export async function checkedTree(worktree: string): Promise<string | undefined> {
  try {
    if ((await git(worktree, ["status", "--porcelain", "--untracked-files=no"])) !== "") return undefined;
    return await git(worktree, ["rev-parse", "HEAD^{tree}"]);
  } catch (error) {
    if (error instanceof GitError) return undefined;
    throw error;
  }
}
