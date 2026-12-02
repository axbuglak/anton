import { describe, expect, it } from "vitest";
import { LIVE_NOT_RUN_NOTICE, parseLiveFlag } from "./live-flag.mjs";

describe("parseLiveFlag", () => {
  it("runs only for exactly 1", () => {
    expect(parseLiveFlag("1")).toBe("run");
  });

  it.each([undefined, "", "0"])("skips for %j", (value) => {
    expect(parseLiveFlag(value)).toBe("skip");
  });

  it.each(["true", "yes", "TRUE", "2", " 1", "1 "])("fails clearly for %j", (value) => {
    expect(() => parseLiveFlag(value)).toThrow("ANTON_LIVE_TESTS must be 1 to run live tests");
  });

  it("has a notice that says the live tests were not run", () => {
    expect(LIVE_NOT_RUN_NOTICE).toBe("live tests NOT run (set ANTON_LIVE_TESTS=1)");
  });
});
