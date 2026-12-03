import { toolResultMessage, type JsonValue } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { escapeForFrame } from "../framing/escape-for-frame.js";
import { frameToolResult } from "../tool-execution/frame-tool-result.js";
import { createResultBudget } from "../tool-execution/result-budget.js";
import {
  createRedactor,
  MAX_CHANGING_MASK_PASSES,
  maskToFixpoint,
  redactMessages,
} from "./redaction.js";
import { frameRetrievedItem } from "./untrusted-frame.js";
import { REDACTION_MARKER, TOO_LARGE_MARKER, type RetrievedItem } from "./types.js";

// Facts under test (P3-05 review, defects 1 and 2): a frame writes `<`, `>`, `&`, controls and
// U+2028 as `\uXXXX` and JSON writes `"` and `\` escaped, so a secret literal or a PEM body that
// sits inside a frame or a stored payload is not the raw text the redactor first matched.
// Special characters are built with fromCodePoint so no raw control or separator is in this file.

const BELL = String.fromCodePoint(0x07);
const LINE_SEPARATOR = String.fromCodePoint(0x2028);
const BACKSLASH = String.fromCodePoint(0x5c);

const SPECIAL_LITERALS: readonly { name: string; literal: string }[] = [
  { name: "ampersand", literal: "gw-amp&ersand-key-0123" },
  { name: "double quote", literal: 'gw-quote"d-key-0123456' },
  { name: "backslash", literal: `gw-back${BACKSLASH}slash-key-0123` },
  { name: "angle brackets", literal: "gw-<angle>-key-0123456" },
  { name: "control character", literal: `gw-bell${BELL}-key-0123456` },
  { name: "line separator", literal: `gw-sep${LINE_SEPARATOR}-key-0123456` },
  { name: "all of them", literal: `gw&key"with${BACKSLASH}chars<>-0123${BELL}${LINE_SEPARATOR}` },
];

function framedTool(value: JsonValue): string {
  return frameToolResult({
    toolId: "notes.search",
    value,
    maxResultChars: 20_000,
    budget: createResultBudget(),
  }).text;
}

function retrievedItem(text: string, ref = "notes/a.md"): RetrievedItem {
  return { source: "obsidian", trust: "user_note", ref, text };
}

function payloadLine(framed: string): string {
  const lines = framed.split("\n");
  return lines[lines.indexOf("<data>") + 1] ?? "";
}

function everyForm(literal: string): string[] {
  const json = JSON.stringify(literal).slice(1, -1);
  return [literal, json, escapeForFrame(json), escapeForFrame(literal)];
}

describe("createRedactor: literals inside frames and escaped payloads", () => {
  describe.each(SPECIAL_LITERALS)("a literal with a $name", ({ literal }) => {
    const redact = createRedactor({ literals: [literal] });

    it("is masked in a real tool-result frame, which stays intact", () => {
      const framed = framedTool({ note: `the key is ${literal}`, ref: [literal, "plain"] });
      // The test is only meaningful if the frame really changed the literal's spelling.
      expect(framed).not.toContain(literal);
      const redacted = redact(framed);
      const expected = framedTool({
        note: `the key is ${REDACTION_MARKER}`,
        ref: [REDACTION_MARKER, "plain"],
      });
      expect(redacted).toBe(expected);
      for (const form of everyForm(literal)) expect(redacted).not.toContain(form);
      expect(JSON.parse(payloadLine(redacted))).toEqual({
        note: `the key is ${REDACTION_MARKER}`,
        ref: [REDACTION_MARKER, "plain"],
      });
    });

    it("is masked in a real retrieved-item frame, in the text, ref and title", () => {
      const item: RetrievedItem = {
        ...retrievedItem(`secret: ${literal} end`, `vault/${literal}.md`),
        title: `T ${literal}`,
      };
      const redacted = redact(frameRetrievedItem(item, 1, 20_000));
      const clean: RetrievedItem = {
        ...retrievedItem(`secret: ${REDACTION_MARKER} end`, `vault/${REDACTION_MARKER}.md`),
        title: `T ${REDACTION_MARKER}`,
      };
      expect(redacted).toBe(frameRetrievedItem(clean, 1, 20_000));
      for (const form of everyForm(literal)) expect(redacted).not.toContain(form);
      expect(JSON.parse(payloadLine(redacted))).toEqual({
        ref: `vault/${REDACTION_MARKER}.md`,
        title: `T ${REDACTION_MARKER}`,
        text: `secret: ${REDACTION_MARKER} end`,
      });
    });

    it("is masked in raw user text", () => {
      expect(redact(`please use ${literal} now`)).toBe(`please use ${REDACTION_MARKER} now`);
    });

    it("is masked in a JSON-stringified payload, which stays valid JSON", () => {
      const serialized = JSON.stringify({ secret: literal, list: [literal] });
      const redacted = redact(serialized);
      for (const form of everyForm(literal)) expect(redacted).not.toContain(form);
      expect(JSON.parse(redacted)).toEqual({
        secret: REDACTION_MARKER,
        list: [REDACTION_MARKER],
      });
    });

    it("is masked through redactMessages on a tool message and stays idempotent", () => {
      const framed = framedTool({ note: literal });
      const [result] = redactMessages([toolResultMessage("call_1", framed)], redact);
      if (result?.role !== "tool") throw new Error("expected a tool message");
      expect(result.content).not.toContain(escapeForFrame(JSON.stringify(literal).slice(1, -1)));
      expect(redact(result.content)).toBe(result.content);
    });
  });

  it("keeps masking the longest literal whole when variants of two literals overlap", () => {
    const short = `key"abcdefgh`;
    const long = `key"abcdefgh<tail>`;
    const redact = createRedactor({ literals: [short, long] });
    const framed = framedTool({ note: long });
    expect(redact(framed)).toBe(framedTool({ note: REDACTION_MARKER }));
  });

  it("still ignores the empty literal and a literal without special characters", () => {
    const redact = createRedactor({ literals: ["", "plain-literal-0123"] });
    expect(redact(framedTool({ note: "plain-literal-0123" }))).toBe(
      framedTool({ note: REDACTION_MARKER }),
    );
  });
});

