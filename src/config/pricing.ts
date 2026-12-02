/**
 * Token prices for backends that report tokens but not cost (Codex, Cursor). Claude Code reports
 * `total_cost_usd` itself, so its entries only price live estimates and legacy logs. USD per million
 * tokens; override them with `pricing` in the config. Dependency-free: the UI imports it.
 */
import type { TokenUsage } from "../events/types.js";

export interface Pricing {
  inputPerMTok: number;
  outputPerMTok: number;
  cachedInputPerMTok?: number;
  /** Writing a prompt prefix to the cache (Anthropic's 5-minute cache, OpenAI's cache writes); defaults to the input price. */
  cacheWritePerMTok?: number;
  /** Anthropic's 1-hour cache writes; defaults to `cacheWritePerMTok`. */
  cacheWrite1hPerMTok?: number;
  /** Added to every token, cached and output included (the Cursor Token Rate). */
  surchargePerMTok?: number;
}

/**
 * The day DEFAULT_PRICING was checked against the providers' Standard-tier list prices
 * (platform.claude.com/docs/en/about-claude/pricing, developers.openai.com/api/docs/pricing).
 */
export const PRICING_AS_OF = "2026-10-18";

/**
 * OpenAI's GPT-6 models cost twice as much for a request over 272K input tokens; Codex keeps
 * gpt-6-astra's context window at 258K, so its requests never reach that and the short-context
 * prices apply.
 */
export const DEFAULT_PRICING: Record<string, Pricing> = {
  "gpt-6-astra": { inputPerMTok: 10, outputPerMTok: 50, cachedInputPerMTok: 1, cacheWritePerMTok: 12.5 },
  "gpt-6-sol": { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.2, cacheWritePerMTok: 2.5 },
  "gpt-6.1-sol": { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.1, cacheWritePerMTok: 2.5 },
  "gpt-6-luna": { inputPerMTok: 0.1, outputPerMTok: 0.5, cachedInputPerMTok: 0.01, cacheWritePerMTok: 0.125 },
  "gpt-5.5": { inputPerMTok: 5, outputPerMTok: 30, cachedInputPerMTok: 0.5 },
  "claude-opus-5-5": { inputPerMTok: 4, outputPerMTok: 20, cachedInputPerMTok: 0.2, cacheWritePerMTok: 5, cacheWrite1hPerMTok: 8 },
  "claude-sonnet-5-5": { inputPerMTok: 2, outputPerMTok: 10, cachedInputPerMTok: 0.1, cacheWritePerMTok: 2.5, cacheWrite1hPerMTok: 4 },
  "claude-haiku-5-5": { inputPerMTok: 0.1, outputPerMTok: 0.5, cachedInputPerMTok: 0.01, cacheWritePerMTok: 0.125, cacheWrite1hPerMTok: 0.2 },
  "gpt-5.6-sol": { inputPerMTok: 4, outputPerMTok: 20, cachedInputPerMTok: 0.4 },
  "gpt-5.6-terra": { inputPerMTok: 2, outputPerMTok: 12, cachedInputPerMTok: 0.2 },
  "gpt-5.6-luna": { inputPerMTok: 0.2, outputPerMTok: 1.2, cachedInputPerMTok: 0.02 },
  "gemini-3.7-flash": { inputPerMTok: 0.75, outputPerMTok: 3.75, cachedInputPerMTok: 0.075 },
  "gemini-3.8-flash": { inputPerMTok: 0.75, outputPerMTok: 3.75, cachedInputPerMTok: 0.075 },
  // Cursor's own models (cursor.com/docs/models), billed at these rates beyond a seat's weekly
  // included usage; the fast variants are billed higher.
  "composer-2.5": { inputPerMTok: 0.5, outputPerMTok: 2.5, cachedInputPerMTok: 0.2 },
  "composer-2.5-fast": { inputPerMTok: 3, outputPerMTok: 15, cachedInputPerMTok: 0.5 },
  "grok-4.7": { inputPerMTok: 2, outputPerMTok: 6, cachedInputPerMTok: 0.5 },
  "grok-4.7-fast": { inputPerMTok: 4, outputPerMTok: 12, cachedInputPerMTok: 1 },
  "cursor-grok-4.6": { inputPerMTok: 2, outputPerMTok: 6, cachedInputPerMTok: 0.5 },
  "cursor-grok-4.6-fast": { inputPerMTok: 4, outputPerMTok: 12, cachedInputPerMTok: 1 },
};

