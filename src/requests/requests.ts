/**
 * Resource requests: what an agent needs from the human (a credential, dataset access, compute,
 * budget, a tool, API quota or a human action), filed as a structured request instead of prose.
 *
 * An agent files one with the `request_resource` coordination tool. The orchestrator validates it,
 * folds a refiling of the same request into the open one, records `resource_request_filed` and posts a
 * `request` notice to the human's Inbox. A request is settled by its `satisfiedWhen` checks (run every
 * `requests.checkMinutes`), by the human (`octoswarm request fulfill`, which can install a secret file
 * at the drop path without echoing it, or `decline`), or by the agent withdrawing it; that is one
 * `resource_request_resolved` event. Requests carry where a secret goes, never the secret.
 */
import {
  RESOURCE_REQUEST_TYPES,
  RESOURCE_REQUEST_URGENCY,
  type ResourceRequestFiledEvent,
  type ResourceRequestOutcome,
  type ResourceRequestResolvedEvent,
  type ResourceRequestType,
  type ResourceRequestUrgency,
  type SatisfiedCheck,
} from "../events/types.js";

export { RESOURCE_REQUEST_TYPES, RESOURCE_REQUEST_URGENCY, type ResourceRequestOutcome, type ResourceRequestType, type ResourceRequestUrgency, type SatisfiedCheck };

export const MAX_REQUEST_TITLE_CHARS = 200;
export const MAX_REQUEST_TEXT_CHARS = 4_000;
export const MAX_REQUEST_FIELD_CHARS = 2_000;
export const MAX_REQUEST_UNBLOCKS = 20;
export const MAX_REQUEST_CHECKS = 5;
export const MAX_REQUEST_CHECK_CHARS = 500;
export const MAX_REQUEST_KEY_CHARS = 100;

export type ResourceRequestStatus = "open" | ResourceRequestOutcome;

/** One request in the run state, oldest first in `state.resourceRequests`. */
export interface ResourceRequest {
  id: string;
  seq: number;
  /** When it was first filed. */
  ts: string;
  /** When it was last filed or refiled. */
  updatedAt: string;
  /** The agent that first filed it. */
  agentId: string;
  taskId?: string;
  /** Every agent that filed it, first one first. */
  filers: string[];
  key: string;
  type: ResourceRequestType;
  title: string;
  why: string;
  provide: string;
  dropPath?: string;
  action?: string;
  workaround: string;
  triedAlready?: string;
  urgency: ResourceRequestUrgency;
  unblocks: string[];
  satisfiedWhen: SatisfiedCheck[];
  commands: string[];
  refiles: number;
  status: ResourceRequestStatus;
  resolvedAt?: string;
  via?: ResourceRequestResolvedEvent["via"];
  detail?: string;
  note?: string;
  requeued?: string[];
}

/** What an agent sends; `validateRequest` checks it. */
export interface RequestInput {
  type: string;
  title: string;
  why: string;
  provide: string;
  dropPath?: string;
  action?: string;
  workaround: string;
  triedAlready: string;
  urgency?: string;
  unblocks?: readonly string[];
  satisfiedWhen?: readonly { fileExists?: string; envVar?: string; command?: string }[];
  key?: string;
}

/** A refused request or human action; `message` is shown to the agent or the user. */
export class RequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RequestError";
  }
}

/**
 * Text that looks like a credential value rather than a description of one: cloud access keys,
 * private keys, provider tokens, or `SECRET=value` assignments. Requests and notes are logged, so
 * these are refused.
 */
const SECRET_PATTERNS: RegExp[] = [
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{20,}/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\b[A-Z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|ACCESS_KEY)[A-Z0-9_]*\s*=\s*["']?(?=[^\s"']*\d)(?=[^\s"']*[A-Za-z])[^\s"'<>{}$]{12,}/,
];

export function looksSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

const oneLine = (text: string | undefined): string => (text ?? "").replace(/\s+/g, " ").trim();
const normalTitle = (title: string): string => title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function field(name: string, value: string | undefined, max: number, required: boolean): string | undefined {
  const text = (value ?? "").trim();
  if (!text) {
    if (required) throw new RequestError(`${name} is required`);
    return undefined;
  }
  if (text.length > max) throw new RequestError(`${name} is longer than ${max} characters; keep it short`);
  if (looksSecret(text)) throw new RequestError(`${name} looks like it contains a secret value. A request says where a secret goes, never the secret itself.`);
  return text;
}

