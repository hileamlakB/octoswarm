/**
 * Claim targets: task ids and repository-relative path globs.
 *
 * Supported glob syntax (per `/`-separated segment):
 *   - literal characters (anything except `* ? [ ] { } ! \` and control characters)
 *   - `*`  any run of characters within one segment
 *   - `?`  exactly one character within one segment
 *   - `**` as a whole segment: zero or more segments
 * A pattern also covers everything below whatever it matches, so `src/coordination` and
 * `src/coordination/` both cover `src/coordination/**`. Overlap is decided symbolically on the
 * patterns (never by listing files), so claims cover files that do not exist yet.
 */
import type { LeaseTargetKind } from "../events/types.js";

export interface ResolvedTarget {
  kind: LeaseTargetKind;
  /** Task id, or the normalized path glob. */
  target: string;
}

export class TargetError extends Error {}

const UNSUPPORTED = /[[\]{}!\\]/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Normalizes and validates a path glob, or throws TargetError explaining why it is rejected. */
export function normalizePathGlob(input: string): string {
  const raw = input.trim();
  if (!raw) throw new TargetError("target is empty");
  if (CONTROL.test(raw)) throw new TargetError("target contains control characters");
  if (UNSUPPORTED.test(raw)) {
    throw new TargetError(`unsupported glob syntax in "${raw}": only literal segments, *, ? and ** are supported (no [], {}, ! or \\)`);
  }
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new TargetError(`"${raw}" must be repository-relative, not absolute`);
  if (raw.startsWith("~")) throw new TargetError(`"${raw}" must be repository-relative`);
  const segments = raw.split("/").filter((segment) => segment !== "" && segment !== ".");
  if (segments.length === 0) throw new TargetError(`"${raw}" does not name any path`);
  for (const segment of segments) {
    if (segment === "..") throw new TargetError(`"${raw}" escapes the repository (..)`);
    if (segment.includes("**") && segment !== "**") throw new TargetError(`"**" must be a whole segment in "${raw}"`);
    if (segment === ".git") throw new TargetError(`"${raw}" targets git metadata`);
  }
  const collapsed: string[] = [];
  for (const segment of segments) if (!(segment === "**" && collapsed.at(-1) === "**")) collapsed.push(segment);
  return collapsed.join("/");
}

/** Resolves a raw target: known task ids (optionally prefixed `task:`) become task targets, the rest path globs. */
export function resolveTarget(input: string, isTask: (id: string) => boolean): ResolvedTarget {
  const raw = input.trim();
  if (raw.startsWith("task:")) {
    const id = raw.slice(5).trim();
    if (!isTask(id)) throw new TargetError(`unknown task "${id}"`);
    return { kind: "task", target: id };
  }
  if (isTask(raw)) return { kind: "task", target: raw };
  return { kind: "path", target: normalizePathGlob(raw) };
}

/** Pattern segments with the implicit "and everything below" suffix. */
function coverSegments(glob: string): string[] {
  const segments = glob.split("/");
  return segments.at(-1) === "**" ? segments : [...segments, "**"];
}

/** Generic star-matching intersection over two token lists. */
function intersects<T>(a: readonly T[], b: readonly T[], isStar: (t: T) => boolean, compatible: (x: T, y: T) => boolean): boolean {
  const memo = new Map<number, boolean>();
  const width = b.length + 1;
  const go = (i: number, j: number): boolean => {
    const key = i * width + j;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    const x = a[i];
    const y = b[j];
    if (x === undefined && y === undefined) result = true;
    else if (x !== undefined && isStar(x)) result = go(i + 1, j) || (y !== undefined && go(i, j + 1));
    else if (y !== undefined && isStar(y)) result = go(i, j + 1) || (x !== undefined && go(i + 1, j));
    else if (x === undefined || y === undefined) result = false;
    else result = compatible(x, y) && go(i + 1, j + 1);
    memo.set(key, result);
    return result;
  };
  return go(0, 0);
}

function segmentsIntersect(a: string, b: string): boolean {
  return intersects(
    [...a],
    [...b],
    (c) => c === "*",
    (x, y) => x === "?" || y === "?" || x === y,
  );
}

/** True when some path (existing or not) is covered by both globs. Exact for the supported syntax. */
export function globsOverlap(a: string, b: string): boolean {
  return intersects(
    coverSegments(a),
    coverSegments(b),
    (s) => s === "**",
    segmentsIntersect,
  );
}

function segmentRegex(segment: string): string {
  return segment
    .split("")
    .map((c) => (c === "*" ? "[^/]*" : c === "?" ? "[^/]" : c.replace(/[.+^$()|]/g, "\\$&")))
    .join("");
}

const regexCache = new Map<string, RegExp>();

/** True when the concrete repository-relative `path` is covered by `glob`. */
export function globMatches(glob: string, path: string): boolean {
  let regex = regexCache.get(glob);
  if (!regex) {
    const segments = glob.split("/");
    let source = "";
    segments.forEach((segment, index) => {
      const last = index === segments.length - 1;
      if (segment === "**") source += last ? ".*" : "(?:[^/]+/)*";
      else source += segmentRegex(segment) + (last ? "" : "/");
    });
    regex = new RegExp(`^${source}(?:/.*)?$`);
    regexCache.set(glob, regex);
  }
  return regex.test(normalizeRepoPath(path));
}

/** Normalizes a concrete staged path (strips `./`, duplicate and trailing slashes). */
export function normalizeRepoPath(path: string): string {
  return path
    .split(/[\\/]/)
    .filter((segment) => segment !== "" && segment !== ".")
    .join("/");
}

/** Whether two resolved targets contend for the same resource. */
export function targetsOverlap(a: ResolvedTarget, b: ResolvedTarget): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "task" ? a.target === b.target : globsOverlap(a.target, b.target);
}
