/**
 * Per-agent mailboxes for user messages, read by a hook inside the agent's CLI.
 *
 * Every worker or managed agent gets `<run>/steer/<agent>/` with `pending/` and `delivered/`.
 * The orchestrator posts a message as `pending/<steerId>.json`, addressed to the agent's main
 * thread ("main") or to one of its native subagents (Claude Code's agent id, a Codex thread id).
 * Claude Code and Codex run `hook.mjs` after every tool call (and Claude Code also at a stop);
 * the hook works out which thread called it, claims that thread's messages by renaming them into
 * `delivered/`, and hands them to the model as hook context. A rename succeeds once, so a message
 * is delivered once, whether the hook or the runner (which resumes the session with whatever is
 * still pending when a turn ends) claims it.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SteerMethod } from "../events/types.js";
import { writeFileAtomic } from "../state/durable.js";

/** The main thread of the agent's CLI session. */
export const MAIN_THREAD = "main";

export interface SteerMail {
  steerId: string;
  /** `main`, or the native id of the subagent that should read it. */
  target: string;
  /** What the model sees, already wrapped with the agent's steer token. */
  text: string;
  method: SteerMethod;
  /** The Octoswarm agent whose model receives it. */
  deliveredTo: string;
  /** For a subagent's message: the text for its parent, if the subagent ends before reading it. */
  fallback?: string;
  /** The Octoswarm agent that should read `fallback`. */
  fallbackTo?: string;
}

/**
 * Self-contained so it runs with plain `node`, without Octoswarm's sources or dependencies.
 * Hook input: Claude Code sets `agent_id` inside a subagent; Codex gives each thread its own
 * `session_id`, and the main thread's is in the `session` file.
 */
export const HOOK_SOURCE = `// Octoswarm steering hook: hands the user's queued messages to the agent. Written by Octoswarm.
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const dir = process.argv[2];
let input = {};
try { input = JSON.parse(readFileSync(0, "utf8") || "{}"); } catch {}
const event = typeof input.hook_event_name === "string" ? input.hook_event_name : "PostToolUse";
let caller = "main";
if (typeof input.agent_id === "string" && input.agent_id) caller = input.agent_id;
else {
  let main = "";
  try { main = readFileSync(join(dir, "session"), "utf8").trim(); } catch {}
  if (main && typeof input.session_id === "string" && input.session_id && input.session_id !== main) caller = input.session_id;
}
let names = [];
try { names = readdirSync(join(dir, "pending")).filter((name) => name.endsWith(".json")).sort(); } catch {}
const texts = [];
for (const name of names) {
  let mail;
  try { mail = JSON.parse(readFileSync(join(dir, "pending", name), "utf8")); } catch { continue; }
  if ((mail.target || "main") !== caller) continue;
  try { renameSync(join(dir, "pending", name), join(dir, "delivered", name)); } catch { continue; }
  try { writeFileSync(join(dir, "delivered", name.replace(/\\.json$/, ".hook")), JSON.stringify({ event, caller, at: new Date().toISOString() })); } catch {}
  texts.push(mail.text);
}
if (texts.length > 0) {
  const text = texts.join("\\n\\n");
  const output = event === "Stop" || event === "SubagentStop"
    ? { decision: "block", reason: text }
    : { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  process.stdout.write(JSON.stringify(output));
}
`;

export function steerRoot(runDir: string): string {
  return join(runDir, "steer");
}

function agentDirName(agentId: string): string {
  return agentId.replace(/[^A-Za-z0-9._-]/g, "_");
}

/** The hook command for one agent's mailbox. Quoted for a POSIX shell, which both CLIs use. */
export function hookCommand(hookPath: string, mailboxDir: string): string {
  const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
  return `${quote(process.execPath)} ${quote(hookPath)} ${quote(mailboxDir)}`;
}

/** Wraps a message so the agent can tell it from text in tool output; see the worker brief. */
export function wrapSteer(steerId: string, token: string, text: string): string {
  return `<octoswarm-user-message id="${steerId}" token="${token}">\n${text}\n</octoswarm-user-message>`;
}