/** A validated request before paths are resolved against the run's environment and secrets directory. */
export interface RequestDraft {
  type: ResourceRequestType;
  title: string;
  why: string;
  provide: string;
  dropPath?: string;
  action?: string;
  workaround: string;
  triedAlready: string;
  urgency: ResourceRequestUrgency;
  unblocks: string[];
  satisfiedWhen: SatisfiedCheck[];
  key?: string;
}

export function validateRequest(input: RequestInput): RequestDraft {
  const type = RESOURCE_REQUEST_TYPES.find((item) => item === input.type);
  if (!type) throw new RequestError(`type must be one of ${RESOURCE_REQUEST_TYPES.join(", ")}`);
  const urgency = input.urgency === undefined ? "normal" : RESOURCE_REQUEST_URGENCY.find((item) => item === input.urgency);
  if (!urgency) throw new RequestError(`urgency must be one of ${RESOURCE_REQUEST_URGENCY.join(", ")}`);
  const title = field("title", oneLine(input.title), MAX_REQUEST_TITLE_CHARS, true)!;
  const why = field("why", input.why, MAX_REQUEST_TEXT_CHARS, true)!;
  const provide = field("provide", input.provide, MAX_REQUEST_FIELD_CHARS, true)!;
  const workaround = field("workaround", input.workaround, MAX_REQUEST_FIELD_CHARS, true)!;
  const triedAlready = field("triedAlready", input.triedAlready, MAX_REQUEST_FIELD_CHARS, false);
  if (!triedAlready) {
    throw new RequestError(
      "triedAlready is required: say which open routes you tried first (public mirrors, open-access copies, alternative datasets, building the tool yourself) and why they fall short. File a request only for what the run cannot get itself: credentials in the human's name, money, signed agreements or applications, physical-world actions.",
    );
  }
  const dropPath = field("dropPath", input.dropPath, MAX_REQUEST_CHECK_CHARS, false);
  const action = field("action", input.action, MAX_REQUEST_FIELD_CHARS, false);
  if (!dropPath && !action) throw new RequestError("say how to provide it: dropPath (where a file or secret goes) or action (what the human should do)");
  const unblocks = [...new Set((input.unblocks ?? []).map((id) => id.trim()).filter(Boolean))];
  if (unblocks.length > MAX_REQUEST_UNBLOCKS) throw new RequestError(`at most ${MAX_REQUEST_UNBLOCKS} task ids in unblocks`);
  const checks = input.satisfiedWhen ?? [];
  if (checks.length > MAX_REQUEST_CHECKS) throw new RequestError(`at most ${MAX_REQUEST_CHECKS} satisfiedWhen checks`);
  const satisfiedWhen = checks.map((check, index): SatisfiedCheck => {
    const set = (["fileExists", "envVar", "command"] as const).filter((name) => typeof check[name] === "string" && check[name]!.trim());
    if (set.length !== 1) throw new RequestError(`satisfiedWhen[${index}] needs exactly one of fileExists, envVar, command`);
    const name = set[0]!;
    const value = field(`satisfiedWhen[${index}].${name}`, check[name], MAX_REQUEST_CHECK_CHARS, true)!;
    if (name === "envVar" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) throw new RequestError(`satisfiedWhen[${index}].envVar must be a variable name, not a value`);
    return name === "fileExists" ? { fileExists: value } : name === "envVar" ? { envVar: value } : { command: value };
  });
  const key = field("key", input.key, MAX_REQUEST_KEY_CHARS, false);
  return { type, title, why, provide, ...(dropPath ? { dropPath } : {}), ...(action ? { action } : {}), workaround, triedAlready, urgency, unblocks, satisfiedWhen, ...(key ? { key } : {}) };
}

/** `$NAME` and `${NAME}` from `env`; an unknown variable is an error, so a path never silently loses a part. */
export function expandVars(text: string, env: Readonly<Record<string, string | undefined>>): string {
  return text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_match, braced: string | undefined, bare: string | undefined) => {
    const name = (braced ?? bare)!;
    const value = env[name];
    if (value === undefined || value === "") throw new RequestError(`$${name} is not set in the run's environment`);
    return value;
  });
}

