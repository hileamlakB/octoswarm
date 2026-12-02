/**
 * Warm base sessions: one backend session per worker setup (backend, model, effort, settings)
 * that holds the shared part of the worker brief. Fresh workers fork it, so their first request
 * reads the system prompt, tool definitions, the repository's instruction files and the shared
 * brief from the provider's prompt cache instead of writing them again. See docs/forking.md.
 */
import { execFile } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { AgentAdapter } from "../agents/adapter.js";
import type { ForkConfig, RoleProfile } from "../config/config.js";
import type { EventLog } from "../events/log.js";
import { ORCHESTRATOR_ID } from "../events/types.js";
import { git } from "../git/git.js";
import { logger } from "../log.js";
import type { RunState } from "../state/run-state.js";
import type { AgentLaunch, AgentRunner } from "./agent-runner.js";
import { hashText } from "./briefs.js";

const execFileAsync = promisify(execFile);

/** Files a worker's CLI reads from its working directory into its first request or its tool list. */
const INSTRUCTION_FILES = ["CLAUDE.md", "AGENTS.md", ".claude", ".mcp.json"];
/** A worker waits this long for a base being primed before it starts fresh. */
const PRIME_WAIT_MS = 45_000;
const BASE_PREFIX = "fork-base:";

/**
 * One no-op tool call gives the base a second request. Claude Code's first request ends with an
 * environment message whose cache entry a fork does not reuse (it re-wrote about 3,700 tokens);
 * after a second request a fork re-writes only its own messages (about 500).
 */
const PRIME_INSTRUCTION = [
  "---",
  "",
  "Octoswarm is preparing this session as shared context for the run's workers. No task is assigned yet; it follows in the next message. Run the shell command `true` once and nothing else, then reply with exactly: READY",
].join("\n");

/** The backend of a base's coordination identity, so its tool descriptions match a worker's on that backend. */
export function baseAgentBackend(agentId: string): string | undefined {
  if (!agentId.startsWith(BASE_PREFIX)) return undefined;
  return agentId.slice(BASE_PREFIX.length).split(":")[0];
}

/** Bases are shared only between workers whose CLI is started the same way (same tools, model and effort). */
export function baseKey(profile: RoleProfile, allowSubagents: boolean): string {
  return hashText(JSON.stringify([profile.backend, profile.model, profile.effort ?? "", profile.extraArgs ?? [], allowSubagents]));
}

export interface ForkBaseHost {
  root: string;
  log: EventLog;
  state: RunState;
  runner: AgentRunner;
  worktreeRoot(): string;
  integrationBranch: string;
  stop: AbortSignal;
}

/** What a worker would be launched with, minus what is specific to it. */
export type BaseLaunch = Pick<AgentLaunch, "profile" | "allowSubagents" | "writableDirs" | "cacheDirs" | "toolTimeoutMs" | "resultGraceMs">;

export class ForkBases {
  private readonly priming = new Map<string, Promise<void>>();
  private primed = 0;

  constructor(
    private readonly host: ForkBaseHost,
    private readonly config: ForkConfig,
  ) {}

  /** Whether fresh workers on this adapter get a base. */
  enabled(adapter: AgentAdapter, backend: string): boolean {
    return this.config.enabled && this.config.base[backend] === true && adapter.forksSessions === true && adapter.forkCacheHits === true;
  }

  /**
   * The session a fresh worker should fork, holding exactly `shared`. Primes one when there is
   * none (or it is stale) and waits a bounded time for it; undefined: start fresh.
   */
  async take(adapter: AgentAdapter, launch: BaseLaunch, shared: string): Promise<string | undefined> {
    if (!shared || !this.enabled(adapter, launch.profile.backend)) return undefined;
    const key = baseKey(launch.profile, launch.allowSubagents);
    const sharedHash = hashText(shared);
    const usable = (): string | undefined => {
      const base = this.host.state.forkBases[key];
      if (!base || base.sharedHash !== sharedHash) return undefined;
      const ageMinutes = (Date.now() - Date.parse(base.readyAt)) / 60_000;
      return ageMinutes < this.config.baseMaxAgeMinutes ? base.sessionId : undefined;
    };
    const ready = usable();
    if (ready) return ready;
    let pending = this.priming.get(key);
    if (!pending) {
      pending = this.prime(adapter, launch, key, shared, sharedHash).finally(() => this.priming.delete(key));
      this.priming.set(key, pending);
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([pending, new Promise<void>((resolve) => { timer = setTimeout(resolve, PRIME_WAIT_MS); })]);
    clearTimeout(timer);
    return usable();
  }

  private async prime(adapter: AgentAdapter, launch: BaseLaunch, key: string, shared: string, sharedHash: string): Promise<void> {
    const { profile } = launch;
    const started = Date.now();
    const agentId = `${BASE_PREFIX}${profile.backend}:${key.slice(0, 8)}-${++this.primed}`;
    const cwd = join(this.host.worktreeRoot(), `_fork-base-${key.slice(0, 8)}-${this.primed}`);
    try {
      await this.instructionDir(cwd);
      const result = await this.host.runner.prime(
        adapter,
        {
          agentId,
          parentId: ORCHESTRATOR_ID,
          role: "worker",
          title: "warm base session",
          prompt: `${shared}\n\n${PRIME_INSTRUCTION}`,
          cwd,
          readOnly: false,
          ...launch,
        },
        this.host.stop,
      );
      if (!result.ok || !result.sessionId) {
        this.host.log.append({ type: "fork_base_failed", key, backend: profile.backend, model: profile.model, error: (result.error ?? "no session").slice(0, 500), usage: result.usage, ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}) });
        return;
      }
      logger.info("Warm base session ready", { backend: profile.backend, model: profile.model, session: result.sessionId, costUsd: result.costUsd?.toFixed(4) });
      this.host.log.append({
        type: "fork_base_ready",
        key,
        backend: profile.backend,
        model: profile.model,
        sessionId: result.sessionId,
        sharedHash,
        usage: result.usage,
        ...(result.costUsd !== undefined ? { costUsd: result.costUsd } : {}),
        ...(result.estimated ? { estimated: true } : {}),
        durationMs: Date.now() - started,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("Could not prime a warm base session; workers start fresh", { backend: profile.backend, model: profile.model, error: message });
      this.host.log.append({ type: "fork_base_failed", key, backend: profile.backend, model: profile.model, error: message.slice(0, 500) });
    } finally {
      // Forks read the session from the CLI's own store; paths in it should not resolve to stale files.
      rmSync(cwd, { recursive: true, force: true });
    }
  }

  /** A directory with the integration branch's instruction files only, so the base loads what a worker loads. */
  private async instructionDir(cwd: string): Promise<void> {
    rmSync(cwd, { recursive: true, force: true });
    mkdirSync(cwd, { recursive: true });
    const ref = this.host.integrationBranch;
    const present = (await git(this.host.root, ["ls-tree", "--name-only", ref, "--", ...INSTRUCTION_FILES])).split("\n").filter(Boolean);
    if (present.length === 0) return;
    const archive = join(cwd, ".octoswarm-base.tar");
    await git(this.host.root, ["archive", "--format=tar", `--output=${archive}`, ref, "--", ...present]);
    await execFileAsync("tar", ["-xf", archive, "-C", cwd]);
    rmSync(archive, { force: true });
  }
}
