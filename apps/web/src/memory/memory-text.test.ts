import { describe, expect, it } from "vitest";
import { checkMemoryDraft } from "./memory-text.js";

describe("checkMemoryDraft", () => {
  it("normalizes whitespace and accepts a valid text", () => {
    expect(checkMemoryDraft("  Anton   likes\n tea ")).toEqual({
      ok: true,
      value: "Anton likes tea",
    });
  });

  it.each([
    ["too short", "ab"],
    ["too long", "x".repeat(1001)],
    ["a control character", "hello\u0007world"],
    ["a bidi control", "hello‮world"],
    ["a zero-width character", "hello​world"],
  ])("refuses %s", (_name, text) => {
    expect(checkMemoryDraft(text).ok).toBe(false);
  });

  it("counts code points, not UTF-16 units", () => {
    expect(checkMemoryDraft("😀".repeat(1000)).ok).toBe(true);
    expect(checkMemoryDraft("😀".repeat(1001)).ok).toBe(false);
  });
});
