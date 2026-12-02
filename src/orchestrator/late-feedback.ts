/**
 * Feedback the user sends while a planning pass runs. The pass's prompt was written before it
 * arrived, so the orchestrator lists it in a file the planner reads just before it answers. The
 * planner names the messages its plan already handles in `acknowledged`; those count as read by
 * that pass, so they do not start another one. The rest waits for the next pass as before.
 */
import { rmSync } from "node:fs";
import { join } from "node:path";
import { PLANNER_TARGET } from "../events/types.js";
import { logger } from "../log.js";
import { writeFileAtomic } from "../state/durable.js";
import { queuedSteers, type SteerRecord } from "../state/run-state.js";
import type { RunContext } from "./context.js";

type LateContext = Pick<RunContext, "paths" | "state" | "feedbackInFlight" | "planningPass" | "lateFeedbackShown">;

export function lateFeedbackPath(runDir: string): string {
  return join(runDir, "planner-late-feedback.md");
}

/** Feedback no pass has read that a running pass may acknowledge. Task requests need a pass of their own. */
export function lateFeedback(context: Pick<LateContext, "state" | "feedbackInFlight">): SteerRecord[] {
  return queuedSteers(context.state, PLANNER_TARGET).filter((steer) => !context.feedbackInFlight.has(steer.steerId) && !steer.task);
}

/** What the planner prompt says about the file. */
export function lateFeedbackNote(path: string): string {
  return [
    "### Feedback that arrives while you plan",
    "",
    `The user may send more feedback while you work. Just before you reply, read \`${path}\` if it exists. For each message there that this plan fully handles, put its id in \`acknowledged\`; the next pass reads the others. Never list an id you did not read there.`,
  ].join("\n");
}

/** Rewrites the file for the running pass; removes it when no pass runs or nothing has arrived. */
export function writeLateFeedback(context: LateContext): void {
  const path = lateFeedbackPath(context.paths.dir);
  try {
    const late = context.planningPass ? lateFeedback(context) : [];
    if (late.length === 0) {
      rmSync(path, { force: true });
      return;
    }
    const blocks = late.map((steer) => `## ${steer.steerId} (sent ${steer.ts})\n\n${steer.text.trim()}`);
    writeFileAtomic(path, `# Feedback sent while you plan\n\nList in \`acknowledged\` the ids your plan already handles.\n\n${blocks.join("\n\n")}\n`);
    for (const steer of late) context.lateFeedbackShown.add(steer.steerId);
  } catch (error) {
    logger.warn("Could not write the planner's late-feedback file", { file: path, error: error instanceof Error ? error.message : String(error) });
  }
}

/** The ids in `acknowledged` that count: shown to this pass, still unread by any pass, not a task request. */
export function acceptedLateAcks(context: Pick<LateContext, "state" | "lateFeedbackShown">, acknowledged: readonly string[], own: readonly SteerRecord[]): string[] {
  const mine = new Set(own.map((steer) => steer.steerId));
  const queued = new Set(queuedSteers(context.state, PLANNER_TARGET).filter((steer) => !steer.task).map((steer) => steer.steerId));
  return [...new Set(acknowledged)].filter((id) => !mine.has(id) && context.lateFeedbackShown.has(id) && queued.has(id));
}
