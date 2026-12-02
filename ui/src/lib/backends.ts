import type { AgentNode, RunState } from "../../../src/state/run-state.js";
import { PRICING_AS_OF } from "../../../src/config/pricing.js";
import { formatCost } from "./format.js";

/**
 * Visual identity per backend: a display name, a CSS tint class for its swatch, and a short mark
 * for places with no room for the name. Unknown backends get their id as the name and a neutral
 * tint, so new adapters show up without UI changes.
 */
export interface BackendIdentity {
  id: string;
  label: string;
  mark: string;
  tint: string;
}

const KNOWN: Record<string, Omit<BackendIdentity, "id">> = {
  "claude-code": { label: "Claude Code", mark: "CC", tint: "claude" },
  codex: { label: "Codex", mark: "CX", tint: "codex" },
  cursor: { label: "Cursor CLI", mark: "CU", tint: "cursor" },
  "gemini-cli": { label: "Gemini CLI", mark: "GM", tint: "gemini" },
  opencode: { label: "OpenCode", mark: "OC", tint: "opencode" },
  octoswarm: { label: "Octoswarm", mark: "OS", tint: "octoswarm" },
};

export function backendIdentity(backend: string): BackendIdentity {
  const known = KNOWN[backend];
  if (known) return { id: backend, ...known };
  const mark = backend.replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "??";
  return { id: backend, label: backend, mark, tint: "other" };
}

/** A model id short enough for a card chip: the vendor prefix the backend already implies goes. */
export function shortModel(model: string): string {
  return model.replace(/^claude-/, "").replace(/^gemini-/, "");
}

export interface BackendTotals {
  backend: string;
  agents: number;
  tokens: number;
  costUsd: number;
}

/**
 * Agents, tokens and cost per worker/planner backend. Subagent tokens are already counted in
 * their parent's session, and the orchestrator is the harness itself, so both are left out.
 */
export function backendTotals(state: RunState): BackendTotals[] {
  const totals = new Map<string, BackendTotals>();
  for (const id of state.agentOrder) {
    const agent = state.agents[id];
    if (!agent || agent.role === "orchestrator") continue;
    const entry = totals.get(agent.backend) ?? { backend: agent.backend, agents: 0, tokens: 0, costUsd: 0 };
    entry.agents++;
    if (agent.role !== "subagent") {
      entry.tokens += agent.usage.inputTokens + agent.usage.outputTokens;
      entry.costUsd += agent.costUsd;
    }
    totals.set(agent.backend, entry);
  }
  return [...totals.values()].sort((a, b) => b.agents - a.agents);
}

export interface CostBasis {
  /** Dollars the CLIs reported themselves (Claude Code's `total_cost_usd`, OpenCode's cost). */
  reportedUsd: number;
  /** Dollars Octoswarm priced from tokens with its price table. */
  estimatedUsd: number;
  reportedBy: string[];
  estimatedFor: string[];
}

/** How the run's cost was arrived at, over the agents whose cost counts in the totals. */
export function costBasis(state: Pick<RunState, "agents">): CostBasis {
  const basis: CostBasis = { reportedUsd: 0, estimatedUsd: 0, reportedBy: [], estimatedFor: [] };
  for (const agent of Object.values(state.agents)) {
    if (agent.role === "orchestrator" || agent.rolledUp || agent.costUsd === 0) continue;
    const label = backendIdentity(agent.backend).label;
    const names = agent.costReported ? basis.reportedBy : basis.estimatedFor;
    if (agent.costReported) basis.reportedUsd += agent.costUsd;
    else basis.estimatedUsd += agent.costUsd;
    if (!names.includes(label)) names.push(label);
  }
  return basis;
}

/** A short label: whether the cost was reported by the CLIs, estimated from tokens, or both. */
export function costBasisLabel(basis: CostBasis): string {
  if (basis.estimatedUsd < 0.005 && basis.reportedUsd >= 0.005) return "reported by CLI";
  if (basis.reportedUsd < 0.005) return `estimated, prices of ${PRICING_AS_OF}`;
  return "reported + estimated";
}

export function costBasisNote(basis: CostBasis): string {
  const parts: string[] = [];
  if (basis.reportedUsd >= 0.005) parts.push(`${basis.reportedBy.join(", ")}: ${formatCost(basis.reportedUsd)} reported by the CLI itself.`);
  if (basis.estimatedUsd >= 0.005) {
    parts.push(`${basis.estimatedFor.join(", ")}: ${formatCost(basis.estimatedUsd)} estimated by Octoswarm from tokens × Standard-tier list prices as of ${PRICING_AS_OF} (override with pricing in the config).`);
  }
  return parts.join(" ");
}

/** How one agent's cost was arrived at. */
export function agentCostBasis(agent: Pick<AgentNode, "backend" | "costReported">): string {
  return agent.costReported ? `reported by ${backendIdentity(agent.backend).label}` : `estimated, prices of ${PRICING_AS_OF}`;
}

/** Cursor reports no usage for its Task subagents, so their spend is in no total. */
export function costUnreported(agent: Pick<AgentNode, "backend" | "role" | "costUsd">): boolean {
  return agent.backend === "cursor" && agent.role === "subagent" && agent.costUsd === 0;
}
