/**
 * Delivers the user's messages to running agents.
 *
 * Every few hundred milliseconds the service records new messages from the run's inbox
 * (`user_steer`, the commit point), hands each to its agent and records how it got there
 * (`steer_delivered`). A worker or managed agent on Claude Code or Codex reads its mailbox through
 * a hook after each tool call; other backends that can continue a session, and `--interrupt`, stop
 * the turn and resume the session with the message. A backend that cannot gets the message when its
 * turn ends, in a new session that starts from the brief. A subagent's message goes to the subagent itself when its harness
 * reports which subagent a hook runs in (Claude Code), otherwise to its parent with a request to
 * forward it. A message the agent's attempt ends without reading goes into the brief of the task's
 * next attempt, or is dropped once nothing will continue the task.
 */
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { BackendSettings, RoleProfile } from "../config/config.js";
import { PLANNER_TARGET, type SteerMethod } from "../events/types.js";
import { logger } from "../log.js";
import type { AgentNode, SteerRecord } from "../state/run-state.js";
import { readSteerInbox, removeSteerFromInbox } from "../steering/inbox.js";
import { recordHumanAcks } from "../human/inbox.js";
import { MAIN_THREAD, SteerMailbox, steerRoot, wrapSteer, type SteerMail } from "../steering/mailbox.js";
import type { LiveSteerTarget, SteerChannel } from "../steering/live.js";
import type { RunContext } from "./context.js";
import { writeLateFeedback } from "./late-feedback.js";

const POLL_MS = 300;
/** Backends whose hooks run inside a subagent and say which one (`agent_id`). */
const SUBAGENT_HOOK_BACKENDS = new Set(["claude-code"]);
const HOOK_BACKENDS = new Set(["claude-code", "codex"]);
const SETTLED_TASK = new Set(["done", "failed", "cancelled"]);

/** Whether this backend takes messages mid-turn through its hooks. */
export function hookSteering(backend: string, settings: BackendSettings | undefined): boolean {
  return HOOK_BACKENDS.has(backend) && settings?.steering !== "interrupt";
}

interface LiveAgent {
  target: LiveSteerTarget;
  channel: SteerChannel;
  backend: string;
}

export class SteeringService {
  private readonly live = new Map<string, LiveAgent>();
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(private readonly context: RunContext) {}

  start(): void {
    this.recover();
    this.tick();
    this.timer = setInterval(() => this.tick(), POLL_MS);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.tick();
  }

  /** A worker or managed agent's link to the service, made before it starts. */
  channel(agentId: string, profile: RoleProfile, resumes: boolean): SteerChannel {
    const mailbox = new SteerMailbox(this.context.paths.dir, agentId);
    const hooks = hookSteering(profile.backend, this.context.config.backends[profile.backend]);
    const token = `osw-${randomBytes(6).toString("hex")}`;
    const service = this;
    return {
      token,
      mailbox,
      hooks,
      resumes,
      attach(target: LiveSteerTarget): () => void {
        service.live.set(agentId, { target, channel: this, backend: profile.backend });
        return () => {
          if (service.live.get(agentId)?.target === target) service.live.delete(agentId);
          service.collectDelivered(agentId, mailbox);
          // Nobody reads these any more: they stay queued for the task's next attempt or are dropped.
          mailbox.discard();
        };
      },
      claimed(mails: SteerMail[], method: "resume" | "interrupt", receiver: string): void {
        for (const mail of mails) service.delivered(mail.steerId, receiver, method);
      },
      subagentFinished(childId: string): void {
        service.rerouteFrom(agentId, childId);
      },
    };
  }

  /**
   * Messages for a task whose earlier attempt ended before reading them, for the new attempt's
   * brief. They count as delivered to `agentId` when it is spawned with the brief.
   */
  forBrief(taskId: string): { steerIds: string[]; render(token: string): string | undefined } {
    const { state } = this.context;
    const steers = state.steers.filter((steer) => steer.status === "queued" && this.rootOf(steer.agentId)?.taskId === taskId && !this.live.has(this.rootOf(steer.agentId)?.id ?? ""));
    return {
      steerIds: steers.map((steer) => steer.steerId),
      render: (token) => {
        if (steers.length === 0) return undefined;
        const lines = steers.map((steer) => {
          const target = state.agents[steer.agentId];
          const forWhom = target && target.role === "subagent" ? ` (sent to the earlier attempt's subagent "${target.title}")` : "";
          return wrapSteer(steer.steerId, token, `${steer.text}${forWhom}`);
        });
        return `## Messages from the user\n\nThe user sent these while an earlier attempt of this task was running; it ended before reading them. Act on them.\n\n${lines.join("\n\n")}`;
      },
    };
  }

  /** The new attempt was spawned with these messages in its brief. */
  deliveredInBrief(steerIds: string[], agentId: string): void {
    for (const id of steerIds) this.delivered(id, agentId, "brief");
  }

