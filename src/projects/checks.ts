/**
 * Pass/total results a project publishes, independent of what produced them.
 *
 * Convention: `<project>/.octoswarm/checks.json` holds
 *   { "updatedAt": "<iso>", "groups": { "<group>": { "<item>": { "pass": 6, "total": 6 } } } }
 * e.g. one group per test runner and one item per milestone. Loop folders publish the same shape
 * per session in `.loop/progress.jsonl` as `tests_<group>` fields.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR } from "../name.js";
import type { CheckGroup, CheckItem, Checks } from "./types.js";

export const CHECKS_FILE = `${STATE_DIR}/checks.json`;

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/** `{ m1: { pass, total }, ... }` as a group; entries without numeric pass/total are skipped. */
export function checkGroup(name: string, record: unknown): CheckGroup | undefined {
  if (!record || typeof record !== "object" || Array.isArray(record)) return undefined;
  const items: CheckItem[] = [];
  for (const [id, value] of Object.entries(record as Record<string, unknown>)) {
    const result = value as { pass?: unknown; total?: unknown } | null;
    const pass = count(result?.pass);
    const total = count(result?.total);
    if (pass !== undefined && total !== undefined) items.push({ id, pass, total });
  }
  if (items.length === 0) return undefined;
  items.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
  return { name, items, pass: items.reduce((sum, item) => sum + item.pass, 0), total: items.reduce((sum, item) => sum + item.total, 0) };
}

export function checkGroups(groups: unknown): CheckGroup[] {
  if (!groups || typeof groups !== "object") return [];
  return Object.entries(groups as Record<string, unknown>)
    .map(([name, record]) => checkGroup(name, record))
    .filter((group): group is CheckGroup => group !== undefined);
}

export function readChecksFile(projectPath: string): Checks | undefined {
  const file = join(projectPath, CHECKS_FILE);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { updatedAt?: unknown; groups?: unknown };
    const groups = checkGroups(parsed.groups);
    if (groups.length === 0) return undefined;
    return { source: CHECKS_FILE, updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : undefined, groups };
  } catch {
    return undefined;
  }
}
