/**
 * Diff-aware gates: a command gate with `paths` runs only when the change it checks touches one of
 * them, and `skipPaths` names files that never make it run (docs, fixtures). Globs use
 * `globMatches` from coordination/targets.ts: `*` and `?` within one path segment, `**` across
 * segments, and a pattern also covers everything under a directory it matches (`docs` covers
 * `docs/a/b.md`). No braces or negation.
 */
import { createHash } from "node:crypto";
import { finalGates, mergeGates, type CommandGateConfig, type Config } from "../config/config.js";
import { globMatches } from "../coordination/targets.js";
import { git } from "../git/git.js";

export interface GateSpec {
  /** The `gate` field of its gate_result / completion_gate events (`command: <cmd>`): its identity. */
  id: string;
  /** The configured `name`, else the command. */
  name: string;
  cmd: string;
  paths?: string[];
  skipPaths?: string[];
  /** `merge`: checks each task branch (`gates`, smoke and merge tiers); `completion`: the integration branch. */
  phase: "merge" | "completion";
  timeoutMinutes?: number;
  shards?: number;
}

/** Why a gate was not run, as recorded on its event. */
export type GateSkipReason = "paths";

/** The gate id `createGates` gives a command, and that events record. */
export function commandGateId(cmd: string): string {
  return `command: ${cmd}`;
}

/**
 * What a command gate's memory and run-time estimates are learned under: its id (the command) and
 * shard count, labelled with `kind` and its name. A changed command is a new identity, so it starts
 * from the default estimate instead of what a different command used.
 */
export function gateEstimateKey(kind: string, gate: Pick<CommandGateConfig, "run" | "name" | "shards">): string {
  const id = gate.shards !== undefined && gate.shards > 1 ? `${commandGateId(gate.run)} (${gate.shards} shards)` : commandGateId(gate.run);
  return `${kind}: ${gate.name ?? gate.run} #${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
}

export function specFromConfig(gate: CommandGateConfig, phase: GateSpec["phase"]): GateSpec {
  return {
    id: commandGateId(gate.run),
    name: gate.name ?? gate.run,
    cmd: gate.run,
    phase,
    ...(gate.paths ? { paths: gate.paths } : {}),
    ...(gate.skipPaths ? { skipPaths: gate.skipPaths } : {}),
    ...(gate.timeoutMinutes !== undefined ? { timeoutMinutes: gate.timeoutMinutes } : {}),
    ...(gate.shards !== undefined ? { shards: gate.shards } : {}),
  };
}

/**
 * Every command gate the config defines, merge checks first, then completion checks. `has-commits`
 * is not a command and always runs; `tests.affected` selects its own commands per change.
 */
export function normalizeGates(config: Pick<Config, "gates" | "completionGates"> & Partial<Pick<Config, "tests">>): GateSpec[] {
  const tests = config.tests ?? { smoke: [], merge: [], final: [] };
  const merge = mergeGates({ gates: config.gates, tests: tests as Config["tests"] }).filter((gate): gate is CommandGateConfig => gate.type === "command");
  const final = finalGates({ completionGates: config.completionGates, tests: tests as Config["tests"] });
  return [...merge.map((gate) => specFromConfig(gate, "merge")), ...final.map((gate) => specFromConfig(gate, "completion"))];
}

/**
 * Files changed on `head` since it forked from `base` (`git diff base...head`). A rename lists both
 * the old and the new path, so a gate on either side sees it.
 */
export async function changedPaths(repo: string, base: string, head: string): Promise<string[]> {
  const output = await git(repo, ["diff", "--name-status", "-z", "-M", `${base}...${head}`]);
  const fields = output.split("\0").filter((field) => field !== "");
  const paths = new Set<string>();
  for (let index = 0; index < fields.length; ) {
    const status = fields[index++]!;
    const sides = status.startsWith("R") || status.startsWith("C") ? 2 : 1;
    for (let side = 0; side < sides && index < fields.length; side++) paths.add(fields[index++]!);
  }
  return [...paths];
}

/**
 * Whether a gate must run for these changed paths. Without `paths` or `skipPaths` it always does.
 * Otherwise the candidates are the changed files matching `paths` (every changed file when it has
 * none), and it runs when some candidate is not matched by `skipPaths`. With only `skipPaths` and
 * no changed files, it runs: nothing proves the change is skippable.
 */
export function gateApplies(spec: Pick<GateSpec, "paths" | "skipPaths">, paths: readonly string[]): boolean {
  const { paths: include, skipPaths: skip } = spec;
  if (!include?.length && !skip?.length) return true;
  if (!include?.length && paths.length === 0) return true;
  const candidates = include?.length ? paths.filter((path) => include.some((glob) => globMatches(glob, path))) : paths;
  return candidates.some((path) => !skip?.some((glob) => globMatches(glob, path)));
}

/** Whether the gate filters on paths at all, so its caller needs the changed files. */
export function isPathFiltered(spec: Pick<GateSpec, "paths" | "skipPaths">): boolean {
  return Boolean(spec.paths?.length || spec.skipPaths?.length);
}
