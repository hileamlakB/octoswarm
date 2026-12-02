/**
 * Messages from the user to a running agent ("steering").
 *
 * Like answers, steer messages never go to the event log directly: the CLI and the tracker drop
 * each one as `<run>/inbox/steer-<id>.json` (written atomically), and the orchestrator, the
 * single writer of the log, records it as one `user_steer` event and then removes the file. A
 * file whose id is already in the log was recorded before a crash and is only removed, so every
 * message is recorded exactly once.
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../events/log.js";
import { PLANNER_TARGET, type LaunchActor, type SteerSource, type TaskRequest } from "../events/types.js";
import { logger } from "../log.js";
import { writeFileAtomic } from "../state/durable.js";
import { foldEvents, requestableModels, type RunState, type SteerRecord } from "../state/run-state.js";
import { readManifest, runIsLive, runPaths } from "../state/run-store.js";
import { inboxDir, STEER_PREFIX } from "../answers/inbox.js";

export { STEER_PREFIX };
export const MAX_STEER_CHARS = 20_000;

export const MAX_TASK_TITLE_CHARS = 200;

export interface SteerRequest {
  kind: "steer";
  steerId: string;
  agentId: string;
  text: string;
  interrupt?: boolean;
  submittedAt: string;
  source: SteerSource;
  task?: TaskRequest;
  by?: LaunchActor;
}

export class SteerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SteerError";
  }
}

/**
 * Where a message to `agentId` goes: a planner agent's id means the planner, which reads feedback
 * in its next pass. Everything else is addressed as given.
 */
export function steerAddress(state: RunState, agentId: string): string {
  return agentId === PLANNER_TARGET || state.agents[agentId]?.role === "planner" ? PLANNER_TARGET : agentId;
}

/** Roles a user can message: workers and managed agents run long enough, and so do their subagents. The planner takes feedback any time. */
export function steerable(state: RunState, agentId: string): string | undefined {
  if (steerAddress(state, agentId) === PLANNER_TARGET) {
    return state.settings.solo ? "This is a solo run: it has no planner. Message its worker instead." : undefined;
  }
  const agent = state.agents[agentId];
  if (!agent) return `No agent "${agentId}" in run ${state.runId}. Agent ids are shown in the tracker's details panel and by \`octoswarm status\`.`;
  if (agent.role === "orchestrator") return `${agentId} is the orchestrator; message the planner (\`${PLANNER_TARGET}\`), a worker, a managed agent or a subagent.`;
  if (agent.status !== "running") return `${agentId} is not running (${agent.status}); messages go to running agents.`;
  return undefined;
}

export function validateSteer(state: RunState, agentId: string, text: string): void {
  if (!text.trim()) throw new SteerError("The message is empty.");
  if (text.length > MAX_STEER_CHARS) throw new SteerError(`The message is longer than ${MAX_STEER_CHARS} characters.`);
  const problem = steerable(state, agentId);
  if (problem) throw new SteerError(problem);
}

export function newSteerId(): string {
  return `${Date.now().toString(36).padStart(9, "0")}-${randomBytes(4).toString("hex")}`;
}

export { requestableModels };

/** Checks a task request against the run and returns it trimmed. */
export function validateTaskRequest(state: RunState, task: TaskRequest): TaskRequest {
  const title = task.title.replace(/\s+/g, " ").trim();
  const description = task.description.trim();
  if (!title) throw new SteerError("The task needs a title.");
  if (title.length > MAX_TASK_TITLE_CHARS) throw new SteerError(`The title is longer than ${MAX_TASK_TITLE_CHARS} characters.`);
  if (!description) throw new SteerError("The task needs a description.");
  if (task.mode !== "planner" && task.mode !== "direct") throw new SteerError('mode must be "planner" or "direct".');
  const model = task.model?.trim() || undefined;
  if (model) {
    if (!/^[a-z][a-z-]*:\S+$/.test(model)) throw new SteerError(`The model must be "backend:model", got ${JSON.stringify(model)}.`);
    const allowed = requestableModels(state);
    if (allowed.length > 0 && !allowed.includes(model)) throw new SteerError(`${model} is not one of this run's worker models: ${allowed.join(", ")}.`);
  }
  return { title, description, ...(model ? { model } : {}), ...(task.priority === "high" ? { priority: "high" } : {}), mode: task.mode };
}

