import { type JsonValue } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { frameToolResult } from "../tool-execution/frame-tool-result.js";
import { createResultBudget } from "../tool-execution/result-budget.js";
import { createRedactor } from "./redaction.js";
import { frameRetrievedItem } from "./untrusted-frame.js";
import { REDACTION_MARKER, type RetrievedItem } from "./types.js";

// Facts under test (P3-05 second review, item 1): inside a JSON string or a frame a line break or
// a control character is written as an escape (`\n`, `\u001b`), so the character in front of a
// key is the LAST character of the escape: a letter or a hex digit. A lookbehind that rejects
// letters and digits then lets the key through. Controls are built with fromCodePoint, so this
// file holds no raw control character and no decodable escape.

const BACKSLASH = String.fromCodePoint(0x5c);
const ESCAPE_CHARACTER = String.fromCodePoint(0x1b);
const BELL = String.fromCodePoint(0x07);

const FAKE_SK = "sk-" + "a".repeat(30);
const FAKE_AWS = "AKIA" + "ABCDEFGH12345678";
const FAKE_AWS_SESSION = "ASIA" + "ABCDEFGH12345678";

const redact = createRedactor({ literals: [] });

function framedTool(value: JsonValue): string {
  return frameToolResult({
    toolId: "notes.search",
    value,
    maxResultChars: 20_000,
    budget: createResultBudget(),
  }).text;
}

function framedRetrieved(text: string): string {
  const item: RetrievedItem = { source: "obsidian", trust: "user_note", ref: "a.md", text };
  return frameRetrievedItem(item, 1, 20_000);
}

// What comes in front of the key in the raw text. The framed forms of these are the escapes.
const PREFIXES: readonly { name: string; prefix: string }[] = [
  { name: "a line feed", prefix: "\n" },
  { name: "a tab", prefix: "\t" },
  { name: "a carriage return and line feed", prefix: "\r\n" },
  { name: "a backspace", prefix: String.fromCodePoint(0x08) },
  { name: "a form feed", prefix: String.fromCodePoint(0x0c) },
  { name: "the bell character", prefix: BELL },
  { name: "an ampersand", prefix: "&" },
  { name: "a reset colour sequence", prefix: `${ESCAPE_CHARACTER}[0m` },
  { name: "a bold red colour sequence", prefix: `${ESCAPE_CHARACTER}[1;31m` },
  { name: "a bare escape character", prefix: ESCAPE_CHARACTER },
];

const KEYS: readonly { name: string; key: string }[] = [
  { name: "an sk- key", key: FAKE_SK },
  { name: "an AWS access key", key: FAKE_AWS },
  { name: "an AWS session key", key: FAKE_AWS_SESSION },
];

describe.each(KEYS)("createRedactor: $name after an escape or a control", ({ key }) => {
  describe.each(PREFIXES)("after $name", ({ prefix }) => {
    it("is masked in raw text", () => {
      expect(redact(`line${prefix}${key}`)).toBe(`line${prefix}${REDACTION_MARKER}`);
    });

    it("is masked in a real tool-result frame, which is otherwise untouched", () => {
      const framed = framedTool({ output: `line${prefix}${key}`, other: "x" });
      const redacted = redact(framed);
      expect(redacted).not.toContain(key);
      expect(redacted).toBe(framedTool({ output: `line${prefix}${REDACTION_MARKER}`, other: "x" }));
    });

    it("is masked in a real retrieved-item frame, which is otherwise untouched", () => {
      const redacted = redact(framedRetrieved(`line${prefix}${key}`));
      expect(redacted).not.toContain(key);
      expect(redacted).toBe(framedRetrieved(`line${prefix}${REDACTION_MARKER}`));
    });

    it("is masked in JSON.stringify output, which stays valid JSON", () => {
      const redacted = redact(JSON.stringify({ text: `line${prefix}${key}` }));
      expect(JSON.parse(redacted)).toEqual({ text: `line${prefix}${REDACTION_MARKER}` });
    });

    it("is idempotent", () => {
      const once = redact(framedTool({ output: `line${prefix}${key}` }));
      expect(redact(once)).toBe(once);
    });
  });

  it("is masked when the key starts the whole payload string", () => {
    expect(redact(framedTool(key))).toBe(framedTool(REDACTION_MARKER));
  });
});

describe("createRedactor: the escape boundary keeps the false-positive set", () => {
  const ESCAPED_NEWLINE = `${BACKSLASH}n`;
  const ESCAPED_AMPERSAND = `${BACKSLASH}u0026`;
  const harmless: readonly string[] = [
    `${ESCAPED_NEWLINE}task-management-workflow-items-list`,
    `${ESCAPED_NEWLINE}risk-assessment-framework-for-everyone`,
    `${ESCAPED_NEWLINE}disk-usage-statistics-report-daily`,
    `${ESCAPED_NEWLINE}ask-me-anything-about-everything-now`,
    `${ESCAPED_NEWLINE}sk-short-text`,
    `${ESCAPED_AMPERSAND}sk-` + "b".repeat(19),
    `${ESCAPED_AMPERSAND}AKIA` + "A".repeat(15),
    "my_" + FAKE_SK,
    "my_sk-" + "c".repeat(30),
    "task-" + "d".repeat(30),
    "X" + FAKE_AWS,
    FAKE_AWS + "Z",
    `${ESCAPED_NEWLINE}X${FAKE_AWS}`,
    `${ESCAPED_NEWLINE}${FAKE_AWS}Z`,
    `${ESCAPED_NEWLINE}x${FAKE_SK}`,
    `${BACKSLASH}u12${FAKE_SK}`,
    `${BACKSLASH}x${FAKE_SK}`,
    `[0xsk-${"e".repeat(25)}`,
    `0msk-${"e".repeat(25)}`,
    `[0;m1sk-${"e".repeat(25)}`,
  ];

  it.each(harmless)("leaves %s unchanged", (text) => {
    expect(redact(text)).toBe(text);
  });
});
