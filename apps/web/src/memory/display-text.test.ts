import { describe, expect, it } from "vitest";
import { DISPLAY_LIMITS, displayText, formatTimestamp } from "./display-text.js";

describe("displayText", () => {
  it("turns line and tab characters into spaces", () => {
    expect(displayText("a\nb\tc\r\nd e", 100)).toBe("a b c  d e");
  });

  it("replaces bidi controls and control characters with a visible mark", () => {
    expect(displayText("a‮b⁦c\u0007d", 100)).toBe("a�b�c�d");
  });

  it("shows zero-width and other invisible characters as a visible mark", () => {
    expect(displayText("a\u200Bb\u2060c\uFEFFd", 100)).toBe("a\uFFFDb\uFFFDc\uFFFDd");
    expect(displayText("soft\u00ADhyphen", 100)).toBe("soft\uFFFDhyphen");
    expect(displayText("a\u2061b\u180Ec\u034Fd", 100)).toBe("a\uFFFDb\uFFFDc\uFFFDd");
  });

  it("shows tag characters, Hangul fillers and the blank Braille pattern as marks", () => {
    expect(displayText("a\u{E0041}\u{E0042}b", 100)).toBe("a\uFFFD\uFFFDb");
    expect(displayText("a\u115F\u1160\u3164\uFFA0\u2800b", 100)).toBe(
      "a\uFFFD\uFFFD\uFFFD\uFFFD\uFFFDb",
    );
  });

  it("shows variation selectors after a letter as marks but keeps one after an emoji", () => {
    expect(displayText("a\uFE0Fb\u{E0100}c", 100)).toBe("a\uFFFDb\uFFFDc");
    expect(displayText("\u2764\uFE0F", 100)).toBe("\u2764\uFE0F");
  });

  it("keeps a non-joiner inside a Persian word and a joiner inside a family emoji", () => {
    const persian = "\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645";
    expect(displayText(persian, 100)).toBe(persian);
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    expect(displayText(family, 100)).toBe(family);
  });

  it("marks a joiner at the edge of a word or after a space", () => {
    expect(displayText("a \u200Db\u200C", 100)).toBe("a \uFFFDb\uFFFD");
  });

  it("cuts stacked combining marks to three", () => {
    const zalgo = `a${"\u0301".repeat(50)}b`;
    expect(displayText(zalgo, 100)).toBe("a\u0301\u0301\u0301b");
  });

  it("cuts a very long line to the limit with an ellipsis, without splitting a surrogate pair", () => {
    const text = displayText("😀".repeat(100_000), DISPLAY_LIMITS.snippet);
    expect(Array.from(text)).toHaveLength(DISPLAY_LIMITS.snippet + 1);
    expect(text.endsWith("…")).toBe(true);
    expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("leaves a short clean value as it is", () => {
    expect(displayText("Projects/Plan.md", 100)).toBe("Projects/Plan.md");
  });
});

describe("formatTimestamp", () => {
  it("shows UTC minutes", () => {
    expect(formatTimestamp("2026-03-01T10:20:30.000Z")).toBe("2026-03-01 10:20 UTC");
  });

  it("does not echo an unreadable value", () => {
    expect(formatTimestamp("<img onerror=x>")).toBe("unknown time");
  });
});
