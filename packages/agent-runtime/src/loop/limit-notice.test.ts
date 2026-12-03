import { describe, expect, it } from "vitest";
import { buildLimitNotice, composeLimitText } from "./limit-notice.js";
import { DEFAULT_AGENT_LIMITS } from "./limits.js";

describe("buildLimitNotice", () => {
  it("names the round limit with its number", () => {
    expect(buildLimitNotice("max_tool_rounds", { ...DEFAULT_AGENT_LIMITS, maxToolRounds: 3 })).toBe(
      "I stopped because I reached the limit of 3 tool rounds. What I have so far is above.",
    );
  });

  it("names the execution limit with its number", () => {
    expect(
      buildLimitNotice("max_tool_executions", { ...DEFAULT_AGENT_LIMITS, maxToolExecutions: 5 }),
    ).toBe(
      "I stopped because I reached the limit of 5 tool executions. What I have so far is above.",
    );
  });

  it("states the time limit in whole seconds", () => {
    expect(
      buildLimitNotice("max_wall_clock", { ...DEFAULT_AGENT_LIMITS, maxWallClockMs: 90_000 }),
    ).toBe(
      "I stopped because I reached the time limit of 90 seconds. What I have so far is above.",
    );
  });
});

describe("composeLimitText", () => {
  const notice = "NOTICE";

  it("is the notice alone when the round had no text", () => {
    expect(composeLimitText("", notice, 100)).toBe(notice);
  });

  it("puts the round text, a blank line and the notice together", () => {
    expect(composeLimitText("words", notice, 100)).toBe("words\n\nNOTICE");
  });

  it("cuts the round text so the whole fits, and never cuts the notice", () => {
    const text = composeLimitText("a".repeat(500), notice, 20);
    expect(text).toHaveLength(20);
    expect(text.endsWith("\n\nNOTICE")).toBe(true);
  });

  it("does not split a surrogate pair", () => {
    // Room for 5 units after the notice: the pair at units 4 and 5 does not fit whole.
    const text = composeLimitText("abc\u{1F600}\u{1F600}", notice, notice.length + 2 + 4);
    expect(text).toBe("abc\n\nNOTICE");
    expect(text).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
  });

  it("drops the round text when even the notice does not leave room", () => {
    expect(composeLimitText("words", notice, notice.length + 1)).toBe(notice);
  });
});
