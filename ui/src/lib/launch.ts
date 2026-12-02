import { useEffect, useState } from "react";
import { fetchInfo } from "./api";

/** Whether this dashboard can start runs (serve --allow-launch) and whether this browser is signed in. */
export interface LaunchState {
  enabled: boolean;
  signedIn: boolean;
}

let current: LaunchState = { enabled: false, signedIn: false };
const listeners = new Set<(state: LaunchState) => void>();

function publish(next: LaunchState): void {
  current = next;
  for (const listener of listeners) listener(next);
}

export async function refreshLaunch(): Promise<LaunchState> {
  const info = await fetchInfo();
  publish(info.launch ?? { enabled: false, signedIn: false });
  return current;
}

let loaded: Promise<LaunchState> | undefined;

export function useLaunch(): LaunchState {
  const [state, setState] = useState(current);
  useEffect(() => {
    listeners.add(setState);
    loaded ??= refreshLaunch().catch(() => current);
    void loaded.then(setState);
    return () => {
      listeners.delete(setState);
    };
  }, []);
  return state;
}

async function call<T>(method: "GET" | "POST", url: string, body?: unknown): Promise<T> {
  const response = await fetch(url, {
    method,
    credentials: "same-origin",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const parsed = (await response.json().catch(() => ({ error: `${method} ${url} failed: ${response.status}` }))) as T | { error: string };
  if (!response.ok || (typeof parsed === "object" && parsed !== null && "error" in parsed)) {
    const error = new Error(typeof parsed === "object" && parsed !== null && "error" in parsed ? String(parsed.error) : `${method} ${url} failed: ${response.status}`);
    if (response.status === 401) void refreshLaunch();
    throw error;
  }
  return parsed as T;
}

export async function signIn(token: string): Promise<void> {
  await call("POST", "/api/auth", { token });
  await refreshLaunch();
}

export async function signOut(): Promise<void> {
  await call("POST", "/api/auth/signout", {});
  await refreshLaunch();
}

export interface LaunchCandidate {
  path: string;
  name: string;
  hasRuns: boolean;
}

export interface ModelChoice {
  backend: string;
  installed: boolean;
  models: { model: string; verified: boolean }[];
}

export interface RepoInfo {
  repo: string;
  name: string;
  branch?: string;
  hasCommits: boolean;
  clean: boolean;
  config: {
    source?: string;
    planner?: string;
    workers: { model: string; description?: string }[];
    gates?: string[];
    completionGates?: string[];
  };
  suggested: { gates: string[]; completionGates: string[]; sources: string[] };
  models: ModelChoice[];
  goalFiles: string[];
}

export interface LaunchRequest {
  path: string;
  goal?: string;
  goalFile?: string;
  title?: string;
  planner?: string;
  workers?: { model: string; description?: string }[];
  gates: string[];
  completionGates: string[];
  overrides?: Record<string, unknown>;
}

export const fetchCandidates = (): Promise<LaunchCandidate[]> => call("GET", "/api/launch/projects");

export const fetchRepoInfo = (path: string): Promise<RepoInfo> => call("GET", `/api/launch/repo?path=${encodeURIComponent(path)}`);

export const fetchGoalFile = (path: string, file: string): Promise<{ file: string; text: string }> =>
  call("GET", `/api/launch/file?path=${encodeURIComponent(path)}&file=${encodeURIComponent(file)}`);

export const startRun = (request: LaunchRequest): Promise<{ launchId: string; projectId?: string; runId: string; repo: string }> => call("POST", "/api/launch", request);

function runActionUrl(projectId: string, runId: string, action: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/runs/${encodeURIComponent(runId)}/${action}`;
}

export const stopRun = (projectId: string, runId: string, immediate: boolean): Promise<{ stopping: boolean; via: string }> =>
  call("POST", runActionUrl(projectId, runId, "stop"), { immediate });

export const resumeRun = (projectId: string, runId: string): Promise<{ launchId: string; live: boolean }> => call("POST", runActionUrl(projectId, runId, "resume"), {});

export interface TaskRequestInput {
  title: string;
  description: string;
  model?: string;
  priority?: "high";
  mode: "planner" | "direct";
}

export const addTask = (projectId: string, runId: string, task: TaskRequestInput): Promise<{ steerId: string; live: boolean }> => call("POST", runActionUrl(projectId, runId, "tasks"), task);
