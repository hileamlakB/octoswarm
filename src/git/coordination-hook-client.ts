/** Runtime for the isolated git hook. The credential is read only from its private manifest. */
import { execFile } from "node:child_process";
import { readFileSync, realpathSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface HookManifest {
  version: 1;
  cwd: string;
  configFile: string;
  hooksDir: string;
  originalHooksPaths: string[];
  endpoint: string;
  token: string;
  recoveryCommand: string;
}

/** --name-status -z uses one path for ordinary changes and two for renames/copies. */
export function stagedPathsFromNameStatus(output: string): string[] {
  const fields = output.split("\0");
  if (fields.pop() !== "") throw new Error("Malformed NUL-delimited staged diff");
  const paths: string[] = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++]!;
    if (!/^[ACDMRTUXB][0-9]*$/.test(status)) throw new Error("Malformed staged status");
    const count = /^[RC]/.test(status) ? 2 : 1;
    for (let n = 0; n < count; n++) {
      const path = fields[i++];
      if (!path) throw new Error("Missing staged path");
      paths.push(path);
    }
  }
  return [...new Set(paths)];
}

export async function readHooksPaths(configFile: string): Promise<string[]> {
  try {
    const { stdout } = await exec("git", ["config", "--file", configFile, "--null", "--get-all", "core.hooksPath"]);
    return stdout.split("\0").slice(0, -1);
  } catch (error) {
    if ((error as { code?: number }).code === 1) return [];
    throw error;
  }
}

/** Restores only the setting we own, preserving unrelated changes made during the run. */
export async function restoreHook(manifest: HookManifest): Promise<void> {
  const current = await readHooksPaths(manifest.configFile);
  if (current.length === 1 && current[0] === manifest.hooksDir) {
    await exec("git", ["config", "--file", manifest.configFile, "--unset-all", "core.hooksPath"]);
    for (const value of manifest.originalHooksPaths) {
      await exec("git", ["config", "--file", manifest.configFile, "--add", "core.hooksPath", value]);
    }
  }
  rmSync(manifest.hooksDir, { recursive: true, force: true });
}

export async function hookIsLive(manifest: HookManifest): Promise<boolean> {
  try {
    const response = await fetch(manifest.endpoint, {
      method: "GET", headers: { authorization: `Bearer ${manifest.token}` }, signal: AbortSignal.timeout(1500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

export async function runCoordinationHook(manifest: HookManifest): Promise<void> {
  try {
    const { stdout } = await exec("git", ["diff", "--cached", "--name-status", "-z", "--find-renames", "--"], {
      cwd: manifest.cwd, maxBuffer: 32 * 1024 * 1024,
    });
    const paths = stdout === "" ? [] : stagedPathsFromNameStatus(stdout);
    const response = await fetch(manifest.endpoint, {
      method: "POST", headers: { authorization: `Bearer ${manifest.token}`, "content-type": "application/json" },
      body: JSON.stringify({ paths }), signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) throw new Error("Coordinator unavailable or agent session ended");
    const result = await response.json() as { ok?: boolean; message?: string };
    if (result.ok === false && typeof result.message === "string") {
      process.stderr.write(`${result.message}\n`);
      process.exitCode = 1;
      return;
    }
    if (result.ok !== true) throw new Error("Invalid coordinator response");
  } catch {
    // Deliberately omit network/config error details: they can contain credentials.
    process.stderr.write(`Commit rejected: Octoswarm coordination is unavailable or this agent session has ended.\nResume the run to reconnect. If the run has stopped, restore the original worktree hooks with:\n  ${manifest.recoveryCommand}\n`);
    process.exitCode = 1;
  }
}

function isMain(): boolean {
  try { return !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); }
  catch { return false; }
}

if (isMain()) {
  Promise.resolve().then(async () => {
    const restoring = process.argv[2] === "--restore";
    const manifest = JSON.parse(readFileSync(process.argv[restoring ? 3 : 2]!, "utf8")) as HookManifest;
    if (restoring) {
      if (await hookIsLive(manifest)) throw new Error("The coordinator is still running. Stop the run before restoring its hooks.");
      await restoreHook(manifest);
    } else await runCoordinationHook(manifest);
  }).catch(() => {
    process.stderr.write("Octoswarm hook could not read or restore its private configuration. Resume the run to repair this worktree's hooks.\n");
    process.exitCode = 1;
  });
}
