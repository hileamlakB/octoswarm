/**
 * The human's side of resource requests: fulfilling (optionally installing a secret file at the drop
 * path) and declining.
 *
 * Only the orchestrator writes a run's event log, so the CLI and the dashboard drop each action as
 * `<run>/inbox/request-action-<id>.json` (written atomically); the running orchestrator records it as
 * one `resource_request_resolved` event and removes the file, or a later `octoswarm resume` does.
 * Readers show an action still in the inbox as pending. A secret is written straight to the drop path
 * (mode 600, owned by the run's user) and never enters the action, the log or the output.
 */
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { REQUEST_ACTION_PREFIX, inboxDir } from "../answers/inbox.js";
import { readEvents } from "../events/log.js";
import { logger } from "../log.js";
import { writeFileAtomic } from "../state/durable.js";
import { foldEvents } from "../state/run-state.js";
import { readManifest, runIsLive, runPaths } from "../state/run-store.js";
import { isInside, resolveDropPath } from "./checks.js";
import { RequestError, looksSecret, type ResourceRequest } from "./requests.js";

export { REQUEST_ACTION_PREFIX };
/** Notes are logged and shown; keep them short. */
export const MAX_REQUEST_NOTE_CHARS = 2_000;
/** The largest file `request fulfill` installs. */
export const MAX_SECRET_BYTES = 1024 * 1024;

export type RequestActionKind = "fulfill" | "decline";

export interface RequestAction {
  kind: "request-action";
  actionId: string;
  requestId: string;
  action: RequestActionKind;
  note?: string;
  /** What was installed: the path and the size, never the content. */
  installed?: string;
  submittedAt: string;
  source: "cli" | "ui";
}

