import type { AgentNode, AgentProgress } from "../../../src/state/run-state.js";
import { formatDuration, formatTokens } from "./format.js";

/** Display width of the activity line; anything longer is cut with an ellipsis. */
const MAX = 64;

function clip(text: string, max = MAX): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}\u2026` : flat;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** "1 task(s)" -> "1 task", "3 task(s)" -> "3 tasks", for activity lines logged before the wording was fixed. */
export function fixPlurals(text: string): string {
  return text.replace(/\b(\d[\d,]*) ([A-Za-z]+)\(s\)/g, (_, count: string, word: string) => `${count} ${count === "1" ? word : `${word}s`}`);
}

/** Path relative to the agent's worktree (or any octoswarm worktree), else its last three segments. */
export function shortPath(path: string, worktree?: string): string {
  let rel = path.trim().replace(/^["']|["']$/g, "");
  if (worktree && rel.startsWith(`${worktree}/`)) rel = rel.slice(worktree.length + 1);
  rel = rel.replace(/^.*\/\.octoswarm\/worktrees\/[^/]+\/[^/]+\//, "");
  if (rel.startsWith("/")) {
    const parts = rel.split("/").filter(Boolean);
    rel = parts.length > 3 ? parts.slice(-3).join("/") : parts.join("/");
  }
  return rel;
}

/** First command of a shell call, without the `bash -lc '...'` wrapper or a leading `cd dir &&`. */
export function shortCommand(input: string): string {
  let command = input.trim();
  const wrapped = /^(?:\/bin\/)?(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*)\1$/.exec(command);
  if (wrapped?.[2]) command = wrapped[2];
  try {
    const parsed = JSON.parse(command) as { command?: unknown; cmd?: unknown };
    const field = parsed.command ?? parsed.cmd;
    if (typeof field === "string") command = field;
    else if (Array.isArray(field)) command = field.map(String).join(" ");
  } catch {
    // not JSON
  }
  command = command.replace(/^cd\s+\S+\s*&&\s*/, "");
  return command.split(/\n|&&|;|\|\|/)[0]?.trim() ?? command;
}

function jsonField(input: string, ...names: string[]): string | undefined {
  try {
    const parsed = JSON.parse(input) as Record<string, unknown>;
    for (const name of names) {
      const value = parsed[name];
      if (typeof value === "string" && value.trim()) return value;
    }
  } catch {
    // not JSON
  }
  return undefined;
}

const EDIT_TOOLS = new Set(["write", "edit", "multiedit", "apply_patch", "str_replace", "create", "write_file", "edit_file", "notebookedit"]);
const READ_TOOLS = new Set(["read", "read_file", "view", "cat", "notebookread"]);
const SHELL_TOOLS = new Set(["bash", "shell", "exec", "exec_command", "run_shell_command", "local_shell", "terminal"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "rg", "search", "find", "codebase_search", "list", "ls"]);

/** One short phrase for a tool call, e.g. "Editing src/ai/guard.ts" or "Running npm test". */
export function describeToolCall(name: string, input: string, worktree?: string): string {
  const tool = name.replace(/^mcp__[^_]+(?:-[^_]+)*__/, "").toLowerCase();
  const coordination = name.startsWith("mcp__octoswarm");
  const path = (): string | undefined => {
    const field = jsonField(input, "file_path", "path", "filePath", "notebook_path");
    const raw = field ?? (input.startsWith("{") ? undefined : input.split("\n")[0]);
    return raw ? shortPath(raw, worktree) : undefined;
  };
  if (coordination) {
    if (tool === "send") {
      const to = jsonField(input, "to");
      return to && to !== "all" ? `Messaging ${to}` : "Messaging all agents";
    }
    if (tool === "inbox") return "Checking messages";
    if (tool === "claim" || tool === "renew") return `Claiming ${jsonField(input, "target", "path") ?? "files"}`;
    if (tool === "release") return "Releasing a claim";
    if (tool === "who_has") return "Checking claims";
    if (tool === "roster") return "Checking who is running";
  }
  if (EDIT_TOOLS.has(tool)) {
    if (tool === "apply_patch") {
      const file = /\*\*\* (?:Update|Add) File: (.+)/.exec(input)?.[1];
      return file ? `Editing ${shortPath(file, worktree)}` : "Editing files";
    }
    const file = path();
    return file ? `Editing ${file}` : "Editing files";
  }
  if (READ_TOOLS.has(tool)) {
    const file = path();
    return file ? `Reading ${file}` : "Reading files";
  }
  if (SHELL_TOOLS.has(tool)) {
    const command = shortCommand(input);
    return command ? `Running ${command}` : "Running a command";
  }
  if (SEARCH_TOOLS.has(tool)) {
    const pattern = jsonField(input, "pattern", "query", "glob_pattern");
    return pattern ? `Searching ${pattern}` : "Searching the code";
  }
  if (tool === "agent" || tool === "task" || tool === "spawn_agent") return `Starting ${jsonField(input, "description", "prompt") ?? input.split("\n")[0] ?? "a subagent"}`;
  if (tool === "todowrite" || tool === "update_plan") return "Updating its plan";
  if (tool === "webfetch" || tool === "websearch" || tool === "web_search") return "Searching the web";
  if (tool === "toolsearch") return "Loading tools";
  if (tool === "schedulewakeup" || tool === "sleep" || tool === "wait") return "Waiting";
  if (tool === "sendmessage") return "Messaging a subagent";
  return capitalize(name.replace(/^mcp__/, "").replace(/__/g, " "));
}

/** Single words some backends report as their activity: the tool name alone, or a phase. */
const BARE_ACTIVITY: Record<string, string> = {
  thinking: "Thinking",
  starting: "Starting",
  write: "Editing files",
  edit: "Editing files",
  multiedit: "Editing files",
  read: "Reading files",
  bash: "Running a command",
  shell: "Running a command",
  grep: "Searching the code",
  glob: "Searching the code",
  agent: "Starting a subagent",
  task: "Starting a subagent",
  todowrite: "Updating its plan",
  webfetch: "Searching the web",
  websearch: "Searching the web",
};

/**
 * What a running agent is doing right now, as one short line. `agent.activity` holds the latest
 * tool_call ("<name> <input>") or agent_activity text; the matching transcript entry has the full
 * input, so prefer it when the activity came from that call.
 */
export function currentActivity(agent: AgentNode): string {
  const activity = agent.activity?.trim();
  const last = agent.transcript.at(-1);
  if (last?.kind === "tool" && (!activity || activity.startsWith(last.name))) {
    return clip(describeToolCall(last.name, last.input, agent.worktree));
  }
  if (!activity) return last?.kind === "message" && last.role === "assistant" ? "Writing" : "Thinking";
  const bare = BARE_ACTIVITY[activity.toLowerCase()];
  if (bare) return bare;
  const space = activity.indexOf(" ");
  const head = space > 0 ? activity.slice(0, space) : activity;
  const lower = head.toLowerCase();
  const known = [EDIT_TOOLS, READ_TOOLS, SHELL_TOOLS, SEARCH_TOOLS].some((tools) => tools.has(lower));
  const toolLike = known || head.startsWith("mcp__") || (/^[A-Z][A-Za-z]+$/.test(head) && !/ing$/.test(head));
  if (space > 0 && toolLike) {
    return clip(describeToolCall(head, activity.slice(space + 1), agent.worktree));
  }
  return clip(capitalize(fixPlurals(activity)));
}

const WRITING_TOOL: Record<string, string> = {
  Write: "Writing a file",
  Edit: "Writing an edit",
  MultiEdit: "Writing edits",
  NotebookEdit: "Writing a notebook edit",
  Bash: "Writing a command",
  Agent: "Briefing a subagent",
  Task: "Briefing a subagent",
  TodoWrite: "Updating its to-do list",
};

function progressLabel(agent: AgentNode, progress: AgentProgress): string {
  if (progress.phase === "thinking") return "Thinking";
  if (progress.phase === "writing") return agent.role === "planner" ? "Writing plan" : "Writing";
  const tool = progress.tool;
  if (!tool) return "Writing a tool call";
  return WRITING_TOOL[tool] ?? `Preparing ${tool.startsWith("mcp__") ? tool.split("__").at(-1) : tool}`;
}

/** A tool call running longer than this shows how long it has been running. */
export const LONG_TOOL_MS = 30_000;

/**
 * What a running agent is doing right now, when there is more to say than its last activity: the
 * response streaming in ("Writing plan · 4m 12s · 18k tokens") or a tool call running for a while.
 * `quietFor`: time since the stream last moved.
 */
export function liveStatus(agent: AgentNode, now: number): { text: string; quietFor: number } | undefined {
  if (agent.status !== "running" || agent.role === "orchestrator" || agent.hung) return undefined;
  const progress = agent.progress;
  if (progress) {
    const parts = [progressLabel(agent, progress), formatDuration(now - Date.parse(progress.since))];
    if (progress.outputTokens) parts.push(`${formatTokens(progress.outputTokens)} tokens`);
    return { text: parts.join(" \u00b7 "), quietFor: Math.max(0, now - Date.parse(progress.activeAt)) };
  }
  let oldest: string | undefined;
  for (const call of Object.values(agent.openTools ?? {})) if (!oldest || call.ts < oldest) oldest = call.ts;
  const running = oldest ? now - Date.parse(oldest) : 0;
  if (running < LONG_TOOL_MS) return undefined;
  return { text: `${currentActivity(agent)} \u00b7 ${formatDuration(running)}`, quietFor: 0 };
}

/** "last output just now" / "last output 2m 10s ago", for a streaming response's quiet time. */
export function lastOutputText(quietFor: number): string {
  return `last output ${quietFor < 2000 ? "just now" : `${formatDuration(quietFor)} ago`}`;
}

/** The node's second line: live activity while running, otherwise how it ended. */
export function nodeActivity(agent: AgentNode): string {
  const status = agent.status as string;
  const took = agent.finishedAt ? formatDuration(Date.parse(agent.finishedAt) - Date.parse(agent.spawnedAt)) : undefined;
  if (status === "running") {
    if (agent.role === "orchestrator") return agent.activity ? clip(capitalize(fixPlurals(agent.activity))) : "Coordinating";
    return agent.hung ? "No output for a while" : currentActivity(agent);
  }
  if (status === "done") return took ? `Done in ${took}` : "Done";
  if (status === "blocked") return "Blocked, needs an answer";
  if (status === "cut_off") return "Cut off when its parent finished";
  if (status === "interrupted") return "Interrupted";
  if (status === "cancelled") return "Cancelled";
  if (status === "failed") return took ? `Failed after ${took}` : "Failed";
  return capitalize(status);
}
