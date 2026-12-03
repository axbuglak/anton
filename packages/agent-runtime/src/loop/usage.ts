import type { Usage } from "@anton/domain";

/** Sums two optional usage reports. Null means "nothing reported", never zero. */
export function addUsage(total: Usage | null, reported: Usage | null): Usage | null {
  if (reported === null) return total;
  if (total === null) return reported;
  const costUsd = sumCost(total.costUsd, reported.costUsd);
  return {
    inputTokens: total.inputTokens + reported.inputTokens,
    outputTokens: total.outputTokens + reported.outputTokens,
    ...(costUsd === undefined ? {} : { costUsd }),
  };
}

function sumCost(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return a + b;
}
