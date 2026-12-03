/**
 * The model's real window is unknown until the live check (docs/live-checks.md). 200,000 tokens is
 * the common size of current Claude models and only drives a start-up warning, never a refusal.
 */
export const ASSUMED_CONTEXT_WINDOW_TOKENS = 200_000;

/** Tool results are mostly JSON and code, so a token covers about three characters at worst. */
export const RESULT_CHARS_PER_TOKEN = 3;

export interface ContextWindowCheck {
  readonly fits: boolean;
  readonly worstCaseTokens: number;
  readonly assumedWindowTokens: number;
}

/**
 * The history budget is not re-applied per round (ADR-0024), so the first request can use the whole
 * budget and the tool results of the run come on top of it. This is that sum against the window.
 */
export function checkContextWindowFit(settings: {
  readonly budgetTokens: number;
  readonly runResultBudgetChars: number;
}): ContextWindowCheck {
  const worstCaseTokens =
    settings.budgetTokens + Math.ceil(settings.runResultBudgetChars / RESULT_CHARS_PER_TOKEN);
  return {
    fits: worstCaseTokens <= ASSUMED_CONTEXT_WINDOW_TOKENS,
    worstCaseTokens,
    assumedWindowTokens: ASSUMED_CONTEXT_WINDOW_TOKENS,
  };
}
