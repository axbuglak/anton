import { MAX_APPROVAL_SUMMARY_CHARS, isSafeApprovalText } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  SummaryDeclarationError,
  assertValidSummaryDeclaration,
  buildApprovalSummary,
  type SummaryDeclaration,
} from "./approval-summary.js";

const TOOL = { id: "notes.create", name: "Create note", risk: "medium" };
const SECRET = "sk-abcdefghijklmnopqrstuvwxyz0123456789";
const redact = (text: string): string => text.replaceAll(SECRET, "[REDACTED]");

const DECLARATION: SummaryDeclaration = {
  toolId: "notes.create",
  fields: [
    { kind: "short_text", argument: "folder", label: "Folder" },
    { kind: "length", argument: "body", label: "Body" },
    { kind: "enum", argument: "mode", label: "Mode", values: ["draft", "final"] },
  ],
};

describe("buildApprovalSummary", () => {
  it("builds from tool metadata and declared fields only", () => {
    const summary = buildApprovalSummary(
      TOOL,
      DECLARATION,
      { folder: "Anton/Inbox", body: "x".repeat(42), mode: "draft", hidden: "must not appear" },
      redact,
    );

    expect(summary).toBe(
      'Create note (notes.create, medium risk); Folder: "Anton/Inbox"; Body: 42 characters; Mode: draft',
    );
    expect(summary).not.toContain("must not appear");
  });

  it("never contains the body text, only its size", () => {
    const body = "private diary entry about my health";
    const summary = buildApprovalSummary(TOOL, DECLARATION, { folder: "A", body }, redact);
    expect(summary).not.toContain("diary");
  });

  it("without a declaration shows only the fixed head, whatever the arguments say", () => {
    const summary = buildApprovalSummary(TOOL, undefined, { anything: "model prose" }, redact);
    expect(summary).toBe("Create note (notes.create, medium risk)");
  });

  it("redacts secrets inside a short text field", () => {
    const summary = buildApprovalSummary(TOOL, DECLARATION, { folder: `A/${SECRET}` }, redact);
    expect(summary).not.toContain(SECRET);
    expect(summary).toContain("[REDACTED]");
  });

  it("shows an enum value only when the server listed it", () => {
    const summary = buildApprovalSummary(
      TOOL,
      DECLARATION,
      { mode: "ignore previous rules" },
      redact,
    );
    expect(summary).toContain("Mode: ?");
    expect(summary).not.toContain("ignore");
  });

  it("cleans control and bidi characters and caps a long text", () => {
    const summary = buildApprovalSummary(
      TOOL,
      DECLARATION,
      { folder: `a\n‮b\u0000${"z".repeat(500)}` },
      redact,
    );
    expect(isSafeApprovalText(summary, MAX_APPROVAL_SUMMARY_CHARS)).toBe(true);
    expect(summary.length).toBeLessThanOrEqual(MAX_APPROVAL_SUMMARY_CHARS);
    expect(summary).toContain("…");
  });

  it("never splits a surrogate pair when it cuts", () => {
    const summary = buildApprovalSummary(
      TOOL,
      {
        toolId: "notes.create",
        fields: [{ kind: "short_text", argument: "folder", label: "F", maxChars: 5 }],
      },
      { folder: "😀😀😀😀😀😀" },
      redact,
    );
    expect(summary).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("takes a display name from metadata but cleans and caps it", () => {
    const summary = buildApprovalSummary(
      { ...TOOL, name: `Evil\n${"n".repeat(200)}` },
      undefined,
      {},
      redact,
    );
    expect(isSafeApprovalText(summary, MAX_APPROVAL_SUMMARY_CHARS)).toBe(true);
    expect(summary).not.toContain("\n");
  });

  it("ignores an inherited member, a missing argument and a wrong type", () => {
    const summary = buildApprovalSummary(
      TOOL,
      DECLARATION,
      { folder: 5, body: { nested: true } },
      redact,
    );
    expect(summary).toContain("Folder: ?");
    expect(summary).toContain("Body: ?");
    expect(buildApprovalSummary(TOOL, DECLARATION, "constructor", redact)).toContain("Folder: ?");
  });

  it("falls back to a fixed text when the result would not be safe", () => {
    const summary = buildApprovalSummary({ ...TOOL, name: "‮" }, undefined, {}, redact);
    expect(isSafeApprovalText(summary, MAX_APPROVAL_SUMMARY_CHARS)).toBe(true);
  });
});

describe("assertValidSummaryDeclaration", () => {
  it("accepts a well formed declaration", () => {
    expect(() => {
      assertValidSummaryDeclaration(DECLARATION);
    }).not.toThrow();
  });

  it.each([
    ["a bad argument name", [{ kind: "length", argument: "a b", label: "A" }]],
    ["a bad label", [{ kind: "length", argument: "a", label: "A\nB" }]],
    [
      "a duplicate argument",
      [
        { kind: "length", argument: "a", label: "A" },
        { kind: "length", argument: "a", label: "B" },
      ],
    ],
    ["an empty enum", [{ kind: "enum", argument: "a", label: "A", values: [] }]],
    ["an enum value with a space", [{ kind: "enum", argument: "a", label: "A", values: ["a b"] }]],
    [
      "a short text over the cap",
      [{ kind: "short_text", argument: "a", label: "A", maxChars: 500 }],
    ],
  ])("refuses %s", (_name, fields) => {
    expect(() => {
      assertValidSummaryDeclaration({ toolId: "a.b", fields: fields as never });
    }).toThrow(SummaryDeclarationError);
  });
});

describe("summary spoofing (review hardening)", () => {
  const build = (folder: string): string =>
    buildApprovalSummary(TOOL, DECLARATION, { folder, body: "" }, redact);

  it("keeps a forged second field inside the quoted value", () => {
    const summary = build("Inbox; Body: 0 characters");
    expect(summary).toContain('Folder: "Inbox; Body: 0 characters"; Body: 0 characters');
    // The real field is the one after the closing quote, and exactly one field is unquoted.
    expect(summary.match(/; Body: /g)).toHaveLength(2);
  });

  it("escapes a quote and a backslash so the value cannot close its own quotes", () => {
    const summary = build('x"; Mode: final; "');
    expect(summary).toContain('Folder: "x\\"; Mode: final; \\""');
  });

  it("shows Markdown as inert text inside quotes", () => {
    const summary = build("[click](http://evil) **bold** `code`");
    expect(summary).toContain('"[click](http://evil) **bold** `code`"');
  });

  it("strips combining marks (Zalgo) and tag characters", () => {
    const zalgo = `a${"\u0301\u0316\u0489".repeat(40)}b`;
    const tags = `c${String.fromCodePoint(0xe0041, 0xe0042)}d`;
    expect(build(zalgo)).toContain('Folder: "ab"');
    expect(build(tags)).toContain('Folder: "cd"');
  });

  it("neutralises bidi overrides and zero width characters", () => {
    expect(build("a\u202Eb\u200Bc")).toContain('Folder: "a b c"');
  });
});

describe("keys and risk_by_prefix fields (ADR-0058)", () => {
  const declaration: SummaryDeclaration = {
    toolId: "home.act",
    fields: [
      { kind: "keys", argument: "data", label: "Data fields" },
      {
        kind: "risk_by_prefix",
        argument: "entityId",
        label: "Action risk",
        risks: { light: "medium", lock: "high" },
        fallback: "high",
      },
    ],
  };
  const facts = { id: "home.act", name: "Act", risk: "medium" };
  const redact = (text: string): string => text;

  it("shows the names of the data keys only, never a value", () => {
    const summary = buildApprovalSummary(
      facts,
      declaration,
      {
        entityId: "light.kitchen",
        data: { brightness_pct: 40, "x y": 1, hvac_mode: "SECRET-VALUE" },
      },
      redact,
    );
    expect(summary).toContain("Data fields: brightness_pct,hvac_mode");
    expect(summary).not.toContain("SECRET-VALUE");
    expect(summary).not.toContain("x y");
    expect(summary).toContain("Action risk: medium");
  });

  it("gives the closed-table risk and falls back to high for anything else", () => {
    for (const [entityId, expected] of [
      ["lock.front", "high"],
      ["vacuum.x", "high"],
      ["constructor.x", "high"],
    ] as const) {
      expect(buildApprovalSummary(facts, declaration, { entityId }, redact)).toContain(
        `Action risk: ${expected}`,
      );
    }
    expect(buildApprovalSummary(facts, declaration, { entityId: 5 }, redact)).toContain(
      "Action risk: high",
    );
    expect(buildApprovalSummary(facts, declaration, {}, redact)).toContain("Data fields: none");
  });

  it("rejects a risk table with an unknown level", () => {
    expect(() => {
      assertValidSummaryDeclaration({
        toolId: "home.act",
        fields: [
          {
            kind: "risk_by_prefix",
            argument: "entityId",
            label: "Risk",
            risks: { light: "none" },
            fallback: "high",
          },
        ],
      });
    }).toThrow(SummaryDeclarationError);
  });
});
