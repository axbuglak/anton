import { describe, expect, it } from "vitest";
import { createSystemClock } from "./system-clock.js";

describe("createSystemClock", () => {
  it("returns the current time", () => {
    const before = Date.now();
    const reading = createSystemClock().now().getTime();
    const after = Date.now();

    expect(reading).toBeGreaterThanOrEqual(before);
    expect(reading).toBeLessThanOrEqual(after);
  });
});
