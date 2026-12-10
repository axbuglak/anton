import { describe, expect, it } from "vitest";
import { toPlainText } from "./sanitize.js";

describe("toPlainText", () => {
  it("drops lone surrogates and keeps valid pairs", () => {
    expect(toPlainText("a\ud800b\udc00c \u{1F600}", 50)).toBe("a b c \u{1F600}");
  });
});