  /**
   * The run is ending: messages that never reached an agent are dropped. Feedback to the planner
   * can stay queued for a resumed run's next planning pass.
   */
  finish(reason: string, options: { keepPlannerFeedback?: boolean } = {}): void {
    this.stop();
    for (const steer of this.context.state.steers) {
      if (steer.status !== "queued") continue;
      if (steer.agentId === PLANNER_TARGET && options.keepPlannerFeedback) continue;
      this.drop(steer.steerId, steer.agentId === PLANNER_TARGET ? reason.replace("the agent", "the planner") : reason);
    }
  }

  /** Delivers messages the planner sent (recorded with its plan), like the user's own. */
  dispatchQueued(steerIds: readonly string[]): void {
    for (const id of steerIds) {
      const steer = this.context.state.steers.find((item) => item.steerId === id);
      if (steer?.status === "queued") this.dispatch(steer);
    }
  }

  /** Drops feedback to the planner that no planning pass will read. */
  dropPlannerFeedback(reason: string): void {
    for (const steer of this.context.state.steers) if (steer.status === "queued" && steer.agentId === PLANNER_TARGET) this.drop(steer.steerId, reason);
  }

  /** Hook deliveries a crash kept out of the log, and stale mail of agents that are gone. */
  private recover(): void {
    const root = steerRoot(this.context.paths.dir);
    if (!existsSync(root)) return;
    for (const name of readdirSync(root, { withFileTypes: true })) {
      if (!name.isDirectory()) continue;
      const mailbox = new SteerMailbox(this.context.paths.dir, name.name);
      for (const mail of mailbox.delivered()) this.delivered(mail.steerId, mail.deliveredTo, mail.method);
      mailbox.discard();
    }
  }

  tick(): void {
    if (this.ticking) return;
    this.ticking = true;
    try {
      this.takeInbox();
      recordHumanAcks(this.context.paths.dir, this.context.state, this.context.log);
      for (const [agentId, agent] of this.live) this.collectDelivered(agentId, agent.channel.mailbox);
      this.settleOrphans();
    } catch (error) {
      logger.warn("Steering poll failed", { error: error instanceof Error ? error.message : String(error) });
    } finally {
      this.ticking = false;
    }
  }

  private takeInbox(): void {
    const { state, log, paths } = this.context;
    let forPlanner = false;
    for (const request of readSteerInbox(paths.dir)) {
      if (!state.steers.some((steer) => steer.steerId === request.steerId)) {
        if (request.agentId === PLANNER_TARGET) forPlanner = true;
        log.append({
          type: "user_steer",
          steerId: request.steerId,
          agentId: request.agentId,
          text: request.text,
          ...(request.interrupt ? { interrupt: true } : {}),
          source: request.source,
          submittedAt: request.submittedAt,
          ...(request.task ? { task: request.task } : {}),
          ...(request.by ? { by: request.by } : {}),
        });
      }
      removeSteerFromInbox(paths.dir, request.steerId);
      const steer = state.steers.find((item) => item.steerId === request.steerId);
      if (steer?.status === "queued") this.dispatch(steer);
    }
    if (forPlanner && this.context.planningPass) writeLateFeedback(this.context);
  }

  private collectDelivered(agentId: string, mailbox: SteerMailbox): void {
    for (const mail of mailbox.delivered()) this.delivered(mail.steerId, mail.deliveredTo || agentId, mail.method);
  }

  /** Queued messages whose agent is gone: kept for the task's next attempt, or dropped. */
  private settleOrphans(): void {
    const { state } = this.context;
    for (const steer of state.steers) {
      if (steer.status !== "queued" || steer.agentId === PLANNER_TARGET) continue;
      const root = this.rootOf(steer.agentId);
      if (root && this.live.has(root.id)) continue;
      const task = root?.taskId ? state.tasks[root.taskId] : undefined;
      if (!root || !task) this.drop(steer.steerId, "its agent is not part of a task");
      else if (SETTLED_TASK.has(task.status)) this.drop(steer.steerId, `its task ${task.status === "done" ? "finished" : task.status} before the agent read it`);
    }
  }

  private delivered(steerId: string, agentId: string, method: SteerMethod): void {
    const steer = this.context.state.steers.find((item) => item.steerId === steerId);
    if (!steer || steer.status !== "queued") return;
    this.context.log.append({ type: "steer_delivered", steerId, agentId, method });
  }

  private drop(steerId: string, reason: string): void {
    const steer = this.context.state.steers.find((item) => item.steerId === steerId);
    if (!steer || steer.status !== "queued") return;
    logger.info("A message to an agent was not delivered", { steer: steerId, agent: steer.agentId, reason });
    this.context.log.append({ type: "steer_dropped", steerId, reason });
  }

  /** The worker or managed agent whose process runs `agentId` (itself, or a subagent's root). */
  private rootOf(agentId: string): AgentNode | undefined {
    let agent = this.context.state.agents[agentId];
    while (agent && agent.role === "subagent" && agent.parentId) agent = this.context.state.agents[agent.parentId];
    return agent && agent.role !== "subagent" && agent.role !== "orchestrator" ? agent : undefined;
  }

