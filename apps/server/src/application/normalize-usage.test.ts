import { describe, expect, it } from "vitest";
import { normalizeUsage } from "./normalize-usage.js";

describe("normalizeUsage", () => {
  it("gives zeros and no cost for null", () => {
    expect(normalizeUsage(null)).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it("passes valid usage through", () => {
    expect(normalizeUsage({ inputTokens: 12, outputTokens: 34, costUsd: 0.5 })).toEqual({
      inputTokens: 12,
      outputTokens: 34,
      costUsd: 0.5,
    });
  });

  it.each([
    ["negative", -1],
    ["NaN", Number.NaN],
    ["a float", 1.5],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["beyond the safe integer range", Number.MAX_SAFE_INTEGER + 1],
    ["huge", 1e300],
  ])("zeroes a token count that is %s", (_name, value) => {
    expect(normalizeUsage({ inputTokens: value, outputTokens: value })).toEqual({
      inputTokens: 0,
      outputTokens: 0,
    });
  });

  it("keeps the largest safe integer and zero", () => {
    expect(normalizeUsage({ inputTokens: Number.MAX_SAFE_INTEGER, outputTokens: 0 })).toEqual({
      inputTokens: Number.MAX_SAFE_INTEGER,
      outputTokens: 0,
    });
  });

  it("normalizes each count on its own", () => {
    expect(normalizeUsage({ inputTokens: -5, outputTokens: 7 })).toEqual({
      inputTokens: 0,
      outputTokens: 7,
    });
  });

  it("keeps a zero cost", () => {
    expect(normalizeUsage({ inputTokens: 1, outputTokens: 1, costUsd: 0 }).costUsd).toBe(0);
  });

  it.each([-0.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "omits the cost key for %s",
    (costUsd) => {
      const result = normalizeUsage({ inputTokens: 1, outputTokens: 2, costUsd });

      expect(result).toEqual({ inputTokens: 1, outputTokens: 2 });
      expect("costUsd" in result).toBe(false);
    },
  );

  it("omits the cost key when the provider reported none", () => {
    expect("costUsd" in normalizeUsage({ inputTokens: 1, outputTokens: 2 })).toBe(false);
  });
});
