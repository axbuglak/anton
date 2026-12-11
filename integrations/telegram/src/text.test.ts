import { describe, expect, it } from "vitest";
import { splitMessage, toPlainText } from "./text.js";

describe("splitMessage", () => {
  it("keeps a short text in one piece", () => {
    expect(splitMessage("hello")).toEqual(["hello"]);
  });

  it("never exceeds the limit and loses no word", () => {
    const text = Array.from({ length: 2000 }, (_, index) => `word${String(index)}`).join(" ");
    const pieces = splitMessage(text, 4096);
    expect(pieces.length).toBeGreaterThan(1);
    for (const piece of pieces) expect(piece.length).toBeLessThanOrEqual(4096);
    expect(pieces.join(" ").split(/\s+/)).toEqual(text.split(/\s+/));
  });

  it("prefers a paragraph break over a hard cut", () => {
    const first = "a".repeat(3000);
    const text = `${first}\n\n${"b".repeat(3000)}`;
    expect(splitMessage(text, 4096)).toEqual([first, "b".repeat(3000)]);
  });

  it("cuts a text without any space hard, and never inside a surrogate pair", () => {
    const text = `${"x".repeat(4095)}\u{1F600}${"y".repeat(10)}`;
    const pieces = splitMessage(text, 4096);
    expect(pieces[0]).toBe("x".repeat(4095));
    expect(pieces.join("")).toBe(text);
  });

  it("returns nothing for an empty or blank text", () => {
    expect(splitMessage("")).toEqual([]);
    expect(splitMessage("   \n ")).toEqual([]);
  });
});

describe("toPlainText", () => {
  it("removes control and bidi characters but keeps newlines and tabs", () => {
    expect(toPlainText("a\u0000b‮c\nd\te​f")).toBe("abc\nd\tef");
  });
});
