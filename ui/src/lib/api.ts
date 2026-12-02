import type { RunEvent, RunStatus } from "../../../src/events/types";
import type { AgentNode } from "../../../src/state/run-state";
import type { RunSnapshot } from "../../../src/state/snapshot";
import type { RunResult } from "../../../src/result/types";
import type { Overview, ProjectDetail } from "../../../src/projects/types";

export type { RunResult };

let scope = "/api";

/** Run requests go to this project's runs; without a project, to the single-repository tracker's. */
export function setApiScope(projectId: string | undefined): void {
  scope = projectId ? `/api/projects/${encodeURIComponent(projectId)}` : "/api";
}

function runUrl(runId: string, resource: string, projectId?: string): string {
  const base = projectId ? `/api/projects/${encodeURIComponent(projectId)}` : scope;
  return `${base}/runs/${encodeURIComponent(runId)}/${resource}`;
}

async function getJson<T>(url: string, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error(`GET ${url} failed: ${response.status}`);
  return (await response.json()) as T;
}

declare global {
  interface Window {
    /** The first screen of the run in the address, requested by index.html before this code loaded. */
    __octoswarmFirst?: { url: string; response: Promise<RunSnapshot | null> };
  }
}

/**
 * The run's latest state, or with `at`/`seq` the state after that many events / after that event.
 * `lite` asks for the first screen only (marked `lite`; small runs get the whole snapshot).
 */
export async function fetchSnapshot(runId: string, position: { at?: number; seq?: number; lite?: boolean } = {}, projectId?: string, signal?: AbortSignal): Promise<RunSnapshot> {
  const query = position.seq !== undefined ? `?seq=${position.seq}` : position.at !== undefined ? `?at=${position.at}` : position.lite ? "?lite=1" : "";
  const url = `${runUrl(runId, "state", projectId)}${query}`;
  const first = window.__octoswarmFirst;
  if (first?.url === url) {
    window.__octoswarmFirst = undefined;
    const snapshot = await first.response;
    if (snapshot) return snapshot;
  }
  return getJson<RunSnapshot>(url, signal);
}

/** Events [from, to) with long text clipped (the server caps how many come back). */
export function fetchEventRange(runId: string, from: number, to: number, projectId?: string, signal?: AbortSignal): Promise<{ from: number; total: number; events: RunEvent[] }> {
  return getJson(`${runUrl(runId, "range", projectId)}?from=${from}&to=${to}`, signal);
}

/** One agent of the latest state with its full transcript and brief. */
export function fetchAgent(runId: string, agentId: string, signal?: AbortSignal): Promise<AgentNode> {
  return getJson<AgentNode>(runUrl(runId, `agents/${encodeURIComponent(agentId)}`), signal);
}

/** A stored artifact file: `original`, `thumb`, `playable` or `download`. `projectId` overrides the scope (split view). */
export function artifactUrl(runId: string, artifactId: string, variant: "original" | "thumb" | "playable" | "download", projectId?: string): string {
  const base = projectId ? `/api/projects/${encodeURIComponent(projectId)}` : scope;
  return `${base}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(artifactId)}/${variant}`;
}

export interface RunSummary {
  runId: string;
  dir: string;
  goal: string;
  title: string;
  summary: string;
  status: RunStatus;
  startedAt: string;
  endedAt?: string;
  agents: number;
  costUsd: number;
  simulated: boolean;
  statusInferred: boolean;
}

export interface ServerInfo {
  product: string;
  title: string;
  version: string;
  mode: "live" | "replay";
  /** Per-launch token for posting answers; only a live tracker has one. */
  token?: string;
  /** Started with `serve`: every project, with the projects overview as home. */
  projects?: boolean;
  /** `serve --allow-launch`: signed-in browsers can start, stop and resume runs and add tasks. */
  launch?: { enabled: boolean; signedIn: boolean };
}

export type AnswerAction = "requeue" | "cancel" | "note";

/** An answer in the run's inbox, not applied yet. */
export interface PendingAnswer {
  answerId: string;
  taskId?: string;
  questionRef?: string;
  text: string;
  /** The decision option picked, when the answer is one. */
  option?: string;
  action: AnswerAction;
  submittedAt: string;
}

export async function fetchPendingAnswers(runId: string): Promise<{ pending: PendingAnswer[]; live: boolean }> {
  const response = await fetch(runUrl(runId, "answers"));
  if (!response.ok) throw new Error(`GET answers failed: ${response.status}`);
  return (await response.json()) as { pending: PendingAnswer[]; live: boolean };
}

export async function postAnswer(runId: string, token: string, answer: { target: string; text: string; action: AnswerAction }): Promise<PendingAnswer & { live: boolean }> {
  const response = await fetch(runUrl(runId, "answers"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-octoswarm-token": token },
    body: JSON.stringify(answer),
  });
  const body = (await response.json()) as (PendingAnswer & { live: boolean }) | { error: string };
  if (!response.ok || "error" in body) throw new Error("error" in body ? body.error : `POST answer failed: ${response.status}`);
  return body;
}

/** A message to a running agent, put in the run's inbox. */
export interface PostedSteer {
  steerId: string;
  agentId: string;
  text: string;
  interrupt?: boolean;
  live: boolean;
}

export async function postSteer(runId: string, token: string, steer: { agentId: string; text: string; interrupt: boolean }): Promise<PostedSteer> {
  const response = await fetch(runUrl(runId, "steer"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-octoswarm-token": token },
    body: JSON.stringify(steer),
  });
  const body = (await response.json()) as PostedSteer | { error: string };
  if (!response.ok || "error" in body) throw new Error("error" in body ? body.error : `POST steer failed: ${response.status}`);
  return body;
}

