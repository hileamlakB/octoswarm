import { describe, expect, it } from "vitest";
import { ConfigError, DEFAULT_CONFIG, mergeConfig } from "../src/config/config.js";

describe("merge.batch config", () => {
  it("has defaults", () => {
    expect(DEFAULT_CONFIG.merge.batch).toEqual({ enabled: true, maxSize: 6 });
  });

  it("merges partial batch settings without mutating defaults", () => {
    const config = mergeConfig(DEFAULT_CONFIG, { merge: { batch: { enabled: false } } });
    expect(config.merge.batch).toEqual({ enabled: false, maxSize: 6 });
    expect(DEFAULT_CONFIG.merge.batch).toEqual({ enabled: true, maxSize: 6 });
  });

  it("parses maxSize and boolean shorthand", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { batch: { maxSize: 3 } } }).merge.batch.maxSize).toBe(3);
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { batch: false } }).merge.batch.enabled).toBe(false);
    expect(mergeConfig(DEFAULT_CONFIG, { merge: { batch: true } }).merge.batch.enabled).toBe(true);
  });

  it("rejects invalid values and unknown keys", () => {
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { batch: { maxSize: 0 } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { batch: { maxSize: "x" } } })).toThrow(ConfigError);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { batch: { enabled: "yes" } } })).toThrow(/enabled must be true or false/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { batch: { extra: true } } })).toThrow(/merge.batch.extra is not a setting/);
    expect(() => mergeConfig(DEFAULT_CONFIG, { merge: { parallel: true } })).toThrow(/merge.parallel is not a setting/);
  });
});
