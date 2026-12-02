import { spawn, execFile, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream } from "node:fs";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import type { AgentEventSink, AgentResult, AgentRunRequest, CommandSpec, StreamParser } from "./adapter.js";
import { SandboxWatch } from "./sandbox.js";
import type { EnvMap } from "../config/env.js";
import { logger } from "../log.js";

const execFileAsync = promisify(execFile);
const KILL_GRACE_MS = 10_000;
const STDERR_TAIL = 4000;
/**
 * A CLI normally exits within a second of its final result. Claude Code can start one more turn
 * after a background command it stopped reports in (observed ~20 s later), so wait well past that.
 */
export const DEFAULT_RESULT_GRACE_MS = 60_000;
/**
 * After the CLI exits, a descendant can keep stdout open, so output is drained until it has been
 * quiet this long (capped at DRAIN_MAX_MS), never cut off on a fixed timer while records still arrive.
 */
export const DRAIN_IDLE_MS = 2_000;
const DRAIN_MAX_MS = 60_000;

/**
 * Runs a CLI agent, streaming its JSONL stdout through `parser`. The child runs in its own
 * process group so timeouts and aborts also stop the tools it spawned.
 */
export async function runCliAgent(
  spec: CommandSpec,
  parser: StreamParser,
  request: AgentRunRequest,
  onEvent: AgentEventSink,
): Promise<AgentResult> {
  let exited = false;
  let notifiedExit = false;
  let stderrTail = "";
  let timedOut = false;
  let aborted = request.signal.aborted;
  let spawnError: string | undefined;
  let streamError: string | undefined;
  let child: ChildProcessWithoutNullStreams | undefined;
  let timer: NodeJS.Timeout | undefined;
  let killTimer: NodeJS.Timeout | undefined;
  let drainTimer: NodeJS.Timeout | undefined;
  let lingerTimer: NodeJS.Timeout | undefined;
  let lingered = false;
  let terminated = false;
  let exitSignal: NodeJS.Signals | null = null;
  const resultGraceMs = request.resultGraceMs ?? DEFAULT_RESULT_GRACE_MS;
  let lines: ReturnType<typeof createInterface> | undefined;
  const sandbox = new SandboxWatch();
  const raw = createWriteStream(request.rawLogPath, { flags: "a", mode: 0o600 });
  const hidden = [...(request.coordination?.token ? [request.coordination.token] : []), ...(request.secrets ?? [])].sort((a, b) => b.length - a.length);
  const redact = (text: string): string => hidden.reduce((out, secret) => (out.includes(secret) ? out.split(secret).join("[REDACTED]") : out), text);

  // `exit` precedes `close`: descendants may retain inherited stdout/stderr indefinitely.
  const notifyExit = (): void => {
    if (notifiedExit) return;
    notifiedExit = true;
    exited = true;
    clearTimeout(timer);
    clearTimeout(killTimer);
    clearTimeout(lingerTimer);
    request.processLifecycle?.onExit();
  };
  const killGroup = (signal: NodeJS.Signals): void => {
    if (!child?.pid || exited) return;
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  };
  const terminate = (): void => {
    if (exited) return;
    terminated = true;
    killGroup("SIGTERM");
    killTimer ??= setTimeout(() => killGroup("SIGKILL"), KILL_GRACE_MS);
    killTimer.unref();
  };
  const onAbort = (): void => {
    aborted = true;
    terminate();
  };
  const streamFailure = (error: unknown): void => {
    streamError ??= error instanceof Error ? error.message : String(error);
    terminate();
  };
  // A process that keeps running after its final result (no background work left) has finished:
  // stop it after a grace period instead of leaving it to the hung-agent watchdog.
  const watchSettled = (): void => {
    if (!parser.settled || resultGraceMs <= 0 || exited || lingered) return;
    if (!parser.settled()) {
      clearTimeout(lingerTimer);
      lingerTimer = undefined;
      return;
    }
    lingerTimer ??= setTimeout(() => {
      if (exited || !parser.settled?.()) return;
      lingered = true;
      logger.warn("Agent process stayed alive after its final result; stopping it", { agent: request.agentId, graceSeconds: resultGraceMs / 1000 });
      terminate();
    }, resultGraceMs);
    lingerTimer.unref();
  };
  raw.on("error", streamFailure);

  let exitCode: number | null = null;
  try {
    if (!aborted) {
      child = spawn(spec.command, spec.args, {
        cwd: request.cwd,
        env: { ...request.env, ...spec.env },
        stdio: ["pipe", "pipe", "pipe"],
        detached: true,
      });
      const running = child;
      if (running.pid !== undefined) request.onProcess?.(running.pid, spec.command);
      let bytesRead = 0;
      running.stdout.on("data", (chunk: Buffer) => {
        bytesRead += chunk.length;
      });
      const completion = new Promise<number | null>((resolve) => {
        running.once("spawn", () => {
          try {
            if (running.pid !== undefined) request.processLifecycle?.onSpawn(running.pid);
          } catch (error) {
            streamFailure(error);
          }
        });
        running.once("error", (error: NodeJS.ErrnoException) => {
          spawnError = `Could not start ${spec.command}: ${error.code === "ENOENT" ? "ENOENT (not installed or not on PATH)" : error.message}`;
          notifyExit();
          resolve(null);
        });
        running.once("exit", (code, signal) => {
          exitSignal = signal;
          // A tool can ignore SIGTERM after its parent exits. It must not outlive the
          // parent's lease (or prevent timeout escalation by keeping pipes open).
          killGroup("SIGKILL");
          notifyExit();
          // Drain buffered output, but do not let an inherited pipe keep the run alive.
          const exitedAt = Date.now();
          let seen = bytesRead;
          const drain = (): void => {
            // After an event-loop stall timers run before pending pipe reads; let those reads land first.
            setImmediate(() => {
              if (bytesRead !== seen && Date.now() - exitedAt < DRAIN_MAX_MS) {
                seen = bytesRead;
                drainTimer = setTimeout(drain, DRAIN_IDLE_MS);
                drainTimer.unref();
                return;
              }
              running.stdout.destroy();
              running.stderr.destroy();
              resolve(code);
            });
          };
          drainTimer = setTimeout(drain, DRAIN_IDLE_MS);
          drainTimer.unref();
        });
        running.once("close", (code) => {
          notifyExit();
          resolve(code);
        });
      });
      if (request.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          timedOut = true;
          logger.warn("Agent timed out", { agent: request.agentId, timeoutMs: request.timeoutMs });
          terminate();
        }, request.timeoutMs);
      }
      request.signal.addEventListener("abort", onAbort, { once: true });
      if (request.signal.aborted) onAbort();

      running.stdin.on("error", () => logger.debug("Agent stdin closed", { agent: request.agentId }));
      running.stdin.end(spec.stdin ?? "");
      running.stderr.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-STDERR_TAIL);
      });
      lines = createInterface({ input: running.stdout });
      lines.on("line", (line) => {
        line = redact(line);
        if (!line.trim()) {
          raw.write(`${line}\n`);
          return;
        }
        let record: unknown;
        try {
          record = JSON.parse(line);
        } catch {
          // CLI output can contain credentials; do not duplicate unparsed output into logs.
          raw.write(`${line}\n`);
          return;
        }
        if (!parser.transient?.(record)) raw.write(`${line}\n`);
        try {
          for (const event of parser.feed(record)) {
            onEvent(event);
            const sandboxFailure = sandbox.inspect(event);
            if (!sandboxFailure) continue;
            logger.error("Agent sandbox cannot run commands; stopping the agent", { agent: request.agentId, error: sandboxFailure });
            streamFailure(sandboxFailure);
          }
        } catch (error) {
          streamFailure(error);
        }
        watchSettled();
      });
      exitCode = await completion;
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(killTimer);
    clearTimeout(drainTimer);
    clearTimeout(lingerTimer);
    request.signal.removeEventListener("abort", onAbort);
    lines?.close();
    notifyExit();
    await new Promise<void>((resolveFlush) => raw.end(() => resolveFlush()));
  }

  const parsed = parser.finish();
  // A clean exit whose result record got lost still answered: its last assistant message stands.
  const salvaged = parsed.resultMissing === true && exitCode === 0 && !exitSignal && parsed.finalText.trim() !== "";
  if (salvaged) logger.warn("Agent exited cleanly without a result record; using its last message", { agent: request.agentId });
  // Stopping a lingering process makes its exit code meaningless; its final result decides.
  const failed = (exitCode !== 0 && !lingered) || timedOut || aborted || (!parsed.ok && !salvaged) || spawnError !== undefined || streamError !== undefined;
  const stderrLines = redact(stderrTail).trim().split("\n").slice(-3).join(" ");
  let error = parsed.error;
  if (spawnError) error = spawnError;
  else if (streamError) error = streamError;
  else if (timedOut) error = `Timed out after ${Math.round((request.timeoutMs ?? 0) / 60000)} min`;
  else if (aborted) error = "Stopped by orchestrator";
  else if (exitCode !== 0 && !error) error = `Exited with code ${exitCode}: ${stderrLines}`;
  else if (failed && stderrLines) error = `${error ?? "failed"} (stderr: ${stderrLines.slice(-500)})`;
  return {
    ok: !failed,
    finalText: parsed.finalText,
    error: failed ? error : undefined,
    sessionId: parsed.sessionId,
    exitCode,
    timedOut,
    aborted,
    ...(lingered ? { lingered: true } : {}),
    ...(exitSignal && !terminated ? { signal: exitSignal } : {}),
    ...(parsed.resultMissing ? { resultMissing: true } : {}),
  };
}

export async function commandVersion(command: string, env: EnvMap): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(command, ["--version"], { env, timeout: 15_000 });    return stdout.trim().split("\n")[0];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