describe("createRedactor: escaped forms stay fast", () => {
  const TWO_MEGABYTES = 2_000_000;
  const GENEROUS_BOUND_MS = 5_000;

  it("scans 2 MB with 50 special literals (about 3 variants each) well under a generous bound", () => {
    const literals = Array.from(
      { length: 50 },
      (_, index) => `lit&"${BACKSLASH}<>-${String(index).padStart(4, "0")}-padding`,
    );
    const redact = createRedactor({ literals });
    const unit = `some ordinary prose with a near miss lit&"-0001 and ${literals[7] ?? ""} ok. `;
    const text = unit.repeat(Math.ceil(TWO_MEGABYTES / unit.length)).slice(0, TWO_MEGABYTES);
    const start = performance.now();
    const result = redact(text);
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(GENEROUS_BOUND_MS);
    expect(result).toContain(REDACTION_MARKER);
    for (const form of everyForm(literals[7] ?? "")) expect(result).not.toContain(form);
  });
});

describe("createRedactor: a PEM key inside a JSON-escaped payload", () => {
  const BODY = "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(3);
  const redact = createRedactor({ literals: [] });

  const NEWLINE_FORMS: readonly { name: string; join: string }[] = [
    { name: "a real newline", join: "\n" },
    { name: "escaped newline", join: `${BACKSLASH}n` },
    { name: "escaped carriage return and newline", join: `${BACKSLASH}r${BACKSLASH}n` },
    { name: "escaped tab", join: `${BACKSLASH}t` },
    { name: "u000a escape", join: `${BACKSLASH}u000a` },
    { name: "u000d and u000a escapes", join: `${BACKSLASH}u000d${BACKSLASH}u000a` },
    { name: "upper-case hex escape", join: `${BACKSLASH}u000A` },
  ];

  function pemWith(join: string): string {
    return `-----BEGIN RSA PRIVATE KEY-----${join}${BODY}${join}${BODY}${join}-----END RSA PRIVATE KEY-----`;
  }

  it.each(NEWLINE_FORMS)("removes the body when lines are joined by $name", ({ join }) => {
    const redacted = redact(`before ${pemWith(join)} after`);
    expect(redacted).not.toContain(BODY.slice(0, 20));
    expect(redacted.startsWith(`before ${REDACTION_MARKER}`)).toBe(true);
    expect(redacted.endsWith("-----END RSA PRIVATE KEY----- after")).toBe(true);
  });

  it("removes the body inside JSON.stringify output and keeps the JSON valid", () => {
    const serialized = JSON.stringify({ text: pemWith("\n"), next: "a\nb" });
    const redacted = redact(serialized);
    expect(redacted).not.toContain(BODY.slice(0, 20));
    expect(JSON.parse(redacted)).toEqual({
      text: `${REDACTION_MARKER}-----END RSA PRIVATE KEY-----`,
      next: "a\nb",
    });
  });

  it("removes the body inside a real tool-result frame and leaves the frame byte-identical", () => {
    const framed = framedTool({ text: pemWith("\r\n"), after: "kept" });
    const redacted = redact(framed);
    expect(redacted).not.toContain(BODY.slice(0, 20));
    expect(redacted).toBe(
      framedTool({ text: `${REDACTION_MARKER}-----END RSA PRIVATE KEY-----`, after: "kept" }),
    );
    expect(JSON.parse(payloadLine(redacted))).toEqual({
      text: `${REDACTION_MARKER}-----END RSA PRIVATE KEY-----`,
      after: "kept",
    });
  });

  it("removes the body inside a real retrieved-item frame", () => {
    const framed = frameRetrievedItem(retrievedItem(pemWith("\n")), 1, 20_000);
    const redacted = redact(framed);
    expect(redacted).not.toContain(BODY.slice(0, 20));
    expect(redacted).toBe(
      frameRetrievedItem(
        retrievedItem(`${REDACTION_MARKER}-----END RSA PRIVATE KEY-----`),
        1,
        20_000,
      ),
    );
  });

  it("never swallows a frame tag, a quote or another JSON escape after the body", () => {
    const cases: readonly { text: string; rest: string }[] = [
      { text: `-----BEGIN PRIVATE KEY-----${BACKSLASH}nQUJD`, rest: `${BACKSLASH}"next` },
      { text: `-----BEGIN PRIVATE KEY-----${BACKSLASH}nQUJD`, rest: `${BACKSLASH}u003cdata` },
      { text: `-----BEGIN PRIVATE KEY-----${BACKSLASH}nQUJD`, rest: `${BACKSLASH}${BACKSLASH}x` },
      { text: `-----BEGIN PRIVATE KEY-----${BACKSLASH}nQUJD`, rest: `${BACKSLASH}u2028x` },
      { text: `-----BEGIN PRIVATE KEY-----\nQUJD`, rest: "<anton:retrieved>" },
    ];
    for (const { text, rest } of cases) {
      expect(redact(text + rest)).toBe(REDACTION_MARKER + rest);
    }
  });

  it("is idempotent on escaped PEM forms", () => {
    for (const { join } of NEWLINE_FORMS) {
      const once = redact(pemWith(join));
      expect(redact(once)).toBe(once);
    }
  });
});

