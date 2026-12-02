/**
 * The orchestrator's side of agents' messages to the human (`createHumanApi`), and the human's acks.
 *
 * Acks: Only the orchestrator writes a run's event log, so the CLI
 * and the dashboard drop each ack as `<run>/inbox/human-ack-<id>.json` (written atomically); the
 * running orchestrator records it as one `human_message_acked` event and removes the file, or a
 * later `octoswarm resume` does. Readers count acks still in the inbox as read already, so a
 * stopped run's inbox reads right too.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HUMAN_ACK_PREFIX, inboxDir } from "../answers/inbox.js";
import type { HumanNotifyConfig } from "../config/config.js";
import type { EventSink } from "../coordination/coordinator.js";
import type { HumanApi } from "../coordination/human-api.js";
import { runNotifyHook } from "../orchestrator/notify.js";
import { readEvents } from "../events/log.js";
import { logger } from "../log.js";
import { writeFileAtomic } from "../state/durable.js";
import { foldEvents, runTitleOf, type RunState } from "../state/run-state.js";
import { readManifest, runIsLive, runPaths } from "../state/run-store.js";
import { HumanMessageError, duplicateOf, nextHumanMessageId, postedInLastHour, unreadHumanMessages, validateHumanPost, type HumanPost } from "./messages.js";

export { HUMAN_ACK_PREFIX };

/**
 * `message_human` for one run: a repeat of the caller's earlier message is not recorded again,
 * `maxPerHour` caps the run's messages per hour (0: no cap), and the configured command or webhook
 * runs for each recorded message. `state` must be the state `log`'s events fold into.
 */
export function createHumanApi(options: { state: RunState; log: EventSink; config: HumanNotifyConfig; now?: () => number }): HumanApi {
  const { state, log, config } = options;
  const now = options.now ?? Date.now;
  return {
    post: (callerId, request) => {
      const post = validateHumanPost(request);
      if (post.supersedes && !state.humanMessages.some((message) => message.id === post.supersedes)) throw new HumanMessageError(`No message ${post.supersedes} in this run to replace`);
      const duplicate = duplicateOf(state.humanMessages, callerId, post);
      if (duplicate) return { messageId: duplicate.id, duplicate: true };
      if (config.maxPerHour > 0 && postedInLastHour(state.humanMessages, now()) >= config.maxPerHour) {
        throw new HumanMessageError(`The run already sent the human ${config.maxPerHour} messages in the last hour (notify.human.maxPerHour). Fold this into a later message or your handoff.`);
      }
      return { messageId: recordHumanMessage({ state, log, config }, callerId, post) };
    },
  };
}

/**
 * Appends one `human_message_posted` for `callerId` and runs the configured command or webhook. No
 * validation, dedupe or rate limit: `message_human` applies those first, and Octoswarm's own notices
 * (a new resource request) skip them. Returns the message id.
 */
export function recordHumanMessage(options: { state: RunState; log: EventSink; config: HumanNotifyConfig }, callerId: string, post: HumanPost & { requestId?: string }): string {
  const { state, log, config } = options;
  const taskId = state.agents[callerId]?.taskId;
  const messageId = nextHumanMessageId(state.humanMessages);
  const event = log.append({ type: "human_message_posted", messageId, agentId: callerId, ...(taskId ? { taskId } : {}), ...post });
  logger.info("An agent sent the human a message", { id: messageId, agent: callerId, kind: post.kind });
  if (config.command || config.webhook) {
    const { type: _type, seq: _seq, ...message } = event;
    runNotifyHook(
      config,
      JSON.stringify({ runId: state.runId, runTitle: runTitleOf(state), ...message }),
      { OCTOSWARM_MESSAGE_ID: messageId, OCTOSWARM_MESSAGE_KIND: post.kind, OCTOSWARM_MESSAGE_IMPORTANCE: post.importance, OCTOSWARM_MESSAGE_TITLE: post.title, OCTOSWARM_RUN_ID: state.runId },
      "Human notify",
    );
  }
  return messageId;
}

export interface HumanAckRequest {
  kind: "human-ack";
  ackId: string;
  messageIds: string[];
  submittedAt: string;
  source: "cli" | "ui";
}

function newAckId(): string {
  return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`;
}

/** Message ids acked in the inbox and not recorded yet. */
export function pendingHumanAcks(runDir: string): Set<string> {
  return new Set(readHumanAcks(runDir).flatMap((request) => request.messageIds));
}

/**
 * Marks messages read: `ids` are message ids (`h3`), or `"all"` for every unread one. Returns the
 * ack, or undefined when nothing was unread. `live`: a running orchestrator records it now.
 */
export function submitHumanAck(runDir: string, ids: readonly string[] | "all", source: "cli" | "ui"): { request?: HumanAckRequest; live: boolean } {
  const paths = runPaths(runDir);
  const events = readEvents(paths.events);
  if (events.length === 0) throw new HumanMessageError(`No run found in ${runDir}`);
  if (existsSync(paths.manifest) && readManifest(paths).simulated === true) throw new HumanMessageError("This is a simulated demo run; its messages cannot be marked read.");
  const state = foldEvents(events);
  const pending = pendingHumanAcks(runDir);
  const unread = new Set(unreadHumanMessages(state.humanMessages, pending).map((message) => message.id));
  let messageIds: string[];
  if (ids === "all") messageIds = [...unread];
  else {
    const unknown = ids.filter((id) => !state.humanMessages.some((message) => message.id === id));
    if (unknown.length > 0) throw new HumanMessageError(`No message ${unknown.join(", ")} in run ${state.runId}. List them with: octoswarm inbox`);
    messageIds = [...new Set(ids)].filter((id) => unread.has(id));
  }
  const live = runIsLive(paths);
  if (messageIds.length === 0) return { live };
  const request: HumanAckRequest = { kind: "human-ack", ackId: newAckId(), messageIds, submittedAt: new Date().toISOString(), source };
  mkdirSync(inboxDir(runDir), { recursive: true });
  writeFileAtomic(join(inboxDir(runDir), `${HUMAN_ACK_PREFIX}${request.ackId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return { request, live };
}

const warned = new Set<string>();

/** Acks waiting to be recorded, oldest first. */
export function readHumanAcks(runDir: string): HumanAckRequest[] {
  const dir = inboxDir(runDir);
  if (!existsSync(dir)) return [];
  const requests: HumanAckRequest[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith(HUMAN_ACK_PREFIX) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const request = JSON.parse(readFileSync(path, "utf8")) as HumanAckRequest;
      if (request.kind === "human-ack" && `${HUMAN_ACK_PREFIX}${request.ackId}.json` === name && Array.isArray(request.messageIds)) requests.push(request);
      else if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring a malformed ack in the inbox", { file: path });
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring an unreadable ack in the inbox", { file: path, error: error.message });
      }
    }
  }
  return requests;
}

/** The orchestrator's side: records each ack in the inbox once, then removes its file. */
export function recordHumanAcks(runDir: string, state: RunState, log: EventSink): number {
  let recorded = 0;
  for (const request of readHumanAcks(runDir)) {
    const ids = request.messageIds.filter((id) => state.humanMessages.some((message) => message.id === id && !message.readAt));
    if (ids.length > 0) {
      log.append({ type: "human_message_acked", ackId: request.ackId, messageIds: ids, source: request.source === "ui" ? "ui" : "cli" });
      recorded++;
    }
    rmSync(join(inboxDir(runDir), `${HUMAN_ACK_PREFIX}${request.ackId}.json`), { force: true });
  }
  return recorded;
}
