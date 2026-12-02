/**
 * Test-impact selection: `tests.affected` maps repository paths to the tests that cover them, so a
 * worker iterates with the tests for the paths it owns and a merge runs only the tests for the
 * paths that changed.
 */
import { CHANGED_FILES_PLACEHOLDER, type AffectedTests, type CommandGateConfig } from "../config/config.js";
import { globMatches, globsOverlap } from "../coordination/targets.js";

export interface AffectedSelection {
  /** One gate per selected command, `{changedFiles}` filled in. */
  gates: CommandGateConfig[];
  /** Changed files no entry covers. */
  unmapped: string[];
}

/** POSIX shell single quoting, so file names reach the test runner as they are. */
export function shellQuote(value: string): string {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

/** Each changed file goes to the first entry whose paths match it; each entry with files runs its commands. */
export function selectAffected(entries: readonly AffectedTests[], changed: readonly string[]): AffectedSelection {
  const files = new Map<AffectedTests, string[]>();
  const unmapped: string[] = [];
  for (const file of changed) {
    const entry = entries.find((candidate) => candidate.paths.some((glob) => globMatches(glob, file)));
    if (entry) files.set(entry, [...(files.get(entry) ?? []), file]);
    else unmapped.push(file);
  }
  const gates: CommandGateConfig[] = [];
  for (const entry of entries) {
    const matched = files.get(entry);
    if (!matched) continue;
    const list = matched.map(shellQuote).join(" ");
    for (const command of entry.run) {
      const gate: CommandGateConfig = { type: "command", run: command.split(CHANGED_FILES_PLACEHOLDER).join(list) };
      if (entry.timeoutMinutes !== undefined) gate.timeoutMinutes = entry.timeoutMinutes;
      gates.push(gate);
    }
  }
  return { gates, unmapped };
}

/** The entries whose paths overlap any of a task's owned paths: the tests it should iterate with. */
export function affectedForPaths(entries: readonly AffectedTests[], owned: readonly string[]): AffectedTests[] {
  return entries.filter((entry) => entry.paths.some((glob) => owned.some((path) => safeOverlap(glob, path))));
}

function safeOverlap(glob: string, owned: string): boolean {
  try {
    return globsOverlap(glob, owned.replace(/^\.\//, ""));
  } catch {
    return false;
  }
}