describe("createRedactor: Bearer scheme word is case-insensitive", () => {
  const redact = createRedactor({ literals: [] });
  const TOKEN = "T".repeat(30);

  it.each(["Bearer", "bearer", "BEARER", "bEaReR"])("masks the credential after %s", (scheme) => {
    expect(redact(`authorization: ${scheme} ${TOKEN}`)).toBe(`authorization: ${REDACTION_MARKER}`);
  });

  it("keeps prose that mentions a bearer without a long token", () => {
    for (const text of ["bearer token auth", "the bearer of this letter", "BEARER of 19 chars"]) {
      expect(redact(text)).toBe(text);
    }
  });
});

describe("createRedactor: literals that overlap the markers", () => {
  const FAKE_SK = "sk-" + "a".repeat(30);

  it.each([
    "[REDACTED:",
    "REDACTED",
    "[REDACTED]",
    "content too large",
    "[REDACTED: content too large to scan]",
    "scan]",
  ])("ignores the literal %s, so redaction stays idempotent", (literal) => {
    const redact = createRedactor({ literals: [literal, "real-secret-value-1"] });
    const corpus = [
      REDACTION_MARKER,
      TOO_LARGE_MARKER,
      `a ${REDACTION_MARKER} b real-secret-value-1 ${TOO_LARGE_MARKER}`,
      FAKE_SK,
    ];
    for (const text of corpus) {
      const once = redact(text);
      expect(redact(once)).toBe(once);
    }
    expect(redact(REDACTION_MARKER)).toBe(REDACTION_MARKER);
    expect(redact(TOO_LARGE_MARKER)).toBe(TOO_LARGE_MARKER);
    expect(redact("x real-secret-value-1 y")).toBe(`x ${REDACTION_MARKER} y`);
  });

  it("keeps ordinary text that merely resembles a marker intact", () => {
    const redact = createRedactor({ literals: ["[REDACTED:"] });
    expect(redact("notes [REDACTED: by a human")).toBe("notes [REDACTED: by a human");
  });
});

describe("maskToFixpoint: the changing-pass cap", () => {
  it("returns settled text unchanged and stops early", () => {
    let calls = 0;
    const result = maskToFixpoint("abc", (current) => {
      calls += 1;
      return current.replace("a", "");
    });
    expect(result).toBe("bc");
    expect(calls).toBe(2);
  });

  it("masks the whole text when it still changes after the cap", () => {
    let calls = 0;
    // Each pass unlocks the next: a chain that needs more passes than the cap allows.
    const result = maskToFixpoint("secret-tail", (current) => {
      calls += 1;
      return current.slice(1);
    });
    expect(result).toBe(REDACTION_MARKER);
    expect(calls).toBe(MAX_CHANGING_MASK_PASSES + 1);
  });

  it("masks the longest adjacent chain of real shapes completely and stably", () => {
    // The built-in shapes need two changing passes at most (fuzzed over 1.5 million chains), so
    // no real input reaches the cap; this chain needs the second pass.
    const redact = createRedactor({ literals: [] });
    const chain = "AKIA" + "ABCDEFGH12345678" + "sk-" + "b".repeat(20) + "xoxb-" + "1".repeat(10);
    const once = redact(chain);
    expect(once).not.toMatch(/AKIA|sk-|xoxb-/);
    expect(redact(once)).toBe(once);
  });

  it("is idempotent when the cap result is fed back in", () => {
    const failed = maskToFixpoint("x", (current) => current + "x");
    expect(failed).toBe(REDACTION_MARKER);
    expect(createRedactor({ literals: [] })(failed)).toBe(REDACTION_MARKER);
  });
});
