import { describe, expect, it } from "vitest";
import { hasVisibleCharacters, stripInvisibleCharacters } from "./title-text.js";

describe("hasVisibleCharacters", () => {
  it.each([
    ["empty", ""],
    ["spaces and tabs", " \t\n "],
    ["zero-width space, joiner and non-joiner", "​‌‍"],
    ["bidi override and isolates", "‮⁦⁩‏؜"],
    ["byte order mark and word joiner", "﻿⁠"],
    ["Hangul and Khmer fillers", "ㅤﾠᅟᅠ឴"],
    ["blank Braille pattern", "⠀"],
    ["variation selector and tag characters", "️\u{E0020}"],
    ["no-break and line separators", "   "],
  ])("is false for %s", (_name, text) => {
    expect(hasVisibleCharacters(text)).toBe(false);
  });

  it.each(["a", "​x​", "Привіт", "‮abc", "😀", "⠀a"])("is true for %j", (text) => {
    expect(hasVisibleCharacters(text)).toBe(true);
  });
});

describe("stripInvisibleCharacters", () => {
  it("removes invisible characters and keeps the rest", () => {
    expect(stripInvisibleCharacters("a​b ‮c⠀")).toBe("abc");
  });
});
