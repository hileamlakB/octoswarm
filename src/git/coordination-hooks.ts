import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { AgentMcpLaunch, CoordinationService } from "../coordination/index.js";
import { hookIsLive, readHooksPaths, restoreHook, type HookManifest } from "./coordination-hook-client.js";
import { commonDir, excludePatterns, git } from "./git.js";

const exec = promisify(execFile);
const MANIFEST = "octoswarm-hook.json";
const setupLocks = new Map<string, Promise<unknown>>();
const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export interface InstalledCoordinationHook {
  cleanup(): Promise<void>;
  /** Leave this checkout fail-closed until resume or explicit offline recovery restores it. */
  retainForRecovery(): void;
}
export interface CoordinationHooks {
  install(cwd: string, launch: AgentMcpLaunch, taskId?: string, protectedPaths?: string[]): Promise<InstalledCoordinationHook>;
  close(): Promise<void>;
}

async function configValues(file: string, key: string): Promise<string[]> {
  try {
    const { stdout } = await exec("git", ["config", "--file", file, "--null", "--get-all", key]);
    return stdout.split("\0").slice(0, -1);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return [];
    throw error;
  }
}

async function configBoolean(file: string, key: string): Promise<boolean> {
  try {
    const { stdout } = await exec("git", ["config", "--file", file, "--bool", "--get", key]);
    return stdout.trim() === "true";
  } catch (error) {
    if ((error as { code?: number }).code === 1) return false;
    throw error;
  }
}

/** Git requires this repository extension before --worktree stops writing shared config. */
async function enableWorktreeConfig(cwd: string, common: string): Promise<void> {
  const sharedConfig = join(common, "config");
  if (await configBoolean(sharedConfig, "extensions.worktreeConfig")) return;
  // These options used to apply only to the main checkout; preserve that meaning.
  // https://git-scm.com/docs/git-worktree#_configuration_file
  for (const key of ["core.worktree", "core.bare"]) {
    const values = await configValues(sharedConfig, key);
    if (values.length === 0 || (key === "core.bare" && !await configBoolean(sharedConfig, key))) continue;
    for (const value of values) await exec("git", ["config", "--file", join(common, "config.worktree"), "--add", key, value]);
    await exec("git", ["config", "--file", sharedConfig, "--unset-all", key]);
  }
  await git(cwd, ["config", "--local", "extensions.worktreeConfig", "true"]);
}