/** Acks of agents' messages to the human still in the run's inbox (they count as read). */
export async function fetchHumanInbox(runId: string): Promise<{ pendingAcks: string[]; live: boolean }> {
  const response = await fetch(runUrl(runId, "inbox"));
  if (!response.ok) throw new Error(`GET inbox failed: ${response.status}`);
  return (await response.json()) as { pendingAcks: string[]; live: boolean };
}

export async function postHumanAck(runId: string, token: string, ids: readonly string[] | "all"): Promise<{ messageIds: string[]; live: boolean }> {
  const response = await fetch(runUrl(runId, "inbox"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-octoswarm-token": token },
    body: JSON.stringify({ ids }),
  });
  const body = (await response.json()) as { messageIds: string[]; live: boolean } | { error: string };
  if (!response.ok || "error" in body) throw new Error("error" in body ? body.error : `POST inbox failed: ${response.status}`);
  return body;
}

/** The human's fulfils and declines of resource requests still in the run's inbox. */
export async function fetchRequestActions(runId: string): Promise<{ pending: { requestId: string; action: "fulfill" | "decline" }[]; live: boolean }> {
  const response = await fetch(runUrl(runId, "requests"));
  if (!response.ok) throw new Error(`GET requests failed: ${response.status}`);
  return (await response.json()) as { pending: { requestId: string; action: "fulfill" | "decline" }[]; live: boolean };
}

/** Fulfils (with a note saying what was done) or declines a request. Files and secrets go through the CLI only. */
export async function postRequestAction(runId: string, token: string, input: { requestId: string; action: "fulfill" | "decline"; note: string }): Promise<{ live: boolean }> {
  const response = await fetch(runUrl(runId, "requests"), {
    method: "POST",
    headers: { "content-type": "application/json", "x-octoswarm-token": token },
    body: JSON.stringify(input),
  });
  const body = (await response.json()) as { live: boolean } | { error: string };
  if (!response.ok || "error" in body) throw new Error("error" in body ? body.error : `POST requests failed: ${response.status}`);
  return body;
}

let info: Promise<ServerInfo> | undefined;

/** The server's info, asked once per page. */
export function fetchInfo(): Promise<ServerInfo> {
  info ??= fetch("/api/info").then(async (response) => {
    if (!response.ok) throw new Error(`GET /api/info failed: ${response.status}`);
    return (await response.json()) as ServerInfo;
  });
  info.catch(() => (info = undefined));
  return info;
}

export async function fetchRuns(): Promise<RunSummary[]> {
  const response = await fetch(`${scope}/runs`);
  if (!response.ok) throw new Error(`GET ${scope}/runs failed: ${response.status}`);
  return (await response.json()) as RunSummary[];
}

export interface EventStreamHandlers {
  onEvents: (events: RunEvent[]) => void;
  onReady: () => void;
  onError: (message: string) => void;
}

/** Log lines are kept up to this many events back (see useLog's MAX_LINES). */
export const LOG_TAIL_EVENTS = 5_000;

/** The run's live event stream in the current scope; `agent` keeps that agent's (and its subagents') events. */
export function runEventsUrl(runId: string, agent?: string): string {
  return `${runUrl(runId, "events")}?follow=1&tail=${LOG_TAIL_EVENTS}${agent ? `&agent=${encodeURIComponent(agent)}` : ""}`;
}

/**
 * Subscribes to a run's event stream. History arrives in batches, then live events one by one.
 * When `follow` is false the server ends the stream after history, so the source is closed
 * on `ready` to stop EventSource from reconnecting. `after` skips events up to that seq (a
 * snapshot already has them). `projectId` reads that project's run regardless of the current
 * scope (split view).
 */
export function subscribeEvents(runId: string, follow: boolean, handlers: EventStreamHandlers, projectId?: string, after?: number): () => void {
  const source = new EventSource(`${runUrl(runId, "events", projectId)}?follow=${follow ? 1 : 0}${after ? `&after=${after}` : ""}`);
  source.addEventListener("history", (message) => handlers.onEvents(JSON.parse((message as MessageEvent<string>).data) as RunEvent[]));
  source.addEventListener("ready", () => {
    handlers.onReady();
    if (!follow) source.close();
  });
  source.onmessage = (message) => handlers.onEvents([JSON.parse(message.data) as RunEvent]);
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED) handlers.onError("Event stream closed");
  };
  return () => source.close();
}

export async function fetchResult(runId: string): Promise<RunResult> {
  const response = await fetch(runUrl(runId, "result"));
  if (!response.ok) throw new Error(`GET result failed: ${response.status}`);
  return (await response.json()) as RunResult;
}

export async function fetchProject(projectId: string): Promise<ProjectDetail> {
  const response = await fetch(`/api/projects/${encodeURIComponent(projectId)}`);
  if (!response.ok) throw new Error(response.status === 404 ? "Project not found" : `GET project failed: ${response.status}`);
  return (await response.json()) as ProjectDetail;
}

/** Every project, pushed again whenever any of them changes. EventSource reconnects on its own. */
export function subscribeOverview(onOverview: (overview: Overview) => void, onError: (message: string | undefined) => void): () => void {
  const source = new EventSource("/api/projects/stream");
  source.addEventListener("overview", (message) => {
    onError(undefined);
    onOverview(JSON.parse((message as MessageEvent<string>).data) as Overview);
  });
  source.onerror = () => onError("Reconnecting\u2026");
  return () => source.close();
}