/** Backends that report the dollars they spent; the others are priced from tokens with `pricing`. */
export const COST_REPORTING_BACKENDS: ReadonlySet<string> = new Set(["claude-code", "opencode"]);

/** Variant suffixes Cursor appends to a base model id (effort, thinking, speed, bracket parameters). */
const VARIANT_SUFFIX = /(?:\[[^\]]*\]|-fast|-(?:none|minimal|low|medium|high|xhigh|extra-high|max)|-thinking)$/;

/**
 * The price for a model id: an exact entry, else the entry for its base id with variant suffixes
 * removed one at a time (`grok-4.7-high-fast` -> `grok-4.7-high` -> `grok-4.7`). A `-fast` variant
 * prefers the base's fast entry (`grok-4.7-fast`) at each step.
 */
export function findPricing(table: Record<string, Pricing>, model: string | undefined): Pricing | undefined {
  const fast = model?.endsWith("-fast") ?? false;
  let id = model;
  while (id) {
    const price = (fast ? table[`${id}-fast`] : undefined) ?? table[id];
    if (price) return price;
    const base = id.replace(VARIANT_SUFFIX, "");
    if (base === id) return undefined;
    id = base;
  }
  return undefined;
}

/** `inputTokens` includes cache reads (`cachedInputTokens`) and cache writes (`cacheWriteInputTokens`). */
export function priceUsage(usage: TokenUsage, pricing: Pricing | undefined): number | undefined {
  if (!pricing) return undefined;
  const cached = usage.cachedInputTokens;
  const written = Math.min(usage.cacheWriteInputTokens ?? 0, Math.max(0, usage.inputTokens - cached));
  const written1h = Math.min(usage.cacheWrite1hInputTokens ?? 0, written);
  const uncached = Math.max(0, usage.inputTokens - cached - written);
  const cachedRate = pricing.cachedInputPerMTok ?? pricing.inputPerMTok;
  const writeRate = pricing.cacheWritePerMTok ?? pricing.inputPerMTok;
  const write1hRate = pricing.cacheWrite1hPerMTok ?? writeRate;
  const surcharge = (pricing.surchargePerMTok ?? 0) * (uncached + cached + written + usage.outputTokens);
  return (
    (uncached * pricing.inputPerMTok + cached * cachedRate + (written - written1h) * writeRate + written1h * write1hRate + usage.outputTokens * pricing.outputPerMTok + surcharge) /
    1_000_000
  );
}

/** Cursor's own models (Composer, Grok, Auto), which its token rate exempts. */
export function isCursorOwnModel(model: string | undefined): boolean {
  return model !== undefined && /^(?:composer|grok|cursor-|auto$)/.test(model);
}

/**
 * Cursor bills third-party models (Claude, GPT, Gemini, ...) at their list price plus the Cursor
 * Token Rate on every token on Teams and Enterprise plans (cursor.com/docs/account/teams/pricing);
 * `tokenRatePerMTok` is that rate, 0 or unset on individual plans.
 */
export function cursorPricing(table: Record<string, Pricing>, model: string | undefined, tokenRatePerMTok: number | undefined): Pricing | undefined {
  const price = findPricing(table, model);
  if (!price || !tokenRatePerMTok || isCursorOwnModel(model)) return price;
  return { ...price, surchargePerMTok: (price.surchargePerMTok ?? 0) + tokenRatePerMTok };
}
