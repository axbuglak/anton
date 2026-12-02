import type { RunUsage, Usage } from "@anton/domain";

/**
 * Makes provider usage fit the event schema: a token count that is not a non-negative safe integer
 * becomes 0, `costUsd` is kept only if finite and >= 0, and null gives 0 and 0.
 */
export function normalizeUsage(usage: Usage | null): RunUsage {
  if (usage === null) {
    return { inputTokens: 0, outputTokens: 0 };
  }
  const normalized = {
    inputTokens: tokenCount(usage.inputTokens),
    outputTokens: tokenCount(usage.outputTokens),
  };
  return isValidCost(usage.costUsd) ? { ...normalized, costUsd: usage.costUsd } : normalized;
}

function tokenCount(value: number): number {
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function isValidCost(value: number | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}
