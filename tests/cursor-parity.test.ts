import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentAdapter, AgentResult } from "../src/agents/adapter.js";
import { AdapterRegistry, BACKENDS } from "../src/agents/registry.js";
import { buildCatalog, KNOWN_MODELS, renderCatalog, runnersInText } from "../src/catalog/catalog.js";
import { ConfigError, DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { resolveEnv } from "../src/config/env.js";
import { DEFAULT_PRICING, findPricing, priceUsage } from "../src/config/pricing.js";
import type { RunEvent } from "../src/events/types.js";
import { createRunState, foldEvents } from "../src/state/run-state.js";
import { formatCostOf } from "../ui/src/lib/format.js";

const dir = mkdtempSync(join(tmpdir(), "octo-cursor-parity-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("goal-named runners", () => {
  it("finds backend:model mentions for known backends only", () => {
    const goal = "Plan with codex:gpt-5.5. Use one cursor:composer-2.5 worker and one claude-code:claude-opus-5-5 worker, maybe cursor/claude-opus-4-8[context=1m]. See https://example.com and foo:bar.";
    expect(runnersInText(goal, BACKENDS)).toEqual([
      { backend: "codex", model: "gpt-5.5" },
      { backend: "cursor", model: "composer-2.5" },
      { backend: "claude-code", model: "claude-opus-5-5" },
      { backend: "cursor", model: "claude-opus-4-8[context=1m]" },
    ]);
    expect(runnersInText("no runners here: just text", BACKENDS)).toEqual([]);
  });
});

describe("Cursor in the catalog", () => {
  const ran: string[] = [];
  const adapter: AgentAdapter = {
    name: "cursor",
    command: "agent",
    version: async () => "2026.10.16",
    listModels: async () => ["auto", "composer-2.5", "gpt-5.5-medium"],
    run: async (request): Promise<AgentResult> => {
      ran.push(request.model);
      return { ok: true, finalText: "OK", exitCode: 0, timedOut: false, aborted: false };
    },
  };
  const config = (): Config => {
    const base = structuredClone(DEFAULT_CONFIG);
    base.roles = { planner: { backend: "cursor", model: "composer-2.5" }, worker: { backend: "cursor", model: "composer-2.5" } };
    base.catalog = { discover: ["cursor"], models: {}, probeCacheHours: 0 };
    return base;
  };

  it("probes default and goal-named ids the account lists and fails the rest without a model call", async () => {
    const registry = new AdapterRegistry();
    registry.register(adapter);
    const catalog = await buildCatalog({
      registry, config: config(), env: {}, cwd: dir, rawDir: dir, probe: true,
      extraRunners: [{ backend: "cursor", model: "gpt-5.5-medium" }, { backend: "cursor", model: "made-up-model" }],
    });
    const cursor = catalog.backends.find((entry) => entry.backend === "cursor")!;
    expect(cursor.accountModels).toEqual(["auto", "composer-2.5", "gpt-5.5-medium"]);
    const status = Object.fromEntries(cursor.models.map((model) => [model.model, model.status]));
    expect(KNOWN_MODELS.cursor).toContain("claude-opus-5-5-high");
    expect(status).toEqual({ "composer-2.5": "ok", "claude-opus-5-5-high": "failed", "gpt-5.5-medium": "ok", "made-up-model": "failed" });
    expect(cursor.models.find((model) => model.model === "made-up-model")).toMatchObject({ failure: { kind: "unsupported_model" } });
    expect(ran.sort()).toEqual(["composer-2.5", "gpt-5.5-medium"]);
    expect(renderCatalog(catalog)).toContain("| cursor | gpt-5.5-medium | available |");
  });
});

describe("Cursor pricing", () => {
  it("prices Cursor variant ids from their base model", () => {
    expect(findPricing(DEFAULT_PRICING, "claude-opus-5-5-high-fast")).toBe(DEFAULT_PRICING["claude-opus-5-5"]);
    expect(findPricing(DEFAULT_PRICING, "claude-opus-5-5-thinking-max")).toBe(DEFAULT_PRICING["claude-opus-5-5"]);
    expect(findPricing(DEFAULT_PRICING, "gpt-5.5-extra-high")).toBe(DEFAULT_PRICING["gpt-5.5"]);
    expect(findPricing(DEFAULT_PRICING, "composer-2.5-fast")).toBe(DEFAULT_PRICING["composer-2.5-fast"]);
    expect(findPricing(DEFAULT_PRICING, "claude-opus-4-8[context=1m]")).toBeUndefined();
    expect(findPricing(DEFAULT_PRICING, "auto")).toBeUndefined();
    expect(findPricing(DEFAULT_PRICING, undefined)).toBeUndefined();
  });

  it("prices a fast variant from its base's fast entry when there is one", () => {
    expect(findPricing(DEFAULT_PRICING, "grok-4.7-high-fast")).toBe(DEFAULT_PRICING["grok-4.7-fast"]);
    expect(findPricing(DEFAULT_PRICING, "grok-4.7-medium")).toBe(DEFAULT_PRICING["grok-4.7"]);
    expect(findPricing(DEFAULT_PRICING, "cursor-grok-4.6-high-fast")).toBe(DEFAULT_PRICING["cursor-grok-4.6-fast"]);
    expect(findPricing(DEFAULT_PRICING, "gemini-3.7-flash-high")).toBe(DEFAULT_PRICING["gemini-3.7-flash"]);
    expect(findPricing(DEFAULT_PRICING, "gpt-5.6-terra-high-fast")).toBe(DEFAULT_PRICING["gpt-5.6-terra"]);
  });

  it("shows n/a, never $0, for tokens nothing could price", () => {
    const ts = new Date().toISOString();
    const events = [
      { type: "run_started", runId: "r", goal: "g", repo: "/", baseSha: "x", seq: 0, ts },
      { type: "agent_spawned", agentId: "c1", parentId: "orchestrator", role: "worker", backend: "cursor", model: "auto", title: "t", seq: 1, ts },
      { type: "usage", agentId: "c1", model: "auto", usage: { inputTokens: 30_000, outputTokens: 200, cachedInputTokens: 7000 }, seq: 2, ts },
      { type: "agent_spawned", agentId: "c2", parentId: "orchestrator", role: "worker", backend: "cursor", model: "composer-2.5", title: "t", seq: 3, ts },
      { type: "usage", agentId: "c2", model: "composer-2.5", usage: { inputTokens: 30_000, outputTokens: 200, cachedInputTokens: 7000 }, costUsd: 0.02, estimated: true, seq: 4, ts },
    ] as RunEvent[];
    const state = foldEvents(events, createRunState());
    expect(state.agents.c1).toMatchObject({ costUsd: 0, costUnpriced: true });
    expect(formatCostOf(state.agents.c1!)).toBe("n/a");
    expect(state.agents.c2?.costUnpriced).toBeUndefined();
    expect(state.totals).toMatchObject({ costUnpriced: true, costEstimated: true });
    expect(formatCostOf(state.totals)).toBe("$0.02 + n/a");
    expect(priceUsage({ inputTokens: 1_000_000, outputTokens: 0, cachedInputTokens: 0 }, findPricing(DEFAULT_PRICING, "composer-2.5"))).toBeCloseTo(0.5);
  });
});

describe("Cursor configuration", () => {
  it("accepts enabled or bypass as backends.cursor.sandbox, and only bypass for others", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { sandbox: "enabled" } } }).backends.cursor?.sandbox).toBe("enabled");
    expect(mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { sandbox: "bypass" } } }).backends.cursor?.sandbox).toBe("bypass");
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { cursor: { sandbox: "off" } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { backends: { codex: { sandbox: "enabled" } } })).toThrow(ConfigError);
  });

  it("passes CURSOR_API_KEY from an env file, or fills it from CURSOR_KEY", () => {
    expect(resolveEnv({}, { CURSOR_API_KEY: "k1" }, DEFAULT_CONFIG.env.aliases).env.CURSOR_API_KEY).toBe("k1");
    const aliased = resolveEnv({}, { CURSOR_KEY: "k2" }, DEFAULT_CONFIG.env.aliases);
    expect(aliased.env.CURSOR_API_KEY).toBe("k2");
    expect(aliased.aliased).toEqual(["CURSOR_API_KEY"]);
  });
});
