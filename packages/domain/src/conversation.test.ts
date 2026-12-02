import { describe, expect, it } from "vitest";
import { MAX_TITLE_LENGTH, normalizeTitle } from "./conversation.js";
import { RepositoryError } from "./repository-errors.js";

function expectInvalidTitle(raw: unknown): void {
  expect(() => normalizeTitle(raw as string)).toThrow(RepositoryError);
  expect(() => normalizeTitle(raw as string)).toThrow(
    expect.objectContaining({ code: "invalid_title" }),
  );
}

describe("normalizeTitle", () => {
  it("trims surrounding whitespace", () => {
    expect(normalizeTitle("  Trip plan \n")).toBe("Trip plan");
  });

  it("rejects an empty title", () => {
    expectInvalidTitle("");
  });

  it("rejects a whitespace-only title", () => {
    expectInvalidTitle(" \t\n ");
  });

  it("accepts exactly the maximum length", () => {
    const title = "a".repeat(MAX_TITLE_LENGTH);

    expect(normalizeTitle(title)).toBe(title);
  });

  it("rejects one character over the maximum", () => {
    expectInvalidTitle("a".repeat(MAX_TITLE_LENGTH + 1));
  });

  it("measures the length after trimming", () => {
    const title = "a".repeat(MAX_TITLE_LENGTH);

    expect(normalizeTitle(`  ${title}  `)).toBe(title);
  });

  it.each([
    ["a number", 5],
    ["null", null],
    ["undefined", undefined],
    ["an object", { toString: () => "title" }],
    ["an array", ["title"]],
  ])("rejects %s without a TypeError", (_label, raw) => {
    expectInvalidTitle(raw);
  });

  it.each([
    ["NUL", "a\u0000b"],
    ["a newline inside", "a\nb"],
    ["a tab inside", "a\tb"],
    ["escape", "a\u001Bb"],
    ["DEL", "a\u007Fb"],
    ["line separator", "a\u2028b"],
    ["paragraph separator", "a\u2029b"],
    ["a lone high surrogate", "a\uD800b"],
    ["a lone low surrogate", "a\uDC00b"],
  ])("rejects %s", (_label, raw) => {
    expectInvalidTitle(raw);
  });

  it("accepts a surrogate pair and non-Latin text", () => {
    expect(normalizeTitle("Plan \u{1F600} \u041F\u0440\u0438\u0432\u0456\u0442")).toBe(
      "Plan \u{1F600} \u041F\u0440\u0438\u0432\u0456\u0442",
    );
  });

  // The limit counts UTF-16 units (String.length), like the SQLite side would
  // see them, so an emoji costs two.
  it("counts UTF-16 units against the maximum length", () => {
    expect(normalizeTitle("\u{1F600}".repeat(MAX_TITLE_LENGTH / 2))).toHaveLength(MAX_TITLE_LENGTH);
    expectInvalidTitle("\u{1F600}".repeat(MAX_TITLE_LENGTH / 2 + 1));
  });
});
