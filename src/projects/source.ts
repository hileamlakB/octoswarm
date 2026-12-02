/**
 * What the multi-project tracker reads projects from. `ProjectCatalog` is the local
 * implementation (files on this machine); a remote reporter for another host would implement the
 * same contract over HTTP.
 */
import type { RunSummary } from "../state/run-store.js";
import type { HostInfo, Overview, ProjectDetail } from "./types.js";

export interface ProjectsSource {
  readonly host: HostInfo;
  /** Every project and its latest run, as of now. Called on every stream poll; must be cheap. */
  overview(nowMs?: number): Overview;
  detail(projectId: string): Promise<ProjectDetail | undefined>;
  runs(projectId: string): RunSummary[] | undefined;
  /** A run's directory (events.jsonl, manifest, answer inbox). */
  runDir(projectId: string, runId: string): string | undefined;
  /** A loop folder's driver log and transcript directory. */
  loopLogFiles(projectId: string): { driver: string; transcripts: string } | undefined;
  /** Background sampling (CPU, memory) while someone is watching. */
  start?(): void;
  stop?(): void;
}
