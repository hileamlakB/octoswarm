import type { RoleProfile } from "../config/config.js";

export function runnerText(profile: Pick<RoleProfile, "backend" | "model">): string {
  return `${profile.backend}:${profile.model}`;
}

/**
 * The model a retry escalates to: the ladder entry after the failed attempt's model. Undefined when
 * there is no ladder, the model is not on it (the user did not rank it), or it is already the last
 * entry; the retry then keeps its model.
 */
export function nextEscalation(ladder: readonly RoleProfile[], current: Pick<RoleProfile, "backend" | "model">): RoleProfile | undefined {
  const index = ladder.findIndex((step) => step.backend === current.backend && step.model === current.model);
  if (index === -1) return undefined;
  return ladder[index + 1];
}
