import { describe, expect, it } from "vitest";
import { clampServerRetryMs, computeBackoffMs } from "./backoff.js";

const OPTIONS = { baseMs: 500, maxMs: 15_000 };

describe("computeBackoffMs", () => {
  it.each([
    [0, 500],
    [1, 1000],
    [4, 8000],
    [5, 15_000],
    [20, 15_000],
  ])("uses a ceiling for attempt %i of %i ms", (attempt, ceiling) => {
    expect(computeBackoffMs(attempt, { ...OPTIONS, random: () => 0.999999 })).toBeCloseTo(
      ceiling,
      -1,
    );
    expect(computeBackoffMs(attempt, { ...OPTIONS, random: () => 0 })).toBe(0);
    expect(computeBackoffMs(attempt, { ...OPTIONS, random: () => 0.5 })).toBe(ceiling / 2);
  });

  it("honours a different base", () => {
    expect(computeBackoffMs(1, { baseMs: 2000, maxMs: 15_000, random: () => 1 })).toBe(4000);
  });
});

describe("clampServerRetryMs", () => {
  it.each([
    [0, 250],
    [249, 250],
    [3000, 3000],
    [30_000, 30_000],
    [9_999_999, 30_000],
  ])("clamps %i to %i", (value, expected) => {
    expect(clampServerRetryMs(value)).toBe(expected);
  });
});
