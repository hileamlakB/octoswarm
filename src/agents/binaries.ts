/** Which executable a backend runs, and whether its version can serve a model. */
import { accessSync, constants } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import type { EnvMap } from "../config/env.js";

/** Oldest CLI version known to serve a model, from the CLI's own rejection message. */
export const MODEL_MIN_VERSIONS: { backend: string; model: RegExp; min: string }[] = [
  // "Claude Code 2.1.238 does not support this model; version 2.1.280 or newer is required."
  { backend: "claude-code", model: /^claude-opus-5-5\b/, min: "2.1.280" },
];

export function parseVersion(text: string | undefined): number[] | undefined {
  const match = /(\d+(?:\.\d+)+)/.exec(text ?? "");
  return match ? match[1]!.split(".").map(Number) : undefined;
}

export function compareVersions(a: number[], b: number[]): number {
  for (let index = 0; index < Math.max(a.length, b.length); index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/** The minimum version `model` needs from `backend`, when the installed version is older. */
export function requiredVersion(backend: string, model: string, version: string | undefined): string | undefined {
  const installed = parseVersion(version);
  if (!installed) return undefined;
  const rule = MODEL_MIN_VERSIONS.find((entry) => entry.backend === backend && entry.model.test(model));
  return rule && compareVersions(installed, parseVersion(rule.min)!) < 0 ? rule.min : undefined;
}

/** Absolute path of `command` as a spawn with this env would find it. */
export function resolveCommand(command: string, env: EnvMap): string | undefined {
  const candidates = command.includes("/") ? [command] : (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((dir) => join(dir, command));
  return candidates.find((path) => {
    try { accessSync(path, constants.X_OK); return true; } catch { return false; }
  });
}