export class SteerMailbox {
  readonly dir: string;
  readonly hookPath: string;

  constructor(runDir: string, agentId: string) {
    this.dir = join(steerRoot(runDir), agentDirName(agentId));
    this.hookPath = join(steerRoot(runDir), "hook.mjs");
  }

  private get pendingDir(): string {
    return join(this.dir, "pending");
  }

  private get deliveredDir(): string {
    return join(this.dir, "delivered");
  }

  /** Creates the mailbox and the hook; returns the hook command and the Claude Code settings file. */
  install(): { command: string; claudeSettings: string } {
    mkdirSync(this.pendingDir, { recursive: true });
    mkdirSync(this.deliveredDir, { recursive: true });
    if (!existsSync(this.hookPath) || readFileSync(this.hookPath, "utf8") !== HOOK_SOURCE) writeFileAtomic(this.hookPath, HOOK_SOURCE);
    const command = hookCommand(this.hookPath, this.dir);
    const hook = { hooks: [{ type: "command", command }] };
    const claudeSettings = join(this.dir, "claude-settings.json");
    writeFileAtomic(claudeSettings, `${JSON.stringify({ hooks: { PostToolUse: [{ matcher: "*", ...hook }], Stop: [hook], SubagentStop: [hook] } }, null, 2)}\n`);
    return { command, claudeSettings };
  }

  /** The main thread's session id, so the hook can tell Codex subagent threads from it. */
  setSession(sessionId: string): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(join(this.dir, "session"), sessionId);
  }

  post(mail: SteerMail): void {
    mkdirSync(this.pendingDir, { recursive: true });
    mkdirSync(this.deliveredDir, { recursive: true });
    writeFileAtomic(join(this.pendingDir, `${mail.steerId}.json`), `${JSON.stringify(mail)}\n`);
  }

  private read(dir: string): SteerMail[] {
    if (!existsSync(dir)) return [];
    const mails: SteerMail[] = [];
    for (const name of readdirSync(dir).sort()) {
      if (!name.endsWith(".json") || name.startsWith(".")) continue;
      try {
        mails.push(JSON.parse(readFileSync(join(dir, name), "utf8")) as SteerMail);
      } catch {
        // A file being renamed or written: the next poll reads it.
      }
    }
    return mails;
  }

  pending(): SteerMail[] {
    return this.read(this.pendingDir);
  }

  delivered(): SteerMail[] {
    return this.read(this.deliveredDir);
  }

  /** Claims pending messages for the runner (to resume the session with them). */
  claim(filter: (mail: SteerMail) => boolean = () => true): SteerMail[] {
    const claimed: SteerMail[] = [];
    for (const mail of this.pending()) {
      if (!filter(mail)) continue;
      const name = `${mail.steerId}.json`;
      try {
        renameSync(join(this.pendingDir, name), join(this.deliveredDir, name));
      } catch {
        continue;
      }
      claimed.push(mail);
    }
    return claimed;
  }

  /** Takes every unread message out of the mailbox without delivering it (its agent has ended). */
  discard(): SteerMail[] {
    const discarded: SteerMail[] = [];
    const dir = join(this.dir, "undelivered");
    for (const mail of this.pending()) {
      const name = `${mail.steerId}.json`;
      try {
        mkdirSync(dir, { recursive: true });
        renameSync(join(this.pendingDir, name), join(dir, name));
      } catch {
        continue;
      }
      discarded.push(mail);
    }
    return discarded;
  }

  /**
   * Readdresses a message nobody has read yet, e.g. to the parent once its subagent finished.
   * The old file is taken first, so a hook cannot deliver both versions.
   */
  readdress(steerId: string, next: Omit<SteerMail, "steerId">): boolean {
    const from = join(this.pendingDir, `${steerId}.json`);
    const held = join(this.dir, `${steerId}.readdress`);
    try {
      renameSync(from, held);
    } catch {
      return false;
    }
    this.post({ steerId, ...next });
    rmSync(held, { force: true });
    return true;
  }
}
