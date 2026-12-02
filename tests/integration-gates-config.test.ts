import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONFIG,
  describeIntegrationGates,
  mergeConfig,
} from "../src/config/config.js";

describe("integrationGates configuration", () => {
  it("stays unset when omitted", () => {
    const config = mergeConfig(DEFAULT_CONFIG, {});
    expect(config.integrationGates).toBeUndefined();
  });

  it("normalizes string, cmd object and type/run entries", () => {
    const { integrationGates } = mergeConfig(DEFAULT_CONFIG, {
      integrationGates: {
        gates: [
          "pnpm test:full",
          { name: "e2e", cmd: "pnpm e2e", timeoutMinutes: 40 },
          { type: "command", run: "pnpm lint" },
        ],
      },
    });
    expect(integrationGates).toEqual({
      gates: [
        { type: "command", run: "pnpm test:full" },
        { type: "command", run: "pnpm e2e", name: "e2e", timeoutMinutes: 40 },
        { type: "command", run: "pnpm lint" },
      ],
      onFail: "fix",
    });
  });

  it("defaults onFail to fix and accepts revert", () => {
    expect(mergeConfig(DEFAULT_CONFIG, { integrationGates: { gates: ["t"] } }).integrationGates?.onFail).toBe("fix");
    expect(
      mergeConfig(DEFAULT_CONFIG, { integrationGates: { gates: ["t"], onFail: "revert" } }).integrationGates?.onFail,
    ).toBe("revert");
  });

  it("rejects invalid schedules, onFail, empty gates, paths and has-commits", () => {
    const bad = (raw: unknown) => () => mergeConfig(DEFAULT_CONFIG, { integrationGates: raw });
    expect(bad({ gates: ["t"], everyMerges: 0 })).toThrow(/integrationGates\.everyMerges/);
    expect(bad({ gates: ["t"], everyMerges: 1.5 })).toThrow(/whole number/);
    expect(bad({ gates: ["t"], onFail: "drop" })).toThrow(/integrationGates\.onFail/);
    expect(bad({ gates: [] })).toThrow(/at least one gate/);
    expect(bad({ gates: [{ paths: "src/**", cmd: "t" }] })).toThrow(/paths and skipPaths/);
    expect(bad({ gates: ["has-commits"] })).toThrow(/only commands apply/);
    expect(bad({ gates: ["t"], extra: true })).toThrow(/integrationGates\.extra/);
  });

  it("describeIntegrationGates summarizes schedule and failure action", () => {
    expect(describeIntegrationGates({ integrationGates: undefined })).toBeUndefined();
    expect(
      describeIntegrationGates({
        integrationGates: {
          gates: [{ type: "command", run: "pnpm test:full" }],
          everyMerges: 5,
          everyMinutes: 30,
          onFail: "fix",
        },
      }),
    ).toBe("`pnpm test:full` every 5 merges or 30 minutes (on failure: fix)");
    expect(
      describeIntegrationGates({
        integrationGates: { gates: [{ type: "command", run: "pnpm test:full" }], onFail: "revert" },
      }),
    ).toBe("`pnpm test:full` at completion (on failure: revert)");
  });
});