  private dispatch(steer: SteerRecord): void {
    const { state } = this.context;
    // The orchestrator hands feedback to the planner's next pass (see the loop).
    if (steer.agentId === PLANNER_TARGET) return;
    const target = state.agents[steer.agentId];
    const root = this.rootOf(steer.agentId);
    if (!target || !root || root.role === "planner") {
      this.drop(steer.steerId, target ? `${target.role} agents do not take messages` : "no such agent");
      return;
    }
    const live = this.live.get(root.id);
    // Not running now: the task's next attempt reads it in its brief, or it is dropped.
    if (!live) return;
    const { channel, target: process } = live;
    const wrap = (text: string): string => wrapSteer(steer.steerId, channel.token, text);
    // A backend that cannot continue its session restarts from the brief, so it is only stopped when asked.
    const interrupt = steer.interrupt || (!channel.hooks && channel.resumes);
    const quiet = channel.hooks ? "hook" : "resume";
    if (target.id === root.id) {
      channel.mailbox.post({ steerId: steer.steerId, target: MAIN_THREAD, text: wrap(steer.text), method: interrupt ? "interrupt" : quiet, deliveredTo: root.id });
      if (interrupt) process.interrupt();
      return;
    }
    const route = this.parentRoute(live, target, root, steer.text);
    const wrappedRoute = { ...route, text: wrap(route.text) };
    const nativeId = process.subagentNativeId(target.id);
    const direct = !interrupt && SUBAGENT_HOOK_BACKENDS.has(live.backend) && nativeId !== undefined && process.subagentRunning(target.id);
    if (direct) {
      channel.mailbox.post({ steerId: steer.steerId, target: nativeId, text: wrap(steer.text), method: "hook-subagent", deliveredTo: target.id, fallback: wrappedRoute.text, fallbackTo: wrappedRoute.deliveredTo });
      return;
    }
    channel.mailbox.post({ steerId: steer.steerId, ...wrappedRoute, method: interrupt ? "interrupt" : channel.hooks ? "via-parent" : "resume" });
    if (interrupt) process.interrupt();
  }

  /** The request to forward a subagent's message, addressed to its parent (or the agent at the root). */
  private parentRoute(live: LiveAgent, target: AgentNode, root: AgentNode, text: string): { target: string; text: string; deliveredTo: string } {
    const { state } = this.context;
    const parent = target.parentId ? state.agents[target.parentId] : undefined;
    const nativeId = live.target.subagentNativeId(target.id);
    const how = live.backend === "claude-code" && nativeId ? ` (SendMessage with to: '${nativeId}')` : nativeId ? ` (its id: ${nativeId})` : "";
    const message = `The user sent a message for your subagent "${target.title}" (${target.id}): ${text}\n\nForward it to that subagent with your messaging tool${how}, or act on it yourself if the subagent has finished.`;
    if (parent && parent.id !== root.id && parent.role === "subagent") {
      const parentNative = live.target.subagentNativeId(parent.id);
      if (SUBAGENT_HOOK_BACKENDS.has(live.backend) && parentNative && live.target.subagentRunning(parent.id) && live.channel.hooks) {
        return { target: parentNative, text: message, deliveredTo: parent.id };
      }
      return {
        target: MAIN_THREAD,
        text: `The user sent a message for "${target.title}" (${target.id}), a subagent started by your subagent "${parent.title}": ${text}\n\nPass it on through "${parent.title}" if it is still running, or act on it yourself.`,
        deliveredTo: root.id,
      };
    }
    return { target: MAIN_THREAD, text: message, deliveredTo: root.id };
  }

  /** A subagent finished: its unread messages go to its parent with a request to act on them. */
  private rerouteFrom(rootId: string, childId: string): void {
    const live = this.live.get(rootId);
    if (!live) return;
    for (const mail of live.channel.mailbox.pending()) {
      if (mail.deliveredTo !== childId) continue;
      const root = this.context.state.agents[rootId];
      const child = this.context.state.agents[childId];
      if (!root || !child) continue;
      const fallbackTo = mail.fallbackTo ?? rootId;
      const parentNative = fallbackTo === rootId ? undefined : live.target.subagentNativeId(fallbackTo);
      const toParent = parentNative && live.target.subagentRunning(fallbackTo);
      const text = mail.fallback ?? mail.text;
      live.channel.mailbox.readdress(mail.steerId, toParent ? { target: parentNative, text, method: "via-parent", deliveredTo: fallbackTo } : { target: MAIN_THREAD, text, method: "via-parent", deliveredTo: rootId });
    }
  }
}

/** For tests and the CLI: the steering mailbox directory of an agent. */
export function mailboxDir(runDir: string, agentId: string): string {
  return join(steerRoot(runDir), agentId.replace(/[^A-Za-z0-9._-]/g, "_"));
}
