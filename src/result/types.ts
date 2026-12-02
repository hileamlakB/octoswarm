/** What a run produced. Dependency-free so the browser UI can import it. */
import type { DiffStatFile } from "../events/types.js";
import type { RunState } from "../state/run-state.js";

export interface RunResult {
  runId: string;
  status: RunState["status"];
  reason?: string;
  goal: string;
  repo: string;
  /** Branch holding the result: the landed branch, or the integration branch. */
  branch: string;
  landed: boolean;
  integrationBranch: string;
  baseSha: string;
  headSha?: string;
  /** A checkout where the result's files can be opened, if one exists. */
  checkout?: string;
  commits: { sha: string; subject: string }[];
  files: DiffStatFile[];
  added: number;
  removed: number;
  summary: string[];
  /** Human-only actions agents worked around ("Blocked on operator"); none of them blocked the run. */
  operatorItems?: string[];
  /** Under full autonomy: what the planner decided in the user's place, newest first ("choice, because reason"). */
  decisionsMade?: string[];
  howToRun: string[];
  /** Why the git details are missing, when they are. */
  note?: string;
}
