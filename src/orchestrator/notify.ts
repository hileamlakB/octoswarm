import { spawn } from "node:child_process";
import { logger } from "../log.js";

/** How long a notify command may run before it is killed. */
export const NOTIFY_COMMAND_TIMEOUT_MS = 30_000;
const NOTIFY_WEBHOOK_TIMEOUT_MS = 10_000;

/**
 * Runs an operator hook (`health.notify`, `notify.human`): `command` in `sh -c` with `body` on stdin
 * and `env` added, and/or a POST of `body` to `webhook`. Never throws and never waits. Failures are
 * logged without the command or the URL, which often carry a token.
 */
export function runNotifyHook(hook: { command?: string; webhook?: string }, body: string, env: Record<string, string>, label: string): void {
  if (hook.command) {
    try {
      const child = spawn("sh", ["-c", hook.command], { stdio: ["pipe", "ignore", "ignore"], env: { ...process.env, ...env } });
      const timer = setTimeout(() => child.kill("SIGKILL"), NOTIFY_COMMAND_TIMEOUT_MS);
      timer.unref();
      child.on("exit", () => clearTimeout(timer));
      child.on("error", (error) => logger.warn(`${label} command failed`, { error: error.message }));
      child.stdin.on("error", () => undefined);
      child.stdin.end(body);
    } catch (error) {
      logger.warn(`${label} command failed`, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (hook.webhook) {
    void fetch(hook.webhook, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(NOTIFY_WEBHOOK_TIMEOUT_MS) }).then(
      (response) => {
        if (!response.ok) logger.warn(`${label} webhook failed`, { status: String(response.status) });
      },
      (error: unknown) => logger.warn(`${label} webhook failed`, { error: error instanceof Error ? error.message : String(error) }),
    );
  }
}
