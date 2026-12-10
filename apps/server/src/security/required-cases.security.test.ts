import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REQUIRED_CASES } from "./required-cases.js";

// Meta tests of the security gate (P5-07): the suite cannot pass by being skipped or shrunk.

const DIRECTORY = fileURLToPath(new URL(".", import.meta.url));
const SELF = "required-cases.security.test.ts";

function sourceFiles(): string[] {
  return readdirSync(DIRECTORY).filter((name) => name.endsWith(".ts"));
}

function read(name: string): string {
  return readFileSync(join(DIRECTORY, name), "utf8");
}

/** Titles of every it(...), it.each(...)(...) and describe(...) in a source file. */
function titlesOf(source: string): string[] {
  const pattern = /(?:\b(?:it|describe)|\))\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g;
  return [...source.matchAll(pattern)].map((match) => match[2] ?? "");
}

// Built from pieces so this file does not match its own scan.
const SKIP_MARKERS = [
  new RegExp(String.raw`\b(?:it|test|describe)\.` + "skip" + String.raw`\b`),
  new RegExp(String.raw`\b(?:it|test|describe)\.` + "todo" + String.raw`\b`),
  new RegExp(String.raw`\b(?:it|test|describe)\.` + "only" + String.raw`\b`),
  new RegExp(String.raw`\b(?:it|test|describe)\.` + "fails" + String.raw`\b`),
  new RegExp(String.raw`\b(?:x|f)(?:it|describe)\(`),
  new RegExp(String.raw`\.` + "skip" + String.raw`If\(`),
  new RegExp(String.raw`\.` + "runIf" + String.raw`\(`),
  new RegExp(String.raw`\bctx\.` + "skip" + String.raw`\(`),
  new RegExp(String.raw`\b(?:it|test|describe)\.` + "concurrent" + String.raw`\b`),
];

describe("the security suite cannot be silenced", () => {
  it("no security test file contains a skip, todo, only, fails, runIf or skipIf marker", () => {
    const offenders: string[] = [];
    for (const name of sourceFiles().filter((file) => file !== SELF)) {
      const source = read(name);
      for (const marker of SKIP_MARKERS) {
        if (marker.test(source)) offenders.push(`${name}: ${marker.source}`);
      }
    }
    expect(offenders, "a security case is skipped, focused or conditional").toEqual([]);
  });

  it("the suite is not empty: every theme file declares at least one case", () => {
    const themes = sourceFiles().filter((name) => name.endsWith(".security.test.ts"));
    expect(themes.length).toBeGreaterThanOrEqual(8);
    for (const name of themes.filter((file) => file !== SELF)) {
      expect(titlesOf(read(name)).length, `${name} declares no case`).toBeGreaterThan(0);
    }
  });
});

describe("the manifest of required cases is fully present", () => {
  it("every required case still exists under its file and title (deleting or renaming a test fails here)", () => {
    const missing: string[] = [];
    for (const required of REQUIRED_CASES) {
      let titles: string[];
      try {
        titles = titlesOf(read(required.file));
      } catch {
        missing.push(`${required.requirement}: file ${required.file} is gone`);
        continue;
      }
      if (!titles.some((title) => title.includes(required.titleIncludes))) {
        missing.push(
          `${required.requirement}: no case title contains "${required.titleIncludes}" in ${required.file}`,
        );
      }
    }
    expect(missing, "a required security case was removed or renamed").toEqual([]);
  });

  it("the manifest covers every spec 18.2 bullet this phase owns and every Phase 5 gate criterion", () => {
    const text = REQUIRED_CASES.map((required) => required.requirement).join("\n");
    for (const bullet of [
      "path traversal",
      "invalid schema",
      "disabled tool",
      "without permission",
      "changed arguments",
      "expired approval",
      "prompt injection in a retrieved note",
      "secret redaction",
      "unauthorized client",
      "duplicate execution",
    ]) {
      expect(text, `the manifest lacks the spec 18.2 case: ${bullet}`).toContain(bullet);
    }
    for (const gate of [
      "a high-risk tool cannot execute without approval",
      "high-risk tools are blocked by default",
      "approval for modified or expired arguments is rejected",
      "approval and execution are auditable",
      "audit is append-only",
    ]) {
      expect(text, `the manifest lacks the gate criterion: ${gate}`).toContain(gate);
    }
  });

  it("the manifest has no duplicate entries", () => {
    const keys = REQUIRED_CASES.map((required) => `${required.file}|${required.titleIncludes}`);
    expect(new Set(keys).size).toBe(keys.length);
  });
});
