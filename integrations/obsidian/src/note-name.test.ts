import { describe, expect, it } from "vitest";
import { IGNORED_NAME } from "./ignored-names.js";
import { FALLBACK_NOTE_STEM, MAX_NOTE_STEM_BYTES, sanitizeNoteStem } from "./note-name.js";

describe("sanitizeNoteStem", () => {
  it.each([
    ["Plain title", "Plain title"],
    ["a/b", "a-b"],
    ["a\\b", "a-b"],
    ["../../etc/passwd", "-..-etc-passwd"],
    ["..", FALLBACK_NOTE_STEM],
    [".", FALLBACK_NOTE_STEM],
    [".hidden", "hidden"],
    ["...dots", "dots"],
    ["trailing dots...", "trailing dots"],
    ["trailing space   ", "trailing space"],
    ["", FALLBACK_NOTE_STEM],
    ["   ", FALLBACK_NOTE_STEM],
    ["\0\0", FALLBACK_NOTE_STEM],
    ["nul\0byte", "nul byte"],
    ["tab\tand\nnewline", "tab and newline"],
    ["CON", "CON_"],
    ["con.txt", "con_.txt"],
    ["Lpt1", "Lpt1_"],
    ["COM9", "COM9_"],
    ["console", "console"],
    ['a:b*c?d"e<f>g|h', "a-b-c-d-e-f-g-h"],
    ["Note #1 [x] ^y", "Note -1 -x- -y"],
    ["100%2fdone", "100-2fdone"],
    ["rtl‮evil.md", "rtlevil.md"],
    ["zero​width﻿", "zerowidth"],
    ["line sep", "line sep"],
  ])("maps %j to %j", (input, expected) => {
    expect(sanitizeNoteStem(input)).toBe(expected);
  });

  it("normalizes NFD to NFC", () => {
    const decomposed = "Café";
    expect(sanitizeNoteStem(decomposed)).toBe("Café");
    expect(sanitizeNoteStem(decomposed)).toBe(sanitizeNoteStem("Café"));
  });

  it("keeps emoji and other scripts whole", () => {
    expect(sanitizeNoteStem("Идея 🌱 plan")).toBe("Идея 🌱 plan");
  });

  it("caps by UTF-8 bytes and never splits a code point", () => {
    for (const unit of ["a", "é", "日", "🌱"]) {
      const stem = sanitizeNoteStem(unit.repeat(500));
      expect(Buffer.byteLength(stem, "utf8")).toBeLessThanOrEqual(MAX_NOTE_STEM_BYTES);
      expect(stem).not.toContain("�");
      expect(stem.length).toBeGreaterThan(0);
      expect(Array.from(stem).every((character) => character === unit)).toBe(true);
    }
  });

  it("drops lone surrogates", () => {
    expect(sanitizeNoteStem("a\ud800b")).toBe("ab");
  });

  it("is idempotent", () => {
    for (const input of ["../x", "CON", ".a.", "Café ‮", "x".repeat(300)]) {
      const once = sanitizeNoteStem(input);
      expect(sanitizeNoteStem(once)).toBe(once);
    }
  });

  it.each([
    "x (conflicted copy)",
    "a.sync-conflict-20260101",
    "~$lock",
    "~$",
    "file.icloud",
    ".~lock.x",
    "a.tmp-1",
    "x.tmp",
    "note~",
    ".#emacs",
    "a.swp",
    ".sb-123",
    ".goutputstream-x",
  ])("produces a name the watcher accepts for %j", (title) => {
    const name = `${sanitizeNoteStem(title)}.md`;
    expect(IGNORED_NAME.test(name)).toBe(false);
  });

  it("is idempotent and NFC over a table of hostile inputs", () => {
    const table = [
      "e\u200d\u0301",
      "a\u0000\u0301b",
      "\u202e\u0301x",
      "Cafe\u0301\u200b\u0301",
      "x (conflicted copy) (conflicted copy)",
      "~$~$a",
      "..a..",
      " . x . ",
      "🌱".repeat(80),
      "e\u0301".repeat(80),
      "CON.",
      "con . txt",
      "a\ud800\u0301",
    ];
    for (const input of table) {
      const once = sanitizeNoteStem(input);
      expect(sanitizeNoteStem(once)).toBe(once);
      expect(once).toBe(once.normalize("NFC"));
      expect(once.length).toBeGreaterThan(0);
      expect(IGNORED_NAME.test(`${once}.md`)).toBe(false);
    }
  });
});
