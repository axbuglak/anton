import { describe, expect, it } from "vitest";
import {
  AGENT_LIMIT_RANGES,
  DEFAULT_AGENT_LIMITS,
  assertValidLimits,
  type AgentLimits,
} from "./limits.js";

const NAMES = Object.keys(AGENT_LIMIT_RANGES) as (keyof AgentLimits)[];

function validate(overrides: Partial<Record<keyof AgentLimits, unknown>>): () => void {
  const limits = { ...DEFAULT_AGENT_LIMITS, ...overrides } as AgentLimits;
  return () => {
    assertValidLimits(limits);
  };
}

describe("assertValidLimits", () => {
  it("accepts the defaults", () => {
    expect(validate({})).not.toThrow();
  });

  it("keeps the loop retry opt-in: the gateway adapter already retries", () => {
    expect(DEFAULT_AGENT_LIMITS.maxTransientRetries).toBe(0);
  });

  it.each(NAMES)("accepts the lowest and highest value of %s", (name) => {
    const { min, max } = AGENT_LIMIT_RANGES[name];
    expect(validate({ [name]: min })).not.toThrow();
    expect(validate({ [name]: max })).not.toThrow();
  });

  it.each(NAMES)("rejects a value just outside the range of %s", (name) => {
    const { min, max } = AGENT_LIMIT_RANGES[name];
    expect(validate({ [name]: min - 1 })).toThrow(RangeError);
    expect(validate({ [name]: max + 1 })).toThrow(RangeError);
  });

  it.each([1.5, Number.NaN, Number.POSITIVE_INFINITY, "3", null, undefined])(
    "rejects %s",
    (bad) => {
      expect(validate({ maxToolRounds: bad })).toThrow(RangeError);
    },
  );

  it("throws a fixed message that echoes no value", () => {
    expect(validate({ maxToolRounds: 999 })).toThrow("Agent limits are invalid.");
  });
});
