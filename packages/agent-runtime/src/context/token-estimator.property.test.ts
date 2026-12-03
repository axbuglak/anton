import { describe, expect, it } from "vitest";
import { createHeuristicEstimator } from "./token-estimator.js";

const estimate = createHeuristicEstimator();

const SEEDS = [1, 7, 42, 1337, 20_260_101, 0xdeadbeef, 0x9e3779b9, 123_456_789];
const CASES_PER_SEED = 60;
const MAX_LENGTH = 400;

const LATIN_ALPHABET = Array.from(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ 0123456789.,;:!?-_äöüßéñ\n",
);
const NON_LATIN_ALPHABET = [
  ...Array.from("абвгдеёжзийклмнопрстуфхцчшщъыьэюяіїєґ"),
  ...Array.from("日本語中文字漢"),
  String.fromCodePoint(0x1f600),
  String.fromCodePoint(0x1f9e0),
];

/** Small seeded PRNG (mulberry32): reproducible, no dependency. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function randomText(random: () => number, alphabet: readonly string[]): string {
  const length = Math.floor(random() * MAX_LENGTH);
  const characters: string[] = [];
  for (let index = 0; index < length; index += 1) {
    characters.push(alphabet[Math.floor(random() * alphabet.length)] ?? "");
  }
  return characters.join("");
}

function randomMixedText(random: () => number): string {
  return randomText(random, [...LATIN_ALPHABET, ...NON_LATIN_ALPHABET]);
}

function forEachCase(check: (random: () => number) => void): void {
  for (const seed of SEEDS) {
    const random = mulberry32(seed);
    for (let index = 0; index < CASES_PER_SEED; index += 1) {
      check(random);
    }
  }
}

describe("estimator properties (seeded)", () => {
  it("never goes below the naive ceil(length / 4) lower bound", () => {
    forEachCase((random) => {
      const text = randomMixedText(random);
      expect(estimate(text)).toBeGreaterThanOrEqual(Math.ceil(text.length / 4));
    });
  });

  it("never prices non-Latin text below Latin text of the same length", () => {
    forEachCase((random) => {
      const length = Math.floor(random() * MAX_LENGTH);
      const latin = "x".repeat(length);
      // Same UTF-16 length: BMP Cyrillic units, and astral pairs (two units each).
      const cyrillic = "ж".repeat(length);
      const astral = String.fromCodePoint(0x1f600).repeat(Math.floor(length / 2));
      expect(estimate(cyrillic)).toBeGreaterThanOrEqual(estimate(latin));
      expect(estimate(astral)).toBeGreaterThanOrEqual(estimate("x".repeat(astral.length)));
    });
  });

  it("is monotone under append", () => {
    forEachCase((random) => {
      const base = randomMixedText(random);
      const suffix = randomMixedText(random);
      expect(estimate(base + suffix)).toBeGreaterThanOrEqual(estimate(base));
    });
  });

  it("never undercounts a concatenation by pricing the parts separately", () => {
    forEachCase((random) => {
      const left = randomMixedText(random);
      const right = randomMixedText(random);
      expect(estimate(left) + estimate(right)).toBeGreaterThanOrEqual(estimate(left + right));
    });
  });

  it("is deterministic for the same input", () => {
    forEachCase((random) => {
      const text = randomMixedText(random);
      expect(estimate(text)).toBe(estimate(text));
    });
  });

  it("always yields a finite non-negative integer", () => {
    forEachCase((random) => {
      const tokens = estimate(randomMixedText(random));
      expect(Number.isFinite(tokens)).toBe(true);
      expect(Number.isInteger(tokens)).toBe(true);
      expect(tokens).toBeGreaterThanOrEqual(0);
    });
  });
});
