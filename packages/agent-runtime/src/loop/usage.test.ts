import { describe, expect, it } from "vitest";
import { addUsage } from "./usage.js";

describe("addUsage", () => {
  it("stays null while nothing was reported", () => {
    expect(addUsage(null, null)).toBeNull();
  });

  it("takes the first report as is", () => {
    expect(addUsage(null, { inputTokens: 3, outputTokens: 4 })).toEqual({
      inputTokens: 3,
      outputTokens: 4,
    });
  });

  it("keeps the total when a round reports nothing", () => {
    const total = { inputTokens: 3, outputTokens: 4 };
    expect(addUsage(total, null)).toBe(total);
  });

  it("sums tokens and cost", () => {
    expect(
      addUsage(
        { inputTokens: 1, outputTokens: 2, costUsd: 0.5 },
        { inputTokens: 10, outputTokens: 20, costUsd: 0.25 },
      ),
    ).toEqual({ inputTokens: 11, outputTokens: 22, costUsd: 0.75 });
  });

  it("keeps the cost of the one round that reported it, and adds none when none did", () => {
    expect(
      addUsage(
        { inputTokens: 1, outputTokens: 1 },
        { inputTokens: 1, outputTokens: 1, costUsd: 2 },
      ),
    ).toEqual({ inputTokens: 2, outputTokens: 2, costUsd: 2 });
    expect(
      addUsage({ inputTokens: 1, outputTokens: 1 }, { inputTokens: 1, outputTokens: 1 }),
    ).toEqual({
      inputTokens: 2,
      outputTokens: 2,
    });
  });
});
