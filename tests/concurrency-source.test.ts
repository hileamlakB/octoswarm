import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIG, mergeConfig, type Config } from "../src/config/config.js";
import { RunContext, userChoseConcurrency } from "../src/orchestrator/context.js";
import { planConcurrency } from "../src/orchestrator/planning.js";
import { createRunState } from "../src/state/run-state.js";
import type { PlanChoice } from "../src/events/types.js";

function concurrency(this: Pick<RunContext, "config" | "state">): number {
  return RunContext.prototype.concurrency.call(this);
}

function baseConfig(overrides: Partial<Config> = {}): Config {
  return { ...structuredClone(DEFAULT_CONFIG), ...overrides };
}

function stateWithRunChoices(concurrencyLimit?: number, choices: PlanChoice[] = []) {
  const state = createRunState();
  if (concurrencyLimit !== undefined) state.runChoices.concurrency = concurrencyLimit;
  state.choices = choices.map((choice) => ({ ...choice, revision: 1 }));
  return state;
}

describe("concurrency binding source", () => {
  it("ignores a planner-set runChoices limit without a user concurrency choice", () => {
    const ctx = { config: baseConfig(), state: stateWithRunChoices(26) };
    expect(concurrency.call(ctx)).toBe(Number.POSITIVE_INFINITY);
  });

  it("applies runChoices when the user asked for that limit in the goal or feedback", () => {
    const ctx = {
      config: baseConfig(),
      state: stateWithRunChoices(26, [{ topic: "concurrency", choice: "at most 26", reason: "the goal says so", source: "user" }]),
    };
    expect(concurrency.call(ctx)).toBe(26);
  });

  it("ignores a planner-sourced concurrency choice", () => {
    const ctx = {
      config: baseConfig(),
      state: stateWithRunChoices(26, [{ topic: "concurrency", choice: "26 workers", reason: "throughput", source: "planner" }]),
    };
    expect(concurrency.call(ctx)).toBe(Number.POSITIVE_INFINITY);
  });

  it("prefers an explicit config or flag concurrency over a user-chosen limit", () => {
    const ctx = {
      config: mergeConfig(DEFAULT_CONFIG, { concurrency: 3 }),
      state: stateWithRunChoices(26, [{ topic: "concurrency", choice: "at most 26", reason: "the goal says so", source: "user" }]),
    };
    expect(concurrency.call(ctx)).toBe(3);
  });

  it("userChoseConcurrency sees choices passed in the more argument", () => {
    const state = createRunState();
    expect(userChoseConcurrency(state)).toBe(false);
    expect(
      userChoseConcurrency(state, [{ topic: "concurrency", choice: "8", reason: "the goal says so", source: "user" }]),
    ).toBe(true);
  });

  it("planConcurrency reports fromUser only for config, flags, or a user concurrency choice", () => {
    const context = { config: baseConfig(), state: stateWithRunChoices(26) };
    expect(planConcurrency(context, { run: { concurrency: 26 }, choices: [] })).toEqual({
      limit: 26,
      fromUser: false,
    });
    expect(
      planConcurrency(context, {
        run: { concurrency: 26 },
        choices: [{ topic: "concurrency", choice: "at most 26", reason: "the goal says so", source: "user" }],
      }),
    ).toEqual({ limit: 26, fromUser: true });
    expect(
      planConcurrency(
        { config: mergeConfig(DEFAULT_CONFIG, { concurrency: 3 }), state: createRunState() },
        { run: { concurrency: 26 }, choices: [{ topic: "concurrency", choice: "at most 26", reason: "the goal says so", source: "user" }] },
      ),
    ).toEqual({ limit: 3, fromUser: true });
  });
});
