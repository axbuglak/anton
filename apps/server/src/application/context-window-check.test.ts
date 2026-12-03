import { describe, expect, it } from "vitest";
import {
  ASSUMED_CONTEXT_WINDOW_TOKENS,
  RESULT_CHARS_PER_TOKEN,
  checkContextWindowFit,
} from "./context-window-check.js";

describe("checkContextWindowFit", () => {
  it("accepts the shipped defaults", () => {
    expect(checkContextWindowFit({ budgetTokens: 60_000, runResultBudgetChars: 200_000 })).toEqual({
      fits: true,
      worstCaseTokens: 60_000 + Math.ceil(200_000 / RESULT_CHARS_PER_TOKEN),
      assumedWindowTokens: ASSUMED_CONTEXT_WINDOW_TOKENS,
    });
  });

  it("fits at exactly the assumed window and not one token over", () => {
    const resultChars = 30_000;
    const resultTokens = Math.ceil(resultChars / RESULT_CHARS_PER_TOKEN);

    expect(
      checkContextWindowFit({
        budgetTokens: ASSUMED_CONTEXT_WINDOW_TOKENS - resultTokens,
        runResultBudgetChars: resultChars,
      }).fits,
    ).toBe(true);
    expect(
      checkContextWindowFit({
        budgetTokens: ASSUMED_CONTEXT_WINDOW_TOKENS - resultTokens + 1,
        runResultBudgetChars: resultChars,
      }).fits,
    ).toBe(false);
  });

  it("flags a high budget combined with a high result budget", () => {
    const check = checkContextWindowFit({
      budgetTokens: 500_000,
      runResultBudgetChars: 2_000_000,
    });

    expect(check.fits).toBe(false);
    expect(check.worstCaseTokens).toBeGreaterThan(ASSUMED_CONTEXT_WINDOW_TOKENS);
  });
});
