import { describe, expect, it } from "vitest";
import { splitText } from "./split-text.js";

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe("splitText", () => {
  it("returns no chunks for empty text", () => {
    expect(splitText("", 10)).toEqual([]);
  });

  it("returns one chunk when the text fits exactly", () => {
    expect(splitText("abcd", 4)).toEqual(["abcd"]);
  });

  it("splits at the limit and keeps the remainder", () => {
    expect(splitText("abcde", 4)).toEqual(["abcd", "e"]);
  });

  it("splits into equal chunks at a multiple of the limit", () => {
    expect(splitText("abcdefgh", 4)).toEqual(["abcd", "efgh"]);
  });

  it("moves the cut back when it falls inside a surrogate pair", () => {
    const text = "abc\u{1f600}def";

    expect(splitText(text, 4)).toEqual(["abc", "\u{1f600}de", "f"]);
  });

  it("keeps a pair that ends exactly at the cut", () => {
    expect(splitText("ab\u{1f600}cd", 4)).toEqual(["ab\u{1f600}", "cd"]);
  });

  it("splits an emoji-only string into whole characters", () => {
    const text = "\u{1f600}".repeat(5);

    expect(splitText(text, 3)).toEqual(Array.from({ length: 5 }, () => "\u{1f600}"));
    expect(splitText(text, 2)).toEqual(Array.from({ length: 5 }, () => "\u{1f600}"));
  });

  it("handles a 40_000 character text with max 16_384", () => {
    const text = "x".repeat(40_000);
    const chunks = splitText(text, 16_384);

    expect(chunks.map((chunk) => chunk.length)).toEqual([16_384, 16_384, 7_232]);
    expect(chunks.join("")).toBe(text);
  });

  it("reassembles mixed text and never exceeds the limit or cuts a pair", () => {
    const text = "a\u{1f600}bc\u{1f4a9}\u{1f4a9}def\u{1f600}".repeat(50);
    for (const maxLength of [2, 3, 5, 7, 16]) {
      const chunks = splitText(text, maxLength);

      expect(chunks.join("")).toBe(text);
      for (const chunk of chunks) {
        expect(chunk.length).toBeLessThanOrEqual(maxLength);
        expect(LONE_SURROGATE.test(chunk)).toBe(false);
      }
    }
  });

  it.each([1, 0, -1, 2.5, Number.NaN])("throws a fixed error for maxLength %s", (maxLength) => {
    expect(() => splitText("abc", maxLength)).toThrow(
      "maxLength must be an integer of at least 2.",
    );
  });
});
