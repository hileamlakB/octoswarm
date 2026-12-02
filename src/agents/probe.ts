/**
 * A tiny liveness probe for a backend + model: checks the CLI is installed, then asks the model
 * for one word with tools disabled where the CLI allows it. Catches "CLI too old for this
 * model", unknown model ids and bad credentials in seconds, before any real work is scheduled.
 *
 * The sandbox check then has one working model run one shell command, invoked the way Octoswarm
 * invokes that backend's agents, so a sandbox that cannot start fails here instead of mid-run.
 */
import type { AgentAdapter, AgentStreamEvent, ShellProbe } from "./adapter.js";
import { classifyBackendFailure, type BackendFailure } from "./failure.js";
import type { RoleProfile } from "../config/config.js";
import type { EnvMap } from "../config/env.js";
import type { TokenUsage } from "../events/types.js";

const PROBE_PROMPT = "Reply with the single word OK and nothing else. Do not use any tools.";
export const SANDBOX_MARKER = "octoswarm-sandbox-ok";
export const SANDBOX_PROMPT = [
  "Octoswarm sandbox check. Use your shell tool to run exactly this command:",
  "",
  `echo ${SANDBOX_MARKER}`,
  "",
  "Then reply with the command's output and nothing else. Do not edit files or run anything else.",
].join("\n");
const PROBE_TIMEOUT_MS = 120_000;

export interface ProbeOptions {
  env: EnvMap;
  cwd: string;
  rawLogPath: string;
  signal?: AbortSignal;
  /** Only check that the CLI is installed; do not call the model. */
  versionOnly?: boolean;
}

export interface ProbeResult {
  backend: string;
  model: string;
  command?: string;
  version?: string;
  ok: boolean;
  error?: string;
  failure?: BackendFailure;
  usage: TokenUsage;
  /** Cost reported by the backend; undefined when the backend does not report cost. */
  costUsd?: number;
  /** Model id the backend reported using, when it reports one. */
  reportedModel?: string;
  durationMs: number;
}

export interface SandboxProbeResult extends ProbeResult {
  /** A shell command ran and its output came back; false when the agent ran nothing. */
  verified: boolean;
  shellProbe: ShellProbe;
}

interface ProbeRun {
  prompt: string;
  readOnly: boolean;
  extraArgs: string[];
  onEvent?: (event: AgentStreamEvent) => void;
}

async function runProbe(adapter: AgentAdapter, profile: RoleProfile, options: ProbeOptions, probe: ProbeRun): Promise<ProbeResult & { finalText: string }> {
  const started = Date.now();
  const usage: TokenUsage = { inputTokens: 0, outputTokens: 0, cachedInputTokens: 0 };
  const base = { backend: profile.backend, model: profile.model, command: adapter.command, usage, finalText: "" };
  try {
    const version = await adapter.version(options.env);
    if (version === undefined) {
      const error = `Could not start ${adapter.command ?? adapter.name}: ENOENT (not installed or not on PATH)`;
      return { ...base, ok: false, error, failure: classifyBackendFailure(error), durationMs: Date.now() - started };
    }
    if (options.versionOnly) return { ...base, version, ok: true, durationMs: Date.now() - started };

    let costUsd: number | undefined;
    let reportedModel: string | undefined;
    const result = await adapter.run(
      {
        agentId: `probe-${profile.backend}`,
        prompt: probe.prompt,
        cwd: options.cwd,
        model: profile.model,
        extraArgs: [...(profile.extraArgs ?? []), ...probe.extraArgs],
        readOnly: probe.readOnly,
        allowSubagents: false,
        writableDirs: [],
        env: options.env,
        timeoutMs: PROBE_TIMEOUT_MS,
        rawLogPath: options.rawLogPath,
        signal: options.signal ?? new AbortController().signal,
      },
      (event) => {
        probe.onEvent?.(event);
        if (event.kind === "session" && event.model) reportedModel = event.model;
        if (event.kind !== "usage") return;
        usage.inputTokens += event.inputTokens;
        usage.outputTokens += event.outputTokens;
        usage.cachedInputTokens += event.cachedInputTokens;
        if (event.costUsd !== undefined) costUsd = (costUsd ?? 0) + event.costUsd;
        if (event.model) reportedModel = event.model;
      },
    );
    return {
      ...base,
      version,
      ok: result.ok,
      error: result.ok ? undefined : result.error,
      failure: result.ok ? undefined : classifyBackendFailure(result.error),
      costUsd,
      reportedModel,
      finalText: result.finalText,
      durationMs: Date.now() - started,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...base, ok: false, error: message, failure: classifyBackendFailure(message), durationMs: Date.now() - started };
  }
}

export async function probeBackend(adapter: AgentAdapter, profile: RoleProfile, options: ProbeOptions): Promise<ProbeResult> {
  const { finalText: _finalText, ...result } = await runProbe(adapter, profile, options, { prompt: PROBE_PROMPT, readOnly: true, extraArgs: adapter.probeArgs ?? [] });
  return result;
}

/**
 * Runs `echo octoswarm-sandbox-ok` through the backend as its agents run. A sandbox that cannot
 * start fails with a `sandbox` failure (the process runner stops the agent at the first such
 * tool result). A run that ends well but shows no command output is reported as not verified.
 */
export async function probeSandbox(adapter: AgentAdapter, shellProbe: ShellProbe, profile: RoleProfile, options: ProbeOptions): Promise<SandboxProbeResult> {
  let ranCommand = false;
  let sawMarker = false;
  const { finalText, ...result } = await runProbe(adapter, profile, options, {
    prompt: SANDBOX_PROMPT,
    readOnly: shellProbe.readOnly,
    extraArgs: shellProbe.args ?? [],
    onEvent: (event) => {
      if (event.kind !== "tool_result" || !event.ok) return;
      ranCommand = true;
      if (event.output.includes(SANDBOX_MARKER)) sawMarker = true;
    },
  });
  const verified = result.ok && ranCommand && (sawMarker || finalText.includes(SANDBOX_MARKER));
  return { ...result, verified, shellProbe };
}
