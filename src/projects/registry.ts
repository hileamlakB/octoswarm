/**
 * The machine's project registry, `~/.octoswarm/projects.json` (or `$OCTOSWARM_HOME/projects.json`).
 * `octoswarm run` adds its repository; `octoswarm projects add|remove|list` manage it by hand.
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { PRODUCT_NAME } from "../name.js";
import { writeFileAtomic } from "../state/durable.js";

export interface RegistryEntry {
  path: string;
  name?: string;
  addedAt: string;
}

interface RegistryFile {
  projects: RegistryEntry[];
}

export function stateHome(): string {
  return process.env.OCTOSWARM_HOME ? resolve(process.env.OCTOSWARM_HOME) : join(homedir(), `.${PRODUCT_NAME}`);
}

export function registryPath(): string {
  return join(stateHome(), "projects.json");
}

export function readRegistry(file = registryPath()): RegistryEntry[] {
  if (!existsSync(file)) return [];
  const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<RegistryFile>;
  return (parsed.projects ?? []).filter((entry): entry is RegistryEntry => typeof entry?.path === "string");
}

function writeRegistry(entries: RegistryEntry[], file: string): void {
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileAtomic(file, `${JSON.stringify({ projects: entries }, null, 2)}\n`);
}

/** Adds a project, or renames it when `name` is given; returns false when it was already listed. */
export function addProject(path: string, options: { name?: string; file?: string } = {}): boolean {
  const file = options.file ?? registryPath();
  const target = resolve(path);
  if (!existsSync(target) || !statSync(target).isDirectory()) throw new Error(`Not a directory: ${target}`);
  const entries = readRegistry(file);
  const existing = entries.find((entry) => entry.path === target);
  if (existing) {
    if (!options.name || existing.name === options.name) return false;
    existing.name = options.name;
    writeRegistry(entries, file);
    return true;
  }
  entries.push({ path: target, ...(options.name ? { name: options.name } : {}), addedAt: new Date().toISOString() });
  writeRegistry(entries, file);
  return true;
}

/** Removes by path, registered name or folder name; returns the removed entries. */
export function removeProject(key: string, file = registryPath()): RegistryEntry[] {
  const entries = readRegistry(file);
  const target = resolve(key);
  const removed = entries.filter((entry) => entry.path === target || entry.name === key || basename(entry.path) === key);
  if (removed.length > 0) writeRegistry(entries.filter((entry) => !removed.includes(entry)), file);
  return removed;
}

/** `octoswarm run` registers its repository; a registry it cannot write never stops a run. */
export function registerQuietly(path: string, file = registryPath()): void {
  try {
    if (!readRegistry(file).some((entry) => entry.path === resolve(path))) addProject(path, { file });
  } catch {
    // An unreadable or read-only registry only means the project is not listed.
  }
}
