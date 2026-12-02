/**
 * Detects a backend sandbox that cannot run commands at all: bubblewrap without unprivileged user
 * namespaces, seatbelt nested in another sandbox, or a sandbox that denies every command. Such a
 * failure repeats on every command, so an agent that keeps going works blind (a planner plans
 * without reading the repository). The agent is stopped and the error classified as systematic.
 */
import { clip, type AgentStreamEvent } from "./adapter.js";

export const SANDBOX_START_FAILURE = "Sandbox could not start";
export const SANDBOX_DENIES_ALL = "Sandbox denied every command";

const START_FAILURES: readonly RegExp[] = [
  /^bwrap: .*$/m,
  /Failed RTM_NEWADDR.*$/m,
  /setting up uid map: Permission denied.*$/m,
  /sandbox_apply: Operation not permitted.*$/m,
];
const DENIAL = /\bsandbox(ed)? denied\b|\bdenied by (the )?sandbox\b|\bblocked by (the )?sandbox\b/i;
/** Denied commands in a row, with none succeeding, before the sandbox counts as unusable. */
const DENIAL_LIMIT = 3;
const SHELL_TOOL = /bash|shell|command|terminal|exec/i;

/** The first line of `text` that shows a sandbox failing to start, if any. */
export function sandboxStartFailure(text: string): string | undefined {
  for (const pattern of START_FAILURES) {
    const match = pattern.exec(text);
    if (match) return clip(match[0], 300);
  }
  return undefined;
}

/**
 * Watches an agent's tool results. Once any shell command has succeeded the sandbox evidently
 * works, so later output (a test that prints "bwrap:") is never mistaken for a sandbox failure.
 */
export class SandboxWatch {
  private readonly shellCalls = new Set<string>();
  private shellWorked = false;
  private denials = 0;

  /** Returns the error to stop the agent with once the stream shows the sandbox cannot run commands. */
  inspect(event: AgentStreamEvent): string | undefined {
    if (event.kind === "tool_call") {
      if (SHELL_TOOL.test(event.name)) this.shellCalls.add(event.callId);
      return undefined;
    }
    if (event.kind !== "tool_result" || this.shellWorked) return undefined;
    if (event.ok) {
      if (this.shellCalls.has(event.callId)) this.shellWorked = true;
      return undefined;
    }
    const start = sandboxStartFailure(event.output);
    if (start) return `${SANDBOX_START_FAILURE}: ${start}`;
    if (DENIAL.test(event.output) && ++this.denials >= DENIAL_LIMIT) {
      return `${SANDBOX_DENIES_ALL}: ${DENIAL_LIMIT} commands were denied and none succeeded (${clip(event.output, 200)})`;
    }
    return undefined;
  }
}
