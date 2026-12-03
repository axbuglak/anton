import { describe, expect, it } from "vitest";
import { isWellFormed } from "../tool-execution/testing/well-formed.js";
import { escapeForFrame, escapeWithinLimit } from "./escape-for-frame.js";

const cp = (...codePoints: number[]): string => String.fromCodePoint(...codePoints);

const ESCAPE_LENGTH = 6;
const ASTRAL_ESCAPE_LENGTH = 12;
const LONE_HIGH = cp(0xd800);
const LONE_LOW = cp(0xdc00);
// Plain characters and whole escapes only: no dangling backslash, no half of an escape pair.
const ESCAPE_ALIGNED = /^(?:[^\\]|\\(?:u[0-9a-f]{4}|["\\/bfnrt]))*$/;
const FORBIDDEN_RAW = /[<>&\p{Cc}\p{Cf}\u{2028}\u{2029}]/u;

/** mulberry32: small seeded generator so property tests are reproducible. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const ALPHABET = [
  "a",
  "Z",
  "7",
  " ",
  '"',
  "\\",
  "<",
  ">",
  "&",
  "\n",
  cp(0x7),
  cp(0x7f),
  cp(0x202e),
  cp(0x200b),
  cp(0xfeff),
  cp(0x2028),
  cp(0x2029),
  cp(0xe0041),
  cp(0x1f389),
  cp(0x44f),
  cp(0x4e2d),
  LONE_HIGH,
  LONE_LOW,
];

function randomText(random: () => number, length: number): string {
  let text = "";
  for (let index = 0; index < length; index += 1) {
    text += ALPHABET[Math.floor(random() * ALPHABET.length)] ?? "";
  }
  return text;
}

describe("escapeForFrame", () => {
  const TABLE: ReadonlyArray<readonly [string, string, string]> = [
    ["less-than", "<", "\\u003c"],
    ["greater-than", ">", "\\u003e"],
    ["ampersand", "&", "\\u0026"],
    ["line separator", cp(0x2028), "\\u2028"],
    ["paragraph separator", cp(0x2029), "\\u2029"],
    ["NUL", cp(0x0), "\\u0000"],
    ["bell", cp(0x7), "\\u0007"],
    ["raw newline", "\n", "\\u000a"],
    ["delete", cp(0x7f), "\\u007f"],
    ["C1 control", cp(0x85), "\\u0085"],
    ["soft hyphen (Cf)", cp(0xad), "\\u00ad"],
    ["zero width space (Cf)", cp(0x200b), "\\u200b"],
    ["right-to-left override (Cf)", cp(0x202e), "\\u202e"],
    ["byte order mark (Cf)", cp(0xfeff), "\\ufeff"],
    ["tag character, astral (Cf)", cp(0xe0041), "\\udb40\\udc41"],
    ["lone high surrogate", LONE_HIGH, "\\ud800"],
    ["lone low surrogate", LONE_LOW, "\\udc00"],
  ];

  it.each(TABLE)("escapes %s as a unit escape", (_name, input, expected) => {
    expect(escapeForFrame(input)).toBe(expected);
  });

  it.each([
    ["ASCII letters and digits", "Hello 123"],
    ["a quote and a JSON escape", '"a\\n\\"b"'],
    ["a Cyrillic word", cp(0x43f, 0x440, 0x438, 0x432, 0x435, 0x442)],
    ["a CJK character", cp(0x4e2d)],
    ["an astral emoji", cp(0x1f389)],
    ["a valid surrogate pair", cp(0xd83c, 0xdf89)],
  ])("leaves %s readable", (_name, input) => {
    expect(escapeForFrame(input)).toBe(input);
  });

  it("escapes a lone surrogate next to a valid pair without touching the pair", () => {
    expect(escapeForFrame(`${LONE_HIGH}${cp(0x1f389)}${LONE_LOW}`)).toBe(
      `\\ud800${cp(0x1f389)}\\udc00`,
    );
  });

  it("keeps a JSON escape of a backslash apart from literal escape-looking text", () => {
    const original = "\\u003c";

    const escaped = escapeForFrame(JSON.stringify(original));

    expect(escaped).toBe('"\\\\u003c"');
    expect(JSON.parse(escaped)).toBe(original);
  });

  it("is idempotent: its output contains nothing it would escape again", () => {
    const random = seededRandom(7);
    for (let round = 0; round < 50; round += 1) {
      const once = escapeForFrame(JSON.stringify(randomText(random, 40)));

      expect(escapeForFrame(once)).toBe(once);
    }
  });

  it("leaves no forbidden character in the output and keeps it well formed", () => {
    const random = seededRandom(11);
    for (let round = 0; round < 100; round += 1) {
      const escaped = escapeForFrame(JSON.stringify(randomText(random, 60)));

      expect(escaped).not.toMatch(FORBIDDEN_RAW);
      expect(isWellFormed(escaped)).toBe(true);
    }
  });

  it("round-trips through JSON.parse for random hostile text", () => {
    const random = seededRandom(13);
    for (let round = 0; round < 100; round += 1) {
      const original = randomText(random, 60);

      expect(JSON.parse(escapeForFrame(JSON.stringify(original)))).toBe(original);
    }
  });

  it("returns the empty string for the empty string", () => {
    expect(escapeForFrame("")).toBe("");
  });
});

describe("escapeWithinLimit", () => {
  it("returns everything untruncated when the output fits exactly", () => {
    expect(escapeWithinLimit("abc", 3)).toEqual({ text: "abc", truncated: false, totalChars: 3 });
  });

  it("cuts one character short of the output", () => {
    expect(escapeWithinLimit("abc", 2)).toEqual({ text: "ab", truncated: true, totalChars: 3 });
  });

  it("counts the escaped length, not the input length", () => {
    expect(escapeWithinLimit("<", ESCAPE_LENGTH)).toEqual({
      text: "\\u003c",
      truncated: false,
      totalChars: ESCAPE_LENGTH,
    });
    expect(escapeWithinLimit("<", ESCAPE_LENGTH - 1)).toEqual({
      text: "",
      truncated: true,
      totalChars: ESCAPE_LENGTH,
    });
  });

  it("keeps the two escapes of an astral character together", () => {
    const tag = cp(0xe0041);

    expect(escapeWithinLimit(tag, ASTRAL_ESCAPE_LENGTH).text).toBe("\\udb40\\udc41");
    expect(escapeWithinLimit(tag, ASTRAL_ESCAPE_LENGTH - 1)).toEqual({
      text: "",
      truncated: true,
      totalChars: ASTRAL_ESCAPE_LENGTH,
    });
  });

  it("does not split a plain surrogate pair", () => {
    const emoji = cp(0x1f389);

    expect(escapeWithinLimit(emoji, 2).text).toBe(emoji);
    expect(escapeWithinLimit(emoji, 1)).toEqual({ text: "", truncated: true, totalChars: 2 });
  });

  it("treats a JSON escape as one unit", () => {
    expect(escapeWithinLimit("a\\nb", 2)).toEqual({ text: "a", truncated: true, totalChars: 4 });
    expect(escapeWithinLimit("a\\nb", 3).text).toBe("a\\n");
  });

  it("does not read a JSON-escaped backslash followed by u as an escape", () => {
    expect(escapeWithinLimit("\\\\u0041", 2).text).toBe("\\\\");
    expect(escapeWithinLimit("\\\\u0041", 3).text).toBe("\\\\u");
  });

  it("treats a limit of zero as nothing allowed, and the empty input as untruncated", () => {
    expect(escapeWithinLimit("a", 0)).toEqual({ text: "", truncated: true, totalChars: 1 });
    expect(escapeWithinLimit("", 0)).toEqual({ text: "", truncated: false, totalChars: 0 });
  });

  it("treats a negative limit as zero and floors a fractional one", () => {
    expect(escapeWithinLimit("abc", -5).text).toBe("");
    expect(escapeWithinLimit("abc", 2.9).text).toBe("ab");
  });

  it("still reports the complete length of a cut payload", () => {
    const { totalChars } = escapeWithinLimit("<".repeat(10), 7);

    expect(totalChars).toBe(10 * ESCAPE_LENGTH);
  });

  it("escapes a lone surrogate as one six-character unit", () => {
    expect(escapeWithinLimit(`a${LONE_HIGH}b`, ESCAPE_LENGTH)).toEqual({
      text: "a",
      truncated: true,
      totalChars: ESCAPE_LENGTH + 2,
    });
    expect(escapeWithinLimit(`a${LONE_HIGH}b`, ESCAPE_LENGTH + 1).text).toBe("a\\ud800");
  });

  describe("property: for every cut size", () => {
    const random = seededRandom(2024);
    const serialized = JSON.stringify(randomText(random, 300));
    const full = escapeForFrame(serialized);

    it("returns an aligned, well-formed prefix of the full escape that fits the limit", () => {
      for (let limit = 0; limit <= full.length + 2; limit += 1) {
        const result = escapeWithinLimit(serialized, limit);

        expect(full.startsWith(result.text)).toBe(true);
        expect(result.text.length).toBeLessThanOrEqual(limit);
        expect(result.text).toMatch(ESCAPE_ALIGNED);
        expect(isWellFormed(result.text)).toBe(true);
        expect(result.totalChars).toBe(full.length);
        expect(result.truncated).toBe(full.length > limit);
      }
    });

    it("cuts as late as possible: less than one whole token is wasted", () => {
      for (let limit = 0; limit < full.length; limit += 1) {
        const { text } = escapeWithinLimit(serialized, limit);

        expect(text.length).toBeGreaterThan(limit - ASTRAL_ESCAPE_LENGTH);
      }
    });
  });
});