/** The request's identity for refilings: its key, else its drop path, else its type and title. */
export function requestKey(draft: Pick<RequestDraft, "key" | "dropPath" | "type" | "title">): string {
  return draft.key ?? (draft.dropPath ? `drop:${draft.dropPath}` : `${draft.type}:${normalTitle(draft.title)}`);
}

/** The request `draft` repeats: same key, same drop path, or same type and title. Open ones first. */
export function matchingRequest(requests: readonly ResourceRequest[], draft: RequestDraft & { key: string }): ResourceRequest | undefined {
  const same = (request: ResourceRequest): boolean =>
    request.key === draft.key || (draft.dropPath !== undefined && request.dropPath === draft.dropPath) || (request.type === draft.type && normalTitle(request.title) === normalTitle(draft.title));
  return requests.find((request) => request.status === "open" && same(request)) ?? [...requests].reverse().find((request) => request.status === "declined" && same(request));
}

/** The id the next request gets: one more than the highest so far. */
export function nextRequestId(requests: readonly ResourceRequest[]): string {
  let highest = 0;
  for (const request of requests) highest = Math.max(highest, Number(request.id.slice(1)) || 0);
  return `r${highest + 1}`;
}

const SAFE_WORD = /^[\w@%+=:,./~-]+$/;

/** Single-quotes `text` for sh unless it is safe as is. */
export function shellQuote(text: string): string {
  return SAFE_WORD.test(text) ? text : `'${text.replace(/'/g, `'\\''`)}'`;
}

/**
 * The commands that fulfill a request, ready to copy: on this machine (`cli`), and through `ssh` from
 * the human's own machine when configured. A file goes in with `--from-file` here, or on stdin over ssh
 * (nothing echoed, nothing in shell history but the local path).
 */
export function requestCommands(id: string, options: { cli: string; ssh?: string; repo: string; dropPath?: string }): string[] {
  const repo = shellQuote(options.repo);
  const remote = options.ssh && !options.repo.includes("'") ? options.ssh : undefined;
  if (options.dropPath) {
    return [
      `${options.cli} request fulfill ${id} --from-file <file> --repo ${repo}`,
      ...(remote ? [`${remote} '${options.cli} request fulfill ${id} --stdin --repo ${repo}' < <file>`] : []),
    ];
  }
  return [
    `${options.cli} request fulfill ${id} --note "<what you did>" --repo ${repo}`,
    ...(remote ? [`${remote} '${options.cli} request fulfill ${id} --note "<what you did>" --repo ${repo}'`] : []),
  ];
}

export function applyResourceRequestEvent(requests: ResourceRequest[], event: ResourceRequestFiledEvent | ResourceRequestResolvedEvent): void {
  const existing = requests.find((request) => request.id === event.requestId);
  if (event.type === "resource_request_filed") {
    const fields = {
      key: event.key,
      type: event.requestType,
      title: event.title,
      why: event.why,
      provide: event.provide,
      workaround: event.workaround,
      ...(event.triedAlready ? { triedAlready: event.triedAlready } : {}),
      urgency: event.urgency,
      unblocks: event.unblocks ?? [],
      satisfiedWhen: event.satisfiedWhen ?? [],
      commands: event.commands ?? [],
    };
    if (existing) {
      if (existing.status !== "open") return;
      Object.assign(existing, fields, { updatedAt: event.ts, refiles: existing.refiles + 1 });
      existing.dropPath = event.dropPath;
      existing.action = event.action;
      if (!existing.filers.includes(event.agentId)) existing.filers.push(event.agentId);
      return;
    }
    requests.push({
      id: event.requestId,
      seq: event.seq,
      ts: event.ts,
      updatedAt: event.ts,
      agentId: event.agentId,
      ...(event.taskId ? { taskId: event.taskId } : {}),
      filers: [event.agentId],
      ...fields,
      ...(event.dropPath ? { dropPath: event.dropPath } : {}),
      ...(event.action ? { action: event.action } : {}),
      refiles: 0,
      status: "open",
    });
    return;
  }
  if (!existing || existing.status !== "open") return;
  existing.status = event.outcome;
  existing.resolvedAt = event.ts;
  existing.via = event.via;
  if (event.detail) existing.detail = event.detail;
  if (event.note) existing.note = event.note;
  if (event.requeued?.length) existing.requeued = event.requeued;
}

export function openRequests(requests: readonly ResourceRequest[]): ResourceRequest[] {
  return requests.filter((request) => request.status === "open");
}

const STATUS_LABEL: Record<ResourceRequestStatus, string> = { open: "OPEN", satisfied: "satisfied", fulfilled: "fulfilled", declined: "declined", withdrawn: "withdrawn" };

export function describeCheck(check: SatisfiedCheck): string {
  if ("fileExists" in check) return `file exists: ${check.fileExists}`;
  if ("envVar" in check) return `$${check.envVar} is set`;
  return `command exits 0: ${check.command}`;
}

/** `octoswarm requests`: open ones first, then the rest newest first. `pending`: human actions not recorded yet, by request id. */
export function formatRequests(requests: readonly ResourceRequest[], options: { runId: string; openOnly?: boolean; pending?: ReadonlyMap<string, string> }): string {
  const pending = options.pending ?? new Map<string, string>();
  const open = requests.filter((request) => request.status === "open");
  const shown = [...open, ...(options.openOnly ? [] : requests.filter((request) => request.status !== "open").reverse())];
  if (shown.length === 0) return requests.length > 0 ? `No open resource requests in run ${options.runId}.\n` : `No resource requests in run ${options.runId}.\n`;
  const lines = [`${requests.length} resource request${requests.length === 1 ? "" : "s"} in run ${options.runId}, ${open.length} open:`, ""];
  for (const request of shown) {
    const waiting = pending.get(request.id);
    const status = waiting ? `${waiting} (recorded when the orchestrator next checks)` : STATUS_LABEL[request.status];
    lines.push(`${request.id}  [${status}]  ${request.type}, ${request.urgency}  ${request.title}`);
    lines.push(`    filed ${request.ts.slice(0, 16).replace("T", " ")}Z by ${request.agentId}${request.taskId ? ` (task ${request.taskId})` : ""}${request.refiles > 0 ? `, refiled ${request.refiles}x` : ""}`);
    if (request.status !== "open") {
      lines.push(`    ${request.status} ${request.resolvedAt?.slice(0, 16).replace("T", " ")}Z via ${request.via}${request.detail ? `: ${request.detail}` : ""}${request.note ? ` (note: ${request.note})` : ""}`);
      lines.push("");
      continue;
    }
    for (const [label, text] of [
      ["why", request.why],
      ["provide", request.provide],
      ["drop at", request.dropPath],
      ["action", request.action],
      ["workaround", request.workaround],
      ["tried", request.triedAlready],
    ] as const) {
      if (!text) continue;
      const [first, ...rest] = text.split("\n");
      lines.push(`    ${`${label}:`.padEnd(12)}${first}`);
      for (const line of rest) lines.push(`                ${line}`);
    }
    if (request.unblocks.length > 0) lines.push(`    unblocks:   ${request.unblocks.join(", ")}`);
    if (request.satisfiedWhen.length > 0) lines.push(`    done when:  ${request.satisfiedWhen.map(describeCheck).join("; or ")}`);
    for (const command of request.commands) lines.push(`    $ ${command}`);
    lines.push("");
  }
  if (open.length > 0) lines.push(`Decline: octoswarm request decline <id> --note "<why>"`);
  return `${lines.join("\n").trimEnd()}\n`;
}

/** The Inbox notice for a new request: what, why, how, and the command. */
export function requestNotice(request: Pick<ResourceRequest, "id" | "type" | "title" | "why" | "provide" | "dropPath" | "action" | "workaround" | "triedAlready" | "unblocks" | "commands">): { title: string; body: string } {
  const lines = [
    request.why,
    "",
    `**Provide:** ${request.provide}`,
    ...(request.dropPath ? [`**Drop path:** \`${request.dropPath}\``] : []),
    ...(request.action ? [`**Action:** ${request.action}`] : []),
    `**Meanwhile:** ${request.workaround}`,
    ...(request.triedAlready ? [`**Tried already:** ${request.triedAlready}`] : []),
    ...(request.unblocks.length > 0 ? [`**Unblocks:** ${request.unblocks.join(", ")}`] : []),
    "",
    "Fulfill it with:",
    "",
    "```sh",
    ...request.commands,
    "```",
  ];
  return { title: `Request ${request.id} (${request.type.replace("_", " ")}): ${request.title}`.slice(0, MAX_REQUEST_TITLE_CHARS), body: lines.join("\n").slice(0, MAX_REQUEST_TEXT_CHARS) };
}