/** The request as feedback text: what the Goal panel and the planner's trigger show. */
export function taskRequestText(task: TaskRequest): string {
  const details = [task.model ? `Preferred model: ${task.model}.` : "", task.priority === "high" ? "Priority: high." : "", task.mode === "direct" ? "Run it as written, now." : ""].filter(Boolean).join(" ");
  return `Add a task: ${task.title}\n\n${task.description}${details ? `\n\n${details}` : ""}`;
}

/** Validates a message and puts it in the run's inbox. `live`: a running orchestrator delivers it now. */
export function submitSteer(
  runDir: string,
  input: { agentId: string; text: string; interrupt?: boolean; source: SteerSource; task?: TaskRequest; by?: LaunchActor },
): { request: SteerRequest; live: boolean } {
  const paths = runPaths(runDir);
  const events = readEvents(paths.events);
  if (events.length === 0) throw new SteerError(`No run found in ${runDir}`);
  if (existsSync(paths.manifest) && readManifest(paths).simulated === true) throw new SteerError("This is a simulated demo run; it cannot take messages.");
  const state = foldEvents(events);
  const task = input.task ? validateTaskRequest(state, input.task) : undefined;
  if (task && input.agentId !== PLANNER_TARGET) throw new SteerError("Task requests go to the planner.");
  const text = task ? taskRequestText(task) : input.text;
  validateSteer(state, input.agentId, text);
  if (task && state.status === "completed") throw new SteerError("The run is complete; start a new run for more work.");
  if (task?.mode === "direct" && !runIsLive(paths)) throw new SteerError("The run is not running; resume it to run a task as-is, or send the task to the planner.");
  const request: SteerRequest = {
    kind: "steer",
    steerId: newSteerId(),
    agentId: steerAddress(state, input.agentId),
    text: text.trim(),
    ...(input.interrupt ? { interrupt: true } : {}),
    submittedAt: new Date().toISOString(),
    source: input.source,
    ...(task ? { task } : {}),
    ...(input.by ? { by: input.by } : {}),
  };
  mkdirSync(inboxDir(runDir), { recursive: true });
  writeFileAtomic(join(inboxDir(runDir), `${STEER_PREFIX}${request.steerId}.json`), `${JSON.stringify(request, null, 2)}\n`);
  return { request, live: runIsLive(paths) };
}

const warned = new Set<string>();

/** Steer messages waiting to be recorded, oldest first. */
export function readSteerInbox(runDir: string): SteerRequest[] {
  const dir = inboxDir(runDir);
  if (!existsSync(dir)) return [];
  const requests: SteerRequest[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith(STEER_PREFIX) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    try {
      const request = JSON.parse(readFileSync(path, "utf8")) as SteerRequest;
      if (request.kind === "steer" && `${STEER_PREFIX}${request.steerId}.json` === name && typeof request.agentId === "string" && typeof request.text === "string") requests.push(request);
      else if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring a malformed message in the inbox", { file: path });
      }
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      if (!warned.has(path)) {
        warned.add(path);
        logger.warn("Ignoring an unreadable message in the inbox", { file: path, error: error.message });
      }
    }
  }
  return requests;
}

export function removeSteerFromInbox(runDir: string, steerId: string): void {
  rmSync(join(inboxDir(runDir), `${STEER_PREFIX}${steerId}.json`), { force: true });
}

/** Waits until the orchestrator has recorded the message (and, when it can, delivered it). */
export async function waitForSteer(runDir: string, steerId: string, timeoutMs: number, until: "recorded" | "delivered" = "recorded"): Promise<SteerRecord | undefined> {
  const deadline = Date.now() + timeoutMs;
  const events = runPaths(runDir).events;
  while (true) {
    const steer = foldEvents(readEvents(events)).steers.find((item) => item.steerId === steerId);
    const done = steer && (until === "recorded" || steer.status !== "queued");
    if (done || Date.now() >= deadline) return steer;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
