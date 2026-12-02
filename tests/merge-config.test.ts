import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";

describe("merge config", () => {
  it("defaults merge settings", () => {
    expect(DEFAULT_CONFIG.merge).toEqual({ mode: "mergeInQueue", promote: { everyMerges: 6, onIdle: true, onFail: "report", redQueue: { enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 } }, conflictRetries: 2, derived: [], union: [], loopAfter: 2, maxMergeTasks: 2, batch: { enabled: true, maxSize: 6 } });
  });

  it("parses conflictRetries and derived rules", () => {
    expect(
      mergeConfig(DEFAULT_CONFIG, {
        merge: {
          conflictRetries: 1,
          derived: [
            { paths: ["**/*.import.ts"], regenerate: "pnpm run codegen" },
            { paths: ["manifest.json"] },
          ],
        },
      }).merge,
    ).toEqual({
      mode: "mergeInQueue",
      promote: { everyMerges: 6, onIdle: true, onFail: "report", redQueue: { enabled: true, rerunTimeoutMinutes: 20, maxTests: 30, autoFix: true, autoFixAfterMinutes: 30, holdAfterFailures: 2, holdAfterMinutes: 120 } },
      conflictRetries: 1,
      derived: [
        { paths: ["**/*.import.ts"], regenerate: "pnpm run codegen" },
        { paths: ["manifest.json"] },
      ],
      union: [],
      loopAfter: 2,
      maxMergeTasks: 2,
      batch: { enabled: true, maxSize: 6 },
    });
  });

  it("parses union globs", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { union: ["CHANGELOG.md"] } }).merge.union).toEqual(["CHANGELOG.md"]);
  });

  it("rejects unknown keys and invalid values", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { retries: 1 } })).toThrow(
      /merge\.retries is not a setting: use .*conflictRetries, derived, union, loopAfter, maxMergeTasks/,
    );
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { conflictRetries: -1 } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { conflictRetries: 1.5 } })).toThrow(/whole number/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { derived: [{ paths: [] }] } })).toThrow(/merge.derived\[0\].paths must be a non-empty list of globs/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { derived: [{ paths: ["x"], regenerate: 1 }] } })).toThrow(/merge.derived\[0\].regenerate must be a non-empty string/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { union: [1] } })).toThrow(/merge.union must be a list of globs/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { loopAfter: 0 } })).toThrow(ConfigError);
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { maxMergeTasks: 0 } }).merge.maxMergeTasks).toBe(0);
  });
});
