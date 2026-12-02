/**
 * The per-user package caches and Playwright browsers. Every worktree already shares them, since
 * agents keep the user's HOME; sandboxed agents (Codex workspace-write) also need to write them,
 * or each install falls back to a fresh download or fails.
 */
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { EnvMap } from "../config/env.js";

export function sharedCacheDirs(env: EnvMap, platform: NodeJS.Platform = process.platform): string[] {
  const home = env.HOME || homedir();
  const mac = platform === "darwin";
  const cache = env.XDG_CACHE_HOME || join(home, ".cache");
  const data = env.XDG_DATA_HOME || join(home, ".local", "share");
  const candidates = [
    env.npm_config_cache || join(home, ".npm"),
    env.npm_config_store_dir || (mac ? join(home, "Library", "pnpm", "store") : join(data, "pnpm", "store")),
    env.YARN_CACHE_FOLDER || (mac ? join(home, "Library", "Caches", "Yarn") : join(cache, "yarn")),
    env.PLAYWRIGHT_BROWSERS_PATH && env.PLAYWRIGHT_BROWSERS_PATH !== "0" ? env.PLAYWRIGHT_BROWSERS_PATH : mac ? join(home, "Library", "Caches", "ms-playwright") : join(cache, "ms-playwright"),
  ];
  return [...new Set(candidates)].filter((dir) => existsSync(dir));
}
