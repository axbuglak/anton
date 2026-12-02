import { describe, expect, it } from "vitest";
import { SendMessageError } from "./chat-errors.js";
import { MAX_USER_TEXT_LENGTH } from "./chat-limits.js";
import { validateUserText } from "./validate-user-text.js";

function expectInvalid(raw: unknown): SendMessageError {
  try {
    validateUserText(raw);
  } catch (error) {
    expect(error).toBeInstanceOf(SendMessageError);
    expect((error as SendMessageError).code).toBe("invalid_text");
    return error as SendMessageError;
  }
  throw new Error("expected validateUserText to throw");
}

describe("validateUserText", () => {
  it("returns the trimmed text", () => {
    expect(validateUserText("  hello \n")).toBe("hello");
  });

  it.each([
    ["empty", ""],
    ["whitespace only", " \n\t\r "],
    ["NUL", "a\u0000b"],
    ["C0 control", "a\u0007b"],
    ["DEL", "a\u007fb"],
    ["C1 control start", "a\u0080b"],
    ["C1 control end", "a\u009fb"],
    ["lone high surrogate", "a\ud83db"],
    ["lone high surrogate at end", "a\ud83d"],
    ["lone low surrogate", "a\ude00b"],
    ["reversed pair", "\ude00\ud83d"],
    ["right-to-left override", "a\u202eb"],
    ["zero-width space", "a\u200bb"],
    ["byte order mark inside", "a\ufeffb"],
    ["bidi isolate", "a\u2066b"],
    ["tag character", "a\u{e0041}b"],
    ["tag block end", "a\u{e007f}b"],
  ])("rejects %s", (_name, raw) => {
    expectInvalid(raw);
  });

  it.each([null, undefined, 42, {}, ["a"], true])("rejects non-string %j", (raw) => {
    expectInvalid(raw);
  });

  it.each([
    ["newline, carriage return and tab inside", "a\nb\r\nc\td"],
    ["line and paragraph separators", "a b c"],
    ["an astral character", "pair \u{1f600} ok"],
    ["Cyrillic and German", "Привіт, Grüße"],
    ["a non-breaking space inside", "a b"],
  ])("accepts %s", (_name, raw) => {
    expect(validateUserText(raw)).toBe(raw);
  });

  it("accepts exactly the maximum length and rejects one more", () => {
    expect(validateUserText("a".repeat(MAX_USER_TEXT_LENGTH))).toHaveLength(MAX_USER_TEXT_LENGTH);
    expectInvalid("a".repeat(MAX_USER_TEXT_LENGTH + 1));
  });

  it("measures the length after trimming", () => {
    const padded = ` ${"a".repeat(MAX_USER_TEXT_LENGTH)} `;

    expect(validateUserText(padded)).toHaveLength(MAX_USER_TEXT_LENGTH);
  });

  it("counts UTF-16 code units, so astral characters count twice", () => {
    expect(validateUserText("\u{1f600}".repeat(MAX_USER_TEXT_LENGTH / 2))).toHaveLength(
      MAX_USER_TEXT_LENGTH,
    );
    expectInvalid("\u{1f600}".repeat(MAX_USER_TEXT_LENGTH / 2 + 1));
  });

  it("throws only the fixed message, never the caller text", () => {
    const error = expectInvalid("SECRET-MARKER\u0000");

    expect(error.message).toBe("The message text is not valid.");
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain("SECRET-MARKER");
  });
});
