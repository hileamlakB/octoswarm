/**
 * The Node side of resource requests: drop paths inside the secrets directory, and the
 * `satisfiedWhen` checks. Kept apart from `requests.ts`, which the dashboard bundles.
 */
import { spawn } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { RequestError, type SatisfiedCheck } from "./requests.js";

/** `path` is strictly inside `dir` (both absolute and normalized). */
export function isInside(dir: string, path: string): boolean {
  const rel = relative(dir, path);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/** `path` with symlinks in its existing part resolved (`/var/x` and `/private/var/x` compare equal). */
export function canonicalPath(path: string): string {
  const absolute = resolve(path);
  let existing = absolute;
  while (!existsSync(existing) && dirname(existing) !== existing) existing = dirname(existing);
  try {
    return join(realpathSync(existing), relative(existing, absolute));
  } catch {
    return absolute;
  }
}

/**
 * `values` without the secrets directory or paths inside it. A variable like `PROJECT_SECRETS=/srv/secrets`
 * names where secrets go, not a secret, and resource requests must show that location (drop paths,
 * checks), so it is not scrubbed from the event log.
 */
export function withoutSecretsLocation(values: readonly string[], secretsDir: string): string[] {
  const dir = resolve(secretsDir);
  const canonicalDir = canonicalPath(dir);
  return values.filter((value) => {
    if (!isAbsolute(value.trim())) return true;
    const path = resolve(value.trim());
    return !(path === dir || isInside(dir, path) || path === canonicalDir || isInside(canonicalDir, path) || canonicalPath(path) === canonicalDir || isInside(canonicalDir, canonicalPath(path)));
  });
}

/** The absolute drop path: absolute, or relative to the secrets directory; refused outside it (also through symlinks). */
export function resolveDropPath(dropPath: string, secretsDir: string): string {
  const dir = canonicalPath(secretsDir);
  const target = canonicalPath(isAbsolute(dropPath) ? dropPath : resolve(dir, dropPath));
  if (!isInside(dir, target)) throw new RequestError(`dropPath ${dropPath} is outside the secrets directory ${secretsDir} (requests.secretsDir); drop paths must be inside it`);
  return target;
}

/** A check's result: whether it passed, and what it found (a path, a variable name, a command; never a value). */
export interface CheckResult {
  passed: boolean;
  detail: string;
}

/** Files matching a path whose last part may hold `*`. */
function matchingFiles(path: string): string[] {
  const name = basename(path);
  if (!name.includes("*")) return [path];
  const dir = dirname(path);
  if (dir.includes("*")) return [];
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return [];
  }
  const pattern = new RegExp(`^${name.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")}$`);
  return entries.filter((entry) => pattern.test(entry)).map((entry) => join(dir, entry));
}

/** A non-empty file or a directory exists at the path (or one matching its `*` pattern). */
export function fileCheck(path: string): CheckResult {
  for (const candidate of matchingFiles(path)) {
    try {
      const stat = statSync(candidate);
      if (stat.isDirectory() || (stat.isFile() && stat.size > 0)) return { passed: true, detail: `${candidate} exists` };
    } catch {
      // Missing or unreadable: not there yet.
    }
  }
  return { passed: false, detail: `nothing at ${path}` };
}

/** How long a `command` check may run. */
export const CHECK_COMMAND_TIMEOUT_MS = 60_000;

/** Runs one check. `command` runs only when `commandChecks` allows it; its output is discarded. */
export function runCheck(check: SatisfiedCheck, options: { env: Readonly<Record<string, string | undefined>>; cwd: string; commandChecks: boolean; timeoutMs?: number }): Promise<CheckResult> {
  if ("fileExists" in check) return Promise.resolve(fileCheck(check.fileExists));
  if ("envVar" in check) return Promise.resolve(options.env[check.envVar] ? { passed: true, detail: `$${check.envVar} is set` } : { passed: false, detail: `$${check.envVar} is not set` });
  if (!options.commandChecks) return Promise.resolve({ passed: false, detail: "command checks are off (requests.commandChecks)" });
  const command = check.command;
  return new Promise((done) => {
    let settled = false;
    const finish = (result: CheckResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done(result);
    };
    const cwd = existsSync(options.cwd) ? options.cwd : process.cwd();
    const child = spawn("sh", ["-c", command], { cwd, env: { ...process.env, ...options.env } as NodeJS.ProcessEnv, stdio: "ignore", detached: true });
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      finish({ passed: false, detail: `command timed out: ${command.slice(0, 120)}` });
    }, options.timeoutMs ?? CHECK_COMMAND_TIMEOUT_MS);
    timer.unref();
    child.on("error", (error) => finish({ passed: false, detail: `command failed to start: ${error.message}` }));
    child.on("exit", (code) => finish(code === 0 ? { passed: true, detail: `command exited 0: ${command.slice(0, 120)}` } : { passed: false, detail: `command exited ${code ?? "on a signal"}` }));
  });
}

/** The first check that passes, if any. Checks that need no process run first. */
export async function firstPassing(checks: readonly SatisfiedCheck[], options: Parameters<typeof runCheck>[1]): Promise<CheckResult | undefined> {
  const ordered = [...checks].sort((a, b) => Number("command" in a) - Number("command" in b));
  for (const check of ordered) {
    const result = await runCheck(check, options);
    if (result.passed) return result;
  }
  return undefined;
}

