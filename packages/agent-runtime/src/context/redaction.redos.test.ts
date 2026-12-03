import { describe, expect, it } from "vitest";
import { createRedactor } from "./redaction.js";
import { MAX_REDACTION_TEXT_CHARS } from "./types.js";

// Timing tests: the bounds are generous so a slow machine does not fail them, and the scaling
// check ignores times too small to measure. A quadratic pattern fails both by orders of magnitude.
const FULL_SIZE = MAX_REDACTION_TEXT_CHARS;
const HALF_SIZE = FULL_SIZE / 2;
const ABSOLUTE_BOUND_MS = 2_000;
const SCALING_FACTOR = 6;
const SCALING_SLACK_MS = 100;
const RUNS_PER_MEASUREMENT = 3;

const SPECIAL_LITERAL_COUNT = 50;
const specialLiterals = Array.from(
  { length: SPECIAL_LITERAL_COUNT },
  (_, index) => `lit&"<>-${String(index).padStart(4, "0")}-padding`,
);
const redact = createRedactor({ literals: ["a-literal-secret-value", ...specialLiterals] });

type Builder = (length: number) => string;

function repeatToLength(unit: string, length: number): string {
  return unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
}

const FAKE_AWS = "AKIA" + "ABCDEFGH12345678";

const ADVERSARIAL_INPUTS: readonly { name: string; build: Builder }[] = [
  { name: "sk- repeated", build: (length) => repeatToLength("sk-", length) },
  {
    name: "a long sk- run with a trailing invalid character",
    build: (length) => "sk-" + "a".repeat(length - 5) + "!!",
  },
  { name: "sk- preceded by letters, repeated", build: (length) => repeatToLength("task-", length) },
  {
    name: "Bearer followed by a long space run",
    build: (length) => "Bearer " + " ".repeat(length - 7),
  },
  {
    name: "Bearer repeated with short token starts",
    build: (length) => repeatToLength("Bearer abc ", length),
  },
  { name: "Bearer repeated with spaces", build: (length) => repeatToLength("Bearer    ", length) },
  { name: "AKIA repeated", build: (length) => repeatToLength("AKIA", length) },
  {
    name: "AKIA followed by a long uppercase run",
    build: (length) => "AKIA" + "A".repeat(length - 4),
  },
  { name: "adjacent AWS keys", build: (length) => repeatToLength(FAKE_AWS, length) },
  {
    name: "unterminated PEM headers repeated",
    build: (length) => repeatToLength("-----BEGIN PRIVATE KEY-----", length),
  },
  {
    name: "PEM header prefixes repeated",
    build: (length) => repeatToLength("-----BEGIN RSA ", length),
  },
  {
    name: "a PEM header with a huge body and no end",
    build: (length) => "-----BEGIN PRIVATE KEY-----\n" + "QUJD\n".repeat(length / 5 - 6),
  },
  {
    name: "PEM with an escaped-newline body and no end",
    build: (length) => "-----BEGIN PRIVATE KEY-----" + "\\nQUJD".repeat(length / 6 - 6),
  },
  {
    name: "PEM with u000a escapes and a trailing invalid escape",
    build: (length) =>
      "-----BEGIN PRIVATE KEY-----" + "\\u000aQUJD".repeat(length / 10 - 6) + "\\u00",
  },
  {
    name: "PEM with backslashes that never form an allowed escape",
    build: (length) => "-----BEGIN PRIVATE KEY-----" + "\\x\\u000".repeat(length / 8 - 6),
  },
  {
    name: "PEM headers repeated, each followed by escaped newlines",
    build: (length) => repeatToLength("-----BEGIN PRIVATE KEY-----\\n\\r\\t", length),
  },
  {
    name: "a long run of backslash-n pairs",
    build: (length) => "\\n".repeat(length / 2),
  },
  { name: "whitespace only", build: (length) => " \n\t".repeat(length / 3) },
  { name: "github_pat_ prefix repeated", build: (length) => repeatToLength("github_pat_", length) },
  { name: "ghp_ prefix repeated", build: (length) => repeatToLength("ghp_", length) },
  { name: "xox prefix repeated", build: (length) => repeatToLength("xoxb-", length) },
  {
    name: "alternating keys that each expose the next boundary",
    build: (length) => repeatToLength(FAKE_AWS + "sk-" + "b".repeat(20), length),
  },
  {
    name: "the literal repeated",
    build: (length) => repeatToLength("a-literal-secret-value ", length),
  },
  {
    name: "a near-miss of the literal repeated",
    build: (length) => repeatToLength("a-literal-secret-valu", length),
  },
  {
    name: "escaped newline before sk- repeated",
    build: (length) => repeatToLength("\\nsk-", length),
  },
  {
    name: "escaped newline before a short sk- run, repeated",
    build: (length) => repeatToLength("\\nsk-" + "a".repeat(19) + "!", length),
  },
  {
    name: "escaped control before sk- repeated",
    build: (length) => repeatToLength("\\u001bsk-", length),
  },
  {
    name: "escaped colour sequence before sk- repeated",
    build: (length) => repeatToLength("\\u001b[0msk-", length),
  },
  {
    name: "colour sequence prefixes that never reach the key",
    build: (length) => repeatToLength("\\u001b[;;;;;;;;;;;;;;;;;;;;;;;;;;;;;;", length),
  },
  {
    name: "escaped hex digits before AKIA repeated",
    build: (length) => repeatToLength("\\u001BAKIA", length),
  },
  {
    name: "adjacent escaped keys",
    build: (length) =>
      repeatToLength("\\nsk-" + "b".repeat(20) + "\\u001bAKIAABCDEFGH12345678", length),
  },
  { name: "non-Latin text", build: (length) => repeatToLength("Привіт, світе! ", length) },
];

function measureMilliseconds(action: () => void): number {
  const start = performance.now();
  action();
  return performance.now() - start;
}

function medianMilliseconds(action: () => void): number {
  const times = Array.from({ length: RUNS_PER_MEASUREMENT }, () => measureMilliseconds(action));
  times.sort((first, second) => first - second);
  return times[Math.floor(times.length / 2)] ?? 0;
}

describe("redactor ReDoS resistance", () => {
  it.each(ADVERSARIAL_INPUTS)("finishes a 2 MB input fast: $name", ({ build }) => {
    const text = build(FULL_SIZE);
    expect(text.length).toBeLessThanOrEqual(FULL_SIZE);
    const elapsed = medianMilliseconds(() => redact(text));
    expect(elapsed).toBeLessThan(ABSOLUTE_BOUND_MS);
  });

  it.each(ADVERSARIAL_INPUTS)("scales linearly: $name", ({ build }) => {
    const half = build(HALF_SIZE);
    const full = build(FULL_SIZE);
    const halfTime = medianMilliseconds(() => redact(half));
    const fullTime = medianMilliseconds(() => redact(full));
    // A quadratic pattern turns doubling the input into 4x or worse; linear stays near 2x.
    expect(fullTime).toBeLessThanOrEqual(SCALING_FACTOR * halfTime + SCALING_SLACK_MS);
  });

  it("returns idempotent output for the adversarial chains", () => {
    for (const { build } of ADVERSARIAL_INPUTS) {
      const once = redact(build(20_000));
      expect(redact(once)).toBe(once);
    }
  });

  it("refuses to scan text over the limit without spending time on it", () => {
    const elapsed = measureMilliseconds(() => redact("sk-".repeat(FULL_SIZE)));
    expect(elapsed).toBeLessThan(ABSOLUTE_BOUND_MS);
  });
});
