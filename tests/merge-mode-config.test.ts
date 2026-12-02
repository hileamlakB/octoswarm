import { describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_CONFIG,
  describePromotion,
  gateWarnings,
  mergeConfig,
  promotionGates,
  promotes,
} from "../src/config/config.js";

describe("merge.mode and merge.promote config", () => {
  it("has mergeInQueue defaults", () => {
    expect(DEFAULT_CONFIG.merge.mode).toBe("mergeInQueue");
    expect(DEFAULT_CONFIG.merge.promote).toEqual({ everyMerges: 6, onIdle: true, onFail: "report", redQueue: { enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 } });
    expect(DEFAULT_CONFIG.merge.promote.everyMinutes).toBeUndefined();
  });

  it("parses gated mode and promote keys including null schedules", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      merge: {
        mode: "gated",
        promote: {
          everyMerges: null,
          everyMinutes: null,
          onIdle: false,
          onFail: "report",
        },
      },
    });
    expect(config.merge.mode).toBe("gated");
    expect(config.merge.promote).toEqual({ onIdle: false, onFail: "report", redQueue: { enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 } });
    expect(config.merge.promote.everyMerges).toBeUndefined();
    expect(config.merge.promote.everyMinutes).toBeUndefined();
  });

  it("merges partial promote without mutating defaults", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { merge: { promote: { onIdle: false } } });
    expect(config.merge.promote.onIdle).toBe(false);
    expect(config.merge.promote.everyMerges).toBe(6);
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { promote: { everyMinutes: 15 } } }).merge.promote.everyMinutes).toBe(15);
    expect(DEFAULT_CONFIG.merge.promote.onIdle).toBe(true);
  });

  it("rejects unknown merge and promote keys", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { parallel: true } })).toThrow(
      /merge\.parallel is not a setting: use mode, promote, conflictRetries, derived, union, loopAfter, maxMergeTasks, batch/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { extra: true } } })).toThrow(
      /merge\.promote\.extra is not a setting: use everyMerges, everyMinutes, onIdle, onFail/,
    );
  });

  it("rejects invalid mode and promote values", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { mode: "fast" } })).toThrow(
      /merge\.mode must be one of "mergeInQueue", "gated"/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { everyMerges: 1.5 } } })).toThrow(
      /merge\.promote\.everyMerges must be a whole number of merges/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { everyMerges: 0 } } })).toThrow(
      /merge\.promote\.everyMerges must be a number >= 1/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { everyMinutes: 0 } } })).toThrow(
      /merge\.promote\.everyMinutes must be a number >= 1/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { onIdle: "yes" } } })).toThrow(
      /merge\.promote\.onIdle must be true or false/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { onFail: "drop" } } })).toThrow(
      /merge\.promote\.onFail must be one of "report"/,
    );
    for (const onFail of ["revert", "fix"]) {
      expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { onFail } } })).toThrow(new RegExp(`merge\\.promote\\.onFail "${onFail}" was removed: failed promotions are reported to the planner`));
    }
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { promote: { escalateAfter: 2 } } })).toThrow(/merge\.promote\.escalateAfter was removed/);
  });
});

describe("promotionGates and promotes", () => {
  it("orders command gates from gates, smoke, merge, then integrationGates (no has-commits)", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: ["has-commits", "pnpm lint", { run: "pnpm typecheck" }],
      tests: { smoke: ["pnpm smoke"], merge: ["pnpm test"] },
      integrationGates: { gates: ["pnpm e2e"] },
    });
    expect(promotionGates(config).map((gate) => gate.run)).toEqual([
      "pnpm lint",
      "pnpm typecheck",
      "pnpm smoke",
      "pnpm test",
      "pnpm e2e",
    ]);
  });

  it("promotes is false with no gates and true with tests.affected only", () => {
    const bare = mergeConfig(DEFAULT_CONFIG, { gates: ["has-commits"], tests: { affected: [] } });
    expect(promotes(bare)).toBe(false);
    const affected = mergeConfig(DEFAULT_CONFIG, {
      gates: ["has-commits"],
      tests: { affected: [{ paths: "src/**", run: "npm test" }] },
    });
    expect(promotes(affected)).toBe(true);
    const gated = mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" }, tests: { affected: [{ paths: "**", run: "t" }] } });
    expect(promotes(gated)).toBe(false);
  });

  it("describePromotion summarizes gates and schedule", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {
      gates: [{ run: "npm test" }],
      tests: { affected: [{ paths: "src/**", run: "npm run unit" }] },
    });
    expect(describePromotion(config)).toBe(
      "`npm test`, the tests mapped to the files changed since the last green commit; every 6 merges, when idle, at completion (on failure: report)",
    );
    expect(
      describePromotion(
        mergeConfig(DEFAULT_CONFIG, {
          gates: ["has-commits"],
          merge: { promote: { everyMerges: null, everyMinutes: null, onIdle: false } },
        }),
      ),
    ).toBe("none (the queue lands at completion untested)");
  });
});

describe("gateWarnings in merge modes", () => {
  it("warns when nothing tests the merge queue", () => {
    const warnings = gateWarnings(mergeConfig(DEFAULT_CONFIG, { gates: ["has-commits"] }));
    expect(warnings.some((line) => line.includes("Nothing tests the merge queue"))).toBe(true);
  });

  it("warns when integrationGates schedule is set in queue mode", () => {
    const warnings = gateWarnings(
      mergeConfig(DEFAULT_CONFIG, {
        tests: { merge: ["npm test"] },
        integrationGates: { gates: ["pnpm e2e"], everyMerges: 5 },
      }),
    );
    expect(warnings.some((line) => line.includes('merge.mode is "mergeInQueue"') && line.includes("merge.promote"))).toBe(true);
  });

  it("keeps the gated-mode merges-only warning", () => {
    const warnings = gateWarnings(
      mergeConfig(DEFAULT_CONFIG, { merge: { mode: "gated" }, gates: ["has-commits"] }),
    );
    expect(warnings.some((line) => line.includes("Merges are only checked for commits"))).toBe(true);
    expect(warnings.some((line) => line.includes("Nothing tests the merge queue"))).toBe(false);
  });
});
