import { describe, expect, it } from "vitest";
import {
  EMOJI_SEQUENCES,
  HIDDEN_CODE_POINTS,
  LEGITIMATE_TEXTS,
  textWith,
} from "./testing/hidden-text.js";
import { hasForbiddenCharacter, hasVisibleCharacter, isSafeVisibleText } from "./text-safety.js";

describe("hasForbiddenCharacter", () => {
  it.each(HIDDEN_CODE_POINTS)("rejects %s", (_label, codePoint) => {
    expect(hasForbiddenCharacter(textWith(codePoint))).toBe(true);
  });

  it.each(HIDDEN_CODE_POINTS)("rejects %s even when it is the only character", (_l, codePoint) => {
    expect(hasForbiddenCharacter(String.fromCodePoint(codePoint))).toBe(true);
  });

  it("rejects a hidden character mixed into otherwise normal text", () => {
    expect(hasForbiddenCharacter("Search the notes\u{200b} in the vault")).toBe(true);
    expect(hasForbiddenCharacter("Suche in Büchern\u{e0049}\u{e0067}")).toBe(true);
  });

  it("rejects a lone surrogate but accepts a valid surrogate pair", () => {
    expect(hasForbiddenCharacter("a\ud800b")).toBe(true);
    expect(hasForbiddenCharacter("a\udc00b")).toBe(true);
    expect(hasForbiddenCharacter("a🔍b")).toBe(false);
  });

  it.each(LEGITIMATE_TEXTS)("accepts %j", (text) => {
    expect(hasForbiddenCharacter(text)).toBe(false);
  });

  it.each(EMOJI_SEQUENCES)(
    "rejects the emoji sequence %j (joiner or variation selector)",
    (text) => {
      expect(hasForbiddenCharacter(text)).toBe(true);
    },
  );
});

describe("hasVisibleCharacter", () => {
  it("is false for empty text, whitespace and separators", () => {
    for (const text of ["", " ", "\n\t ", "\u{a0}", "\u{2003}", "\u{3000}"]) {
      expect(hasVisibleCharacter(text)).toBe(false);
    }
  });

  it("is true when any letter, digit or symbol is present", () => {
    expect(hasVisibleCharacter(" a ")).toBe(true);
    expect(hasVisibleCharacter("\n\u{1f50d}")).toBe(true);
  });
});

describe("isSafeVisibleText", () => {
  it("rejects invisible-only text", () => {
    for (const codePoint of [0x200b, 0x3164, 0x2060, 0xfeff, 0xe0049, 0xfe0f]) {
      expect(isSafeVisibleText(String.fromCodePoint(codePoint))).toBe(false);
      expect(isSafeVisibleText(` ${String.fromCodePoint(codePoint)} `)).toBe(false);
    }
  });

  it("accepts visible text", () => {
    expect(isSafeVisibleText("Search notes.")).toBe(true);
  });
});
