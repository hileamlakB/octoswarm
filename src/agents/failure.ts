/**
 * Classifies agent errors that no retry or re-plan can fix: the backend itself cannot run
 * (CLI too old for the model, unknown model, bad credentials, missing binary, exhausted quota,
 * a sandbox that cannot start). When one of these appears, the orchestrator stops the run
 * instead of burning attempts.
 */
import { SANDBOX_DENIES_ALL, SANDBOX_START_FAILURE } from "./sandbox.js";

export type BackendFailureKind = "cli_outdated" | "unsupported_model" | "auth" | "missing_binary" | "quota" | "sandbox";

export interface BackendFailure {
  kind: BackendFailureKind;
  /** The original error text, clipped. */
  detail: string;
}

const PATTERNS: { kind: BackendFailureKind; pattern: RegExp }[] = [
  { kind: "missing_binary", pattern: /\bENOENT\b|command not found|could not start .*not installed/i },
  { kind: "cli_outdated", pattern: /does not support this model|version [\d.]+ or newer is required|requires? a newer version|please (update|upgrade) (the )?(cli|claude|codex)/i },
  {
    kind: "unsupported_model",
    pattern: /model_not_found|unknown model|invalid model|cannot use this model|model .{0,80}(does not exist|not found|is not supported|not available|unsupported)|not_found_error.{0,80}model/i,
  },
  {
    kind: "auth",
    pattern: /invalid (x-)?api[ _-]?key|incorrect api key|authentication_error|authentication required|not logged in|please run \/?login|run '?(cursor-)?agent login|\b401\b.{0,40}unauthori[sz]ed|unauthori[sz]ed.{0,40}\b401\b|oauth token (has )?expired/i,
  },
  { kind: "quota", pattern: /insufficient_quota|credit balance is too low|exceeded your current quota|hit your usage limit|billing (is )?(not active|required)/i },
  {
    kind: "sandbox",
    pattern: new RegExp(`${SANDBOX_START_FAILURE}|${SANDBOX_DENIES_ALL}|^bwrap: |Failed RTM_NEWADDR|setting up uid map: Permission denied|sandbox_apply: Operation not permitted`, "im"),
  },
];

const DESCRIPTIONS: Record<BackendFailureKind, string> = {
  cli_outdated: "the CLI version is too old for this model",
  unsupported_model: "the model id is not available to this backend",
  auth: "authentication failed",
  missing_binary: "the backend CLI is not installed or not on PATH",
  quota: "the account is out of quota or credit",
  sandbox: "its sandbox cannot run commands on this host, so the agent cannot read or change the repository",
};

const BINARY_FLAGS: Record<string, string> = {
  "claude-code": "--claude-bin or OCTOSWARM_CLAUDE_BIN",
  codex: "--codex-bin or OCTOSWARM_CODEX_BIN",
  cursor: "--cursor-bin or OCTOSWARM_CURSOR_BIN",
  "gemini-cli": "--gemini-bin or OCTOSWARM_GEMINI_BIN",
  opencode: "--opencode-bin or OCTOSWARM_OPENCODE_BIN",
};

function hint(kind: BackendFailureKind, backend: string): string {
  const binary = BINARY_FLAGS[backend] ?? `backends.${backend}.command in config`;
  switch (kind) {
    case "cli_outdated":
      return `Install a newer CLI (an isolated install is fine) and point Octoswarm at it with ${binary}.`;
    case "missing_binary":
      return `Install the CLI or set its path with ${binary}.`;
    case "unsupported_model":
      return "Check the model id with `octoswarm doctor` or pick another with --planner / --worker.";
    case "auth":
      return backend === "cursor"
        ? "Run `agent login` once on this machine, or set CURSOR_API_KEY in the env file (`octoswarm doctor` shows the login state and whether the key is set)."
        : "Check the API key (`octoswarm doctor` lists key names) or log the CLI in.";
    case "quota":
      return "Add credit or raise the quota.";
    case "sandbox":
      return backend === "codex"
        ? 'Set { "backends": { "codex": { "sandbox": "bypass" } } } in the config (or OCTOSWARM_CODEX_SANDBOX=bypass) to run Codex without its bubblewrap sandbox (planners are then read-only by instruction only), or allow unprivileged user namespaces on the host (sysctl kernel.apparmor_restrict_unprivileged_userns=0).'
        : backend === "cursor"
          ? 'Remove "sandbox": "enabled" from backends.cursor in the config (workers then run with --force), or set it to "bypass".'
          : `Fix the backend's sandbox on this host, or turn it off for Octoswarm with backends.${backend}.extraArgs in the config.`;
  }
}

export function classifyBackendFailure(error: string | undefined): BackendFailure | undefined {
  if (!error) return undefined;
  const match = PATTERNS.find(({ pattern }) => pattern.test(error));
  if (!match) return undefined;
  const flat = error.replace(/\s+/g, " ").trim();
  return { kind: match.kind, detail: flat.length > 400 ? `${flat.slice(0, 397)}...` : flat };
}

export function describeBackendFailure(failure: BackendFailure, backend: string, model: string): string {
  return `${backend} (${model}) cannot run: ${DESCRIPTIONS[failure.kind]}. ${failure.detail} ${hint(failure.kind, backend)}`;
}

/** Thrown when a backend is unusable, so callers stop the run instead of retrying. */
export class BackendUnavailableError extends Error {
  constructor(
    readonly failure: BackendFailure,
    readonly backend: string,
    readonly model: string,
  ) {
    super(describeBackendFailure(failure, backend, model));
    this.name = "BackendUnavailableError";
  }
}
