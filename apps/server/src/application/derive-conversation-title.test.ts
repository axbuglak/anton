import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { normalizeTitle } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  MAX_DERIVED_TITLE_CODE_POINTS,
  deriveConversationTitle,
} from "./derive-conversation-title.js";

const ELLIPSIS = "…";
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function codePointCount(text: string): number {
  return Array.from(text).length;
}

describe("deriveConversationTitle", () => {
  it("returns a short text unchanged", () => {
    expect(deriveConversationTitle("Plan my trip")).toBe("Plan my trip");
  });

  it("collapses spaces, tabs and newlines into single spaces and trims", () => {
    expect(deriveConversationTitle("  Plan\n\nmy \t trip\r\nto   Rome \n")).toBe(
      "Plan my trip to Rome",
    );
  });

  it("treats the line and paragraph separators as whitespace", () => {
    expect(deriveConversationTitle("one\u2028two\u2029three")).toBe("one two three");
  });

  it("keeps the source free of raw line and paragraph separators, so a formatter cannot hollow out the test above", () => {
    const source = readFileSync(fileURLToPath(import.meta.url), "utf8");
    expect(source.includes(String.fromCodePoint(0x2028))).toBe(false);
    expect(source.includes(String.fromCodePoint(0x2029))).toBe(false);
  });

  it.each([[""], ["   "], ["\n\t \r\n"], ["\u0007\u0000"]])("returns null for %j", (text) => {
    expect(deriveConversationTitle(text)).toBeNull();
  });

  it("replaces control characters with a space so words do not merge", () => {
    expect(deriveConversationTitle("a\u0007b\u007fc\u0000d")).toBe("a b c d");
  });

  it("drops lone surrogates", () => {
    expect(deriveConversationTitle("a\ud83db\ude00c")).toBe("abc");
  });

  describe("invisible characters", () => {
    it.each([
      ["zero width space", "\u200B"],
      ["zero width non-joiner", "\u200C"],
      ["zero width joiner", "\u200D"],
      ["left-to-right mark", "\u200E"],
      ["right-to-left mark", "\u200F"],
      ["left-to-right embedding", "\u202A"],
      ["right-to-left override", "\u202E"],
      ["word joiner", "\u2060"],
      ["invisible times", "\u2062"],
      ["invisible plus", "\u2064"],
      ["left-to-right isolate", "\u2066"],
      ["pop directional isolate", "\u2069"],
      ["byte order mark", "\uFEFF"],
      ["arabic letter mark", "\u061C"],
      ["combining grapheme joiner", "\u034F"],
      ["hangul choseong filler", "\u115F"],
      ["hangul jungseong filler", "\u1160"],
      ["hangul filler", "\u3164"],
      ["halfwidth hangul filler", "\uFFA0"],
      ["braille blank", "\u2800"],
      ["soft hyphen", "\u00AD"],
      ["variation selector", "\uFE0F"],
      ["tag character", "\u{E0041}"],
    ])("strips %s from the title", (_name, invisible) => {
      expect(deriveConversationTitle(`ab${invisible}cd`)).toBe("abcd");
    });

    it.each([["\u200C"], ["\u200B\u200B"], ["\u202E\u2066"], ["\u3164 \u2800\uFEFF"]])(
      "returns null when only invisible characters are left (%j)",
      (text) => {
        expect(deriveConversationTitle(text)).toBeNull();
      },
    );

    it("flattens a joined emoji sequence into its separate emoji", () => {
      expect(deriveConversationTitle("\u{1F468}\u200D\u{1F469}\u200D\u{1F467}")).toBe(
        "\u{1F468}\u{1F469}\u{1F467}",
      );
    });
  });

  describe("truncation", () => {
    it("keeps exactly the maximum number of code points without an ellipsis", () => {
      const text = "a".repeat(MAX_DERIVED_TITLE_CODE_POINTS);
      expect(deriveConversationTitle(text)).toBe(text);
    });

    it("cuts one code point over the maximum and appends an ellipsis", () => {
      const text = "a".repeat(MAX_DERIVED_TITLE_CODE_POINTS + 1);
      expect(deriveConversationTitle(text)).toBe(
        `${"a".repeat(MAX_DERIVED_TITLE_CODE_POINTS)}${ELLIPSIS}`,
      );
    });

    it("counts an emoji as one code point and never splits its surrogate pair", () => {
      const exact = "\u{1F600}".repeat(MAX_DERIVED_TITLE_CODE_POINTS);
      expect(deriveConversationTitle(exact)).toBe(exact);

      const over = deriveConversationTitle(`${exact}\u{1F600}`);
      expect(over).toBe(`${exact}${ELLIPSIS}`);
      expect(LONE_SURROGATE.test(over ?? "")).toBe(false);
    });

    it("cuts a surrogate pair at the boundary as a whole", () => {
      const text = `${"a".repeat(MAX_DERIVED_TITLE_CODE_POINTS - 1)}\u{1F600}\u{1F601}`;
      const title = deriveConversationTitle(text);
      expect(title).toBe(`${"a".repeat(MAX_DERIVED_TITLE_CODE_POINTS - 1)}\u{1F600}${ELLIPSIS}`);
      expect(codePointCount(title ?? "")).toBe(MAX_DERIVED_TITLE_CODE_POINTS + 1);
    });
  });

  it("always yields a title the domain accepts, even for the longest user text", () => {
    const hostile = [
      "\u{1F600}".repeat(32_000 / 2),
      `line one\n${"x".repeat(31_000)}`,
      "\u2028\u2029 ok \u2028",
      "a\u0007\u0000b\ud83d",
    ];
    for (const text of hostile) {
      const title = deriveConversationTitle(text);
      expect(title).not.toBeNull();
      expect(normalizeTitle(title)).toBe(title);
    }
  });

  it("never produces a title the domain rejects, for random hostile strings", () => {
    const alphabet = [
      "a",
      "Z",
      " ",
      "\n",
      "\t",
      "\u0000",
      "\u0007",
      "\u007F",
      "\u2028",
      "\u2029",
      "\u200B",
      "\u200C",
      "\u200D",
      "\u200E",
      "\u202E",
      "\u2060",
      "\u2066",
      "\uFEFF",
      "\u061C",
      "\u034F",
      "\u3164",
      "\u115F",
      "\u1160",
      "\uFFA0",
      "\u2800",
      "\uD83D",
      "\uDE00",
      "\u{1F600}",
      "\u{E0041}",
      "\u00AD",
      "\uFE0F",
    ];
    let seed = 12345;
    const nextIndex = (): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % alphabet.length;
    };
    for (let run = 0; run < 20_000; run += 1) {
      const length = 1 + (run % 90);
      let text = "";
      for (let position = 0; position < length; position += 1) {
        text += alphabet[nextIndex()] ?? "";
      }
      const title = deriveConversationTitle(text);
      if (title !== null) {
        expect(normalizeTitle(title)).toBe(title);
      }
    }
  });
});