/** One authenticated HTTP endpoint per run; all decisions stay in the authoritative service. */
export async function startCoordinationHooks(service: CoordinationService, artifactDir: string): Promise<CoordinationHooks> {
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  // A killed harness cannot run finally. Restore every stale worktree before resuming,
  // including tasks that will not be launched again in this run.
  for (const entry of readdirSync(artifactDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const path = join(artifactDir, entry.name, MANIFEST);
    if (!existsSync(path)) continue;
    const stale = JSON.parse(readFileSync(path, "utf8")) as HookManifest;
    if (await hookIsLive(stale)) throw new Error("A coordination hook session is still running for this run");
    await restoreHook(stale);
  }
  const installed = new Map<string, { launch: AgentMcpLaunch; taskId?: string; protectedPaths: string[]; cleanup: () => Promise<void> }>();
  let closed = false;
  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json");
    const sessionId = request.url?.slice("/commit/".length);
    const entry = request.url?.startsWith("/commit/") && sessionId ? installed.get(sessionId) : undefined;
    const token = request.headers.authorization?.replace(/^Bearer /, "");
    const session = service.coordinator.authenticate(token);
    if (!entry || !session || session.sessionId !== entry.launch.sessionId) {
      response.writeHead(401).end('{"error":"Agent session ended"}');
      return;
    }
    if (request.method === "GET") { response.end('{"ok":true}'); return; }
    if (request.method !== "POST") { response.writeHead(405).end("{}"); return; }
    try {
      let body = "";
      for await (const chunk of request) {
        body += String(chunk);
        if (body.length > 8 * 1024 * 1024) { response.writeHead(413).end("{}"); return; }
      }
      const input: unknown = JSON.parse(body);
      const paths = (input as { paths?: unknown } | null)?.paths;
      if (!Array.isArray(paths) || !paths.every((path) => typeof path === "string")) { response.writeHead(400).end("{}"); return; }
      const generated = paths.filter((path) => entry.protectedPaths.includes(path));
      if (generated.length) {
        response.end(JSON.stringify({ ok: false, message: `Commit rejected: these paths contain temporary Octoswarm CLI configuration: ${generated.join(", ")}. Unstage them before committing. Their original contents will be restored when this agent exits.` }));
        return;
      }
      response.end(JSON.stringify(service.checkCommit(session.agentId, paths, entry.taskId)));
    } catch { response.writeHead(500).end('{"error":"Commit check failed"}'); }
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No coordination hook address");
  const url = `http://127.0.0.1:${address.port}`;
  const runtime = fileURLToPath(new URL("./coordination-hook-client.js", import.meta.url));
  const entryPath = existsSync(runtime) ? runtime : runtime.replace(/\.js$/, ".ts");
  const command = [process.execPath, ...(entryPath.endsWith(".ts") ? ["--import", createRequire(import.meta.url).resolve("tsx")] : []), entryPath];

  async function install(cwd: string, launch: AgentMcpLaunch, taskId?: string, protectedPaths: string[] = []): Promise<InstalledCoordinationHook> {
    if (closed) throw new Error("Coordination hooks have closed");
    const common = await commonDir(cwd);
    const previous = setupLocks.get(common) ?? Promise.resolve();
    const operation = previous.catch(() => {}).then(async () => {
      await enableWorktreeConfig(cwd, common);
      if (protectedPaths.length) await excludePatterns(cwd, protectedPaths.map((path) => `/${path}`));
      const configFile = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "config.worktree"]));
      const existingPath = (await readHooksPaths(configFile)).at(-1);
      if (existingPath && existsSync(join(existingPath, MANIFEST))) {
        const stale = JSON.parse(readFileSync(join(existingPath, MANIFEST), "utf8")) as HookManifest;
        if (stale.version !== 1 || stale.hooksDir !== existingPath || stale.configFile !== configFile) {
          throw new Error("Invalid coordination hook recovery metadata; original worktree configuration was preserved");
        }
        if (await hookIsLive(stale)) throw new Error("This worktree already belongs to a running coordination session");
        await restoreHook(stale);
      }
      const originalHooksPaths = await readHooksPaths(configFile);
      // rev-parse honors configured hooksPath and returns the normal shared hooks otherwise.
      const originalHooks = resolve(cwd, await git(cwd, ["rev-parse", "--git-path", "hooks"]));
      const hooksDir = join(resolve(artifactDir), randomUUID());
      mkdirSync(hooksDir, { recursive: true, mode: 0o700 });
      const manifestPath = join(hooksDir, MANIFEST);
      const manifest: HookManifest = {
        version: 1, cwd, configFile, hooksDir, originalHooksPaths, endpoint: `${url}/commit/${launch.sessionId}`, token: launch.token,
        recoveryCommand: [...command, "--restore", manifestPath].map(shellQuote).join(" "),
      };
      let cleaned = false;
      const cleanup = async (): Promise<void> => {
        if (cleaned) return;
        await restoreHook(manifest);
        cleaned = true;
        installed.delete(launch.sessionId);
      };
      try {
        writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`, { mode: 0o600 });
        if (existsSync(originalHooks)) {
          for (const name of readdirSync(originalHooks)) {
            if (name !== "pre-commit" && name !== MANIFEST) symlinkSync(join(originalHooks, name), join(hooksDir, name));
          }
        }
        const priorPreCommit = shellQuote(join(originalHooks, "pre-commit"));
        // Run the previous hook first: any additional staging it performs is checked too.
        writeFileSync(join(hooksDir, "pre-commit"), `#!/bin/sh\nif [ -x ${priorPreCommit} ]; then\n  ${priorPreCommit} "$@" || exit $?\nfi\nexec ${[...command, manifestPath].map(shellQuote).join(" ")}\n`, { mode: 0o700 });
        installed.set(launch.sessionId, { launch, taskId, protectedPaths, cleanup });
        await git(cwd, ["config", "--worktree", "--replace-all", "core.hooksPath", hooksDir]);
      } catch (error) { await cleanup(); throw error; }
      return {
        cleanup,
        retainForRecovery() {
          // Removing the endpoint entry revokes hook checks immediately. Keep the on-disk
          // hook and manifest out of close()'s normal restoration until config recovery
          // has succeeded (for example, after a Cursor project-overlay conflict).
          installed.delete(launch.sessionId);
        },
      };
    });
    setupLocks.set(common, operation);
    try { return await operation; }
    finally { if (setupLocks.get(common) === operation) setupLocks.delete(common); }
  }

  return {
    install,
    async close() {
      if (closed) return;
      closed = true;
      try {
        const results = await Promise.allSettled([...installed.values()].map((entry) => entry.cleanup()));
        const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map((result) => result.reason), "Some worktree hooks could not be restored; their recovery manifests were retained");
      }
      finally { server.closeAllConnections(); await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
    },
  };
}
