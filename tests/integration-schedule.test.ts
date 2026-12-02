import { describe, expect, it } from "vitest";
import { integrationCheckDue, msUntilTimeDue, type IntegrationScheduleInput } from "../src/orchestrator/integration-schedule.js";

const MIN = 60_000;

function base(overrides: Partial<IntegrationScheduleInput> = {}): IntegrationScheduleInput {
  return {
    merges: 1,
    checkedMerges: 0,
    since: 1_000_000,
    now: 1_000_000,
    running: false,
    ...overrides,
  };
}

describe("integrationCheckDue", () => {
  it("returns merges when the merge threshold is reached", () => {
    expect(integrationCheckDue(base({ everyMerges: 3, merges: 5, checkedMerges: 2 }))).toBe("merges");
  });

  it("returns undefined when merges threshold is not reached", () => {
    expect(integrationCheckDue(base({ everyMerges: 5, merges: 3, checkedMerges: 0 }))).toBeUndefined();
  });

  it("returns minutes when the time threshold is reached and there are new merges", () => {
    expect(
      integrationCheckDue(base({ everyMinutes: 10, since: 0, now: 10 * MIN, merges: 2, checkedMerges: 1 })),
    ).toBe("minutes");
  });

  it("returns undefined when time threshold is reached but there are no new merges", () => {
    expect(
      integrationCheckDue(base({ everyMinutes: 10, since: 0, now: 10 * MIN, merges: 3, checkedMerges: 3 })),
    ).toBeUndefined();
  });

  it("returns undefined when there are zero new merges", () => {
    expect(integrationCheckDue(base({ everyMerges: 1, merges: 2, checkedMerges: 2 }))).toBeUndefined();
  });

  it("prefers merges when both thresholds are satisfied", () => {
    expect(
      integrationCheckDue(base({ everyMerges: 2, everyMinutes: 5, since: 0, now: 5 * MIN, merges: 4, checkedMerges: 2 })),
    ).toBe("merges");
  });

  it("returns minutes when only the time threshold is satisfied", () => {
    expect(
      integrationCheckDue(base({ everyMerges: 10, everyMinutes: 5, since: 0, now: 5 * MIN, merges: 3, checkedMerges: 2 })),
    ).toBe("minutes");
  });

  it("returns undefined while a check is running", () => {
    expect(
      integrationCheckDue(base({ everyMerges: 1, merges: 5, checkedMerges: 0, running: true })),
    ).toBeUndefined();
    expect(
      integrationCheckDue(base({ everyMinutes: 1, since: 0, now: MIN, merges: 1, running: true })),
    ).toBeUndefined();
  });

  it("returns undefined when neither schedule field is set", () => {
    expect(integrationCheckDue(base({ merges: 10 }))).toBeUndefined();
  });

  it("measures time from lastCheckAt after a prior check", () => {
    expect(
      integrationCheckDue(base({ everyMinutes: 10, since: 0, lastCheckAt: 5 * MIN, now: 14 * MIN, merges: 2, checkedMerges: 1 })),
    ).toBeUndefined();
    expect(
      integrationCheckDue(base({ everyMinutes: 10, since: 0, lastCheckAt: 5 * MIN, now: 15 * MIN, merges: 2, checkedMerges: 1 })),
    ).toBe("minutes");
  });
});

describe("msUntilTimeDue", () => {
  it("returns undefined when everyMinutes is unset", () => {
    expect(msUntilTimeDue({ since: 0, now: 0 })).toBeUndefined();
  });

  it("counts down from since when no check ran yet", () => {
    expect(msUntilTimeDue({ everyMinutes: 10, since: 1_000, now: 1_000 + 3 * MIN })).toBe(7 * MIN);
  });

  it("counts down from lastCheckAt after a prior check", () => {
    expect(msUntilTimeDue({ everyMinutes: 10, since: 0, lastCheckAt: 5 * MIN, now: 8 * MIN })).toBe(7 * MIN);
  });

  it("clamps to zero when the time threshold is already due", () => {
    expect(msUntilTimeDue({ everyMinutes: 5, since: 0, now: 10 * MIN })).toBe(0);
  });
});
