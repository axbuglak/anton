import { describe, expect, it } from "vitest";
import { createHeuristicEstimator } from "./token-estimator.js";

const estimate = createHeuristicEstimator();

describe("createHeuristicEstimator", () => {
  it("returns 0 for the empty string", () => {
    expect(estimate("")).toBe(0);
  });

  it("charges Latin-1 text at 3 chars per token with the 1.15 margin, rounded up", () => {
    // 30 / 3 * 1.15 = 11.5 -> 12
    expect(estimate("a".repeat(30))).toBe(12);
    // 3 / 3 * 1.15 = 1.15 -> 2
    expect(estimate("abc")).toBe(2);
  });

  it("charges non-Latin-1 text at 1.5 chars per token with the margin", () => {
    // 30 / 1.5 * 1.15 = 23
    expect(estimate("ы".repeat(30))).toBe(23);
  });

  it("counts an astral character (two UTF-16 units) as non-Latin", () => {
    const astral = String.fromCodePoint(0x1f600);
    expect(astral.length).toBe(2);
    // 2 / 1.5 * 1.15 = 1.53 -> 2
    expect(estimate(astral)).toBe(2);
    expect(estimate(astral.repeat(15))).toBe(Math.ceil((30 / 1.5) * 1.15));
  });

  it("counts Latin-1 letters such as German umlauts as Latin", () => {
    expect(estimate("ä".repeat(30))).toBe(estimate("a".repeat(30)));
  });

  it("charges the first code point after Latin-1 as non-Latin", () => {
    expect(estimate("\u{100}".repeat(30))).toBe(23);
    expect(estimate("\u{FF}".repeat(30))).toBe(12);
  });

  it("charges Cyrillic and Ukrainian more than English of the same length", () => {
    const english = "The quick brown fox jumps over the lazy dog";
    const russian = "Съешь же ещё этих мягких французских булок да выпей";
    const ukrainian = "Чуєш їх, доцю, га? Кумедна ж ти, прощайся без ґольфів";
    expect(estimate(russian)).toBeGreaterThan(estimate(english));
    expect(estimate(ukrainian)).toBeGreaterThan(estimate(english));
  });

  it("gives plausible magnitudes for real sentences", () => {
    expect(estimate("Hello, how are you today?")).toBeGreaterThanOrEqual(7);
    expect(estimate("Hello, how are you today?")).toBeLessThanOrEqual(15);
    expect(estimate("Größe und Maßstäbe der Übung")).toBeGreaterThanOrEqual(8);
  });

  it("is deterministic and pure over repeated calls", () => {
    const text = "Mixed Latin и кириллица ".repeat(10);
    const first = estimate(text);
    for (let run = 0; run < 100; run += 1) {
      expect(estimate(text)).toBe(first);
    }
  });

  it("always returns a finite non-negative integer, even for lone surrogates", () => {
    const lone = String.fromCharCode(0xd800);
    for (const text of ["", " ", lone, lone + "a", "\u{0}", "\u{FFFF}"]) {
      const tokens = estimate(text);
      expect(Number.isInteger(tokens)).toBe(true);
      expect(tokens).toBeGreaterThanOrEqual(0);
    }
  });

  it("handles a multi-megabyte string", () => {
    const tokens = estimate("a".repeat(2_000_000));
    expect(tokens).toBe(Math.ceil((2_000_000 / 3) * 1.15));
  });
});
