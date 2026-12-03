import { DEFAULT_RUN_RESULT_BUDGET_CHARS } from "./contracts.js";
import type { ResultBudget } from "./contracts.js";

/** One budget per run, shared by every tool call of that run (P3-04 creates it). */
export function createResultBudget(total: number = DEFAULT_RUN_RESULT_BUDGET_CHARS): ResultBudget {
  if (!Number.isInteger(total) || total < 0) {
    throw new RangeError("The result budget must be a non-negative integer.");
  }
  let used = 0;
  return {
    remaining: () => total - used,
    consume(characters) {
      // A bad count must not corrupt the budget: ignore it instead of going negative or NaN.
      if (!Number.isFinite(characters) || characters <= 0) return;
      used = Math.min(total, used + characters);
    },
  };
}
