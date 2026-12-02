import { unwatchFile, watchFile, type Stats } from "node:fs";
import { ConfigError, loadConfig } from "../config/config.js";
import { logger } from "../log.js";
import type { GateLimitSettings } from "./gate-limit.js";

const KEYS = ["maxGates", "minGates", "gateCpuPercent", "gateStepSeconds"] as const;

/** The gate-slot settings of the config file at `path`; undefined when it is unreadable or invalid. */
export function readGateSettings(path: string): GateLimitSettings | undefined {
  try {
    const { heavy } = loadConfig("", path).config.resources;
    return { maxGates: heavy.maxGates, minGates: heavy.minGates, gateCpuPercent: heavy.gateCpuPercent, gateStepSeconds: heavy.gateStepSeconds };
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    logger.warn("The config file changed but does not load; gate slot settings stay as they are", { path, error: error.message });
    return undefined;
  }
}

export function sameGateSettings(a: GateLimitSettings, b: GateLimitSettings): boolean {
  return KEYS.every((key) => a[key] === b[key]);
}

/**
 * Applies the gate-slot settings of the config file at `path` each time it changes (polled, so an
 * editor's rename-on-save is seen too). The rest of the config is read at start only. Returns the
 * function that stops watching.
 */
export function watchGateSettings(path: string, current: () => GateLimitSettings, apply: (settings: GateLimitSettings) => void, intervalMs = 5_000): () => void {
  const listener = (now: Stats, before: Stats): void => {
    if (now.mtimeMs === before.mtimeMs && now.size === before.size) return;
    const settings = readGateSettings(path);
    if (settings && !sameGateSettings(settings, current())) apply(settings);
  };
  watchFile(path, { interval: intervalMs, persistent: false }, listener);
  return () => unwatchFile(path, listener);
}