function newActionId(): string {
  return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`;
}

function checkNote(note: string | undefined): string | undefined {
  const text = note?.trim();
  if (!text) return undefined;
  if (text.length > MAX_REQUEST_NOTE_CHARS) throw new RequestError(`The note is longer than ${MAX_REQUEST_NOTE_CHARS} characters.`);
  if (looksSecret(text)) throw new RequestError("The note looks like it contains a secret. Notes are logged; install secrets with --from-file or --stdin instead.");
  return text;
}

/** The run's requests and the actions still in its inbox. Refuses demo runs and unknown ids. */
export function requestFor(runDir: string, requestId: string): { request: ResourceRequest; runId: string } {
  const paths = runPaths(runDir);
  const events = readEvents(paths.events);
  if (events.length === 0) throw new RequestError(`No run found in ${runDir}`);
  if (existsSync(paths.manifest) && readManifest(paths).simulated === true) throw new RequestError("This is a simulated demo run; its requests cannot be changed.");
  const state = foldEvents(events);
  const request = state.resourceRequests.find((item) => item.id === requestId);
  if (!request) throw new RequestError(`No request ${requestId} in run ${state.runId}. List them with: octoswarm requests`);
  return { request, runId: state.runId };
}

/** What `submitRequestAction` checks, so a caller can check before it installs a file. */
export function checkRequestAction(runDir: string, input: { requestId: string; action: RequestActionKind; note?: string; force?: boolean }): { request: ResourceRequest; note?: string } {
  const { request } = requestFor(runDir, input.requestId);
  const note = checkNote(input.note);
  if (input.action === "decline" && !note) throw new RequestError("Say why with a note: the planner reads it and goes on with the workaround.");
  const pending = pendingRequestActions(runDir).get(request.id);
  if (pending && !input.force) throw new RequestError(`${request.id} already has a ${pending.action} waiting to be recorded.`);
  if (request.status !== "open" && !(input.force && input.action === "fulfill")) throw new RequestError(`${request.id} is already ${request.status}${request.detail ? ` (${request.detail})` : ""}; --force replaces its file.`);
  return { request, ...(note ? { note } : {}) };
}

/**
 * Records the human's fulfil or decline of an open request (or, with `force`, a fulfil of a settled
 * one, e.g. new keys). A decline needs a note. `installed` describes a file `installSecret` wrote.
 */
export function submitRequestAction(
  runDir: string,
  input: { requestId: string; action: RequestActionKind; note?: string; installed?: string; force?: boolean },
  source: "cli" | "ui",
): { action: RequestAction; live: boolean } {
  const { request, note } = checkRequestAction(runDir, input);
  const action: RequestAction = {
    kind: "request-action",
    actionId: newActionId(),
    requestId: request.id,
    action: input.action,
    ...(note ? { note } : {}),
    ...(input.installed ? { installed: input.installed } : {}),
    submittedAt: new Date().toISOString(),
    source,
  };
  mkdirSync(inboxDir(runDir), { recursive: true });
  writeFileAtomic(join(inboxDir(runDir), `${REQUEST_ACTION_PREFIX}${action.actionId}.json`), `${JSON.stringify(action, null, 2)}\n`);
  return { action, live: runIsLive(runPaths(runDir)) };
}

const warned = new Set<string>();

/** Actions waiting to be recorded, oldest first. */
export function readRequestActions(runDir: string): RequestAction[] {
  const dir = inboxDir(runDir);
  if (!existsSync(dir)) return [];
  const actions: RequestAction[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith(REQUEST_ACTION_PREFIX) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const action = JSON.parse(readFileSync(path, "utf8")) as RequestAction;
      if (action.kind === "request-action" && `${REQUEST_ACTION_PREFIX}${action.actionId}.json` === name && typeof action.requestId === "string" && (action.action === "fulfill" || action.action === "decline")) actions.push(action);
      else if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring a malformed request action in the inbox", { file: path });
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring an unreadable request action in the inbox", { file: path, error: error.message });
      }
    }
  }
  return actions;
}

/** The latest action waiting per request id. */
export function pendingRequestActions(runDir: string): Map<string, RequestAction> {
  return new Map(readRequestActions(runDir).map((action) => [action.requestId, action]));
}

export function removeRequestAction(runDir: string, action: RequestAction): void {
  rmSync(join(inboxDir(runDir), `${REQUEST_ACTION_PREFIX}${action.actionId}.json`), { force: true });
}

/** The owner of the run's event log: the user the orchestrator and its agents run as. */
export function runOwner(runDir: string): { uid: number; gid: number } {
  const stat = statSync(runPaths(runDir).events);
  return { uid: stat.uid, gid: stat.gid };
}

/**
 * Writes `content` to `target` inside `secretsDir`: mode 600, written to a temporary file in the same
 * directory and renamed over the target, so the file never exists with other permissions or half
 * written. Refuses a target outside the secrets directory (also through symlinks) or a symlink
 * target. Run as root, the file goes to `owner`; otherwise the caller must be `owner`.
 */
export function installSecret(target: string, content: Buffer, options: { secretsDir: string; owner: { uid: number; gid: number } }): { path: string; bytes: number } {
  if (content.length === 0) throw new RequestError("Nothing to install: the input is empty.");
  if (content.length > MAX_SECRET_BYTES) throw new RequestError(`The input is larger than ${MAX_SECRET_BYTES} bytes.`);
  const path = resolveDropPath(target, options.secretsDir);
  const uid = process.getuid?.();
  const root = uid === 0;
  if (uid !== undefined && !root && uid !== options.owner.uid) throw new RequestError(`Run this as the run's user (uid ${options.owner.uid}), e.g. with sudo -u, so the agents can read the file.`);
  if (!existsSync(options.secretsDir)) {
    mkdirSync(options.secretsDir, { recursive: true, mode: 0o700 });
    if (root) chownSync(options.secretsDir, options.owner.uid, options.owner.gid);
  }
  const realDir = realpathSync(options.secretsDir);
  let ancestor = dirname(path);
  while (!existsSync(ancestor)) ancestor = dirname(ancestor);
  const realAncestor = realpathSync(ancestor);
  if (realAncestor !== realDir && !isInside(realDir, realAncestor)) throw new RequestError(`${path} resolves outside the secrets directory ${options.secretsDir}`);
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(path);
  } catch {
    existing = undefined;
  }
  if (existing && !existing.isFile()) throw new RequestError(`${path} exists and is not a regular file; refusing to replace it`);
  if (!existsSync(dirname(path))) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (root) chownSync(dirname(path), options.owner.uid, options.owner.gid);
  }
  const temp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    let written = 0;
    while (written < content.length) written += writeSync(fd, content, written);
    fsyncSync(fd);
  } catch (error) {
    closeSync(fd);
    rmSync(temp, { force: true });
    throw error;
  }
  closeSync(fd);
  try {
    chmodSync(temp, 0o600);
    if (root) chownSync(temp, options.owner.uid, options.owner.gid);
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  return { path, bytes: content.length };
}
