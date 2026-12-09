import { describe, expect, it } from "vitest";
import {
  MAX_CURSOR_LENGTH,
  MAX_PAGE_LIMIT,
  MAX_REQUEST_TITLE_LENGTH,
  MAX_SEND_TEXT_LENGTH,
  MIN_PAGE_LIMIT,
  createConversationRequestSchema,
  listQuerySchema,
  sendMessageRequestSchema,
  updateConversationRequestSchema,
} from "./requests.js";

describe("request limits", () => {
  it("pins the documented values", () => {
    expect(MAX_SEND_TEXT_LENGTH).toBe(32_000);
    expect(MAX_REQUEST_TITLE_LENGTH).toBe(200);
    expect(MIN_PAGE_LIMIT).toBe(1);
    expect(MAX_PAGE_LIMIT).toBe(200);
    expect(MAX_CURSOR_LENGTH).toBe(512);
  });
});

describe("length semantics match the domain (trimmed UTF-16 units)", () => {
  const EMOJI = "\u{1F600}"; // two UTF-16 units, one code point
  const titleCases = [
    ["create", createConversationRequestSchema],
    ["update", updateConversationRequestSchema],
  ] as const;

  it.each(titleCases)("%s: a title of 100 emoji (200 units) passes, 101 fails", (_name, schema) => {
    expect(schema.safeParse({ title: EMOJI.repeat(MAX_REQUEST_TITLE_LENGTH / 2) }).success).toBe(
      true,
    );
    expect(
      schema.safeParse({ title: EMOJI.repeat(MAX_REQUEST_TITLE_LENGTH / 2 + 1) }).success,
    ).toBe(false);
  });

  it.each(titleCases)(
    "%s: surrounding whitespace does not count toward the title limit",
    (_n, schema) => {
      const atLimit = "a".repeat(MAX_REQUEST_TITLE_LENGTH);
      expect(schema.safeParse({ title: `${atLimit}\n` }).success).toBe(true);
      expect(schema.safeParse({ title: `  ${atLimit}  ` }).success).toBe(true);
      expect(schema.safeParse({ title: `${atLimit}a\n` }).success).toBe(false);
    },
  );

  it("counts send text in UTF-16 units: 16,000 emoji pass, one more fails", () => {
    const half = MAX_SEND_TEXT_LENGTH / 2;
    expect(sendMessageRequestSchema.safeParse({ text: EMOJI.repeat(half) }).success).toBe(true);
    expect(sendMessageRequestSchema.safeParse({ text: EMOJI.repeat(half + 1) }).success).toBe(
      false,
    );
  });

  it("does not count surrounding whitespace of send text", () => {
    const atLimit = "a".repeat(MAX_SEND_TEXT_LENGTH);
    expect(sendMessageRequestSchema.safeParse({ text: `${atLimit}\n` }).success).toBe(true);
    expect(sendMessageRequestSchema.safeParse({ text: `\n${atLimit}a\n` }).success).toBe(false);
  });

  it("leaves emptiness and control characters to the domain", () => {
    expect(sendMessageRequestSchema.safeParse({ text: "\u0000" }).success).toBe(true);
    expect(createConversationRequestSchema.safeParse({ title: "   " }).success).toBe(true);
  });
});

describe("createConversationRequestSchema", () => {
  it("accepts an empty body and a title", () => {
    expect(createConversationRequestSchema.safeParse({}).success).toBe(true);
    expect(createConversationRequestSchema.safeParse({ title: "Plan" }).success).toBe(true);
  });

  it("accepts a title of the maximum length and rejects one character more", () => {
    const atLimit = "a".repeat(MAX_REQUEST_TITLE_LENGTH);
    expect(createConversationRequestSchema.safeParse({ title: atLimit }).success).toBe(true);
    expect(createConversationRequestSchema.safeParse({ title: `${atLimit}a` }).success).toBe(false);
  });

  it("rejects unknown keys and a non-string title", () => {
    expect(createConversationRequestSchema.safeParse({ extra: 1 }).success).toBe(false);
    expect(createConversationRequestSchema.safeParse({ title: 1 }).success).toBe(false);
    expect(createConversationRequestSchema.safeParse({ title: null }).success).toBe(false);
  });
});

describe("updateConversationRequestSchema", () => {
  it("accepts a title, an archived flag, or both", () => {
    expect(updateConversationRequestSchema.safeParse({ title: "New" }).success).toBe(true);
    expect(updateConversationRequestSchema.safeParse({ archived: true }).success).toBe(true);
    expect(updateConversationRequestSchema.safeParse({ archived: false }).success).toBe(true);
    expect(
      updateConversationRequestSchema.safeParse({ title: "New", archived: false }).success,
    ).toBe(true);
  });

  it("requires at least one key", () => {
    expect(updateConversationRequestSchema.safeParse({}).success).toBe(false);
  });

  it("rejects unknown keys, even next to a valid one", () => {
    expect(updateConversationRequestSchema.safeParse({ title: "x", id: "conv_1" }).success).toBe(
      false,
    );
  });

  it("enforces the title maximum", () => {
    const atLimit = "a".repeat(MAX_REQUEST_TITLE_LENGTH);
    expect(updateConversationRequestSchema.safeParse({ title: atLimit }).success).toBe(true);
    expect(updateConversationRequestSchema.safeParse({ title: `${atLimit}a` }).success).toBe(false);
  });

  it.each([["true"], [1], [0], [null]])("rejects non-boolean archived %j", (archived) => {
    expect(updateConversationRequestSchema.safeParse({ archived }).success).toBe(false);
  });

  it("accepts retrievalEnabled as a boolean or null (reset), alone or with another key", () => {
    for (const retrievalEnabled of [true, false, null]) {
      expect(updateConversationRequestSchema.safeParse({ retrievalEnabled }).success).toBe(true);
    }
    expect(
      updateConversationRequestSchema.safeParse({ title: "x", retrievalEnabled: false }).success,
    ).toBe(true);
  });

  it.each([["true"], [1], [0], ["off"]])("rejects non-boolean retrievalEnabled %j", (value) => {
    expect(updateConversationRequestSchema.safeParse({ retrievalEnabled: value }).success).toBe(
      false,
    );
  });
});

describe("sendMessageRequestSchema", () => {
  it("accepts text up to the maximum and rejects one character more", () => {
    const atLimit = "a".repeat(MAX_SEND_TEXT_LENGTH);
    expect(sendMessageRequestSchema.safeParse({ text: atLimit }).success).toBe(true);
    expect(sendMessageRequestSchema.safeParse({ text: `${atLimit}a` }).success).toBe(false);
  });

  it("leaves empty-text policy to the use case", () => {
    expect(sendMessageRequestSchema.safeParse({ text: "" }).success).toBe(true);
  });

  it("rejects a missing or non-string text", () => {
    expect(sendMessageRequestSchema.safeParse({}).success).toBe(false);
    expect(sendMessageRequestSchema.safeParse({ text: 1 }).success).toBe(false);
    expect(sendMessageRequestSchema.safeParse({ text: ["a"] }).success).toBe(false);
    expect(sendMessageRequestSchema.safeParse({ text: null }).success).toBe(false);
  });

  it("rejects unknown keys", () => {
    expect(sendMessageRequestSchema.safeParse({ text: "hi", role: "system" }).success).toBe(false);
  });
});

describe("listQuerySchema", () => {
  it("accepts an empty query", () => {
    expect(listQuerySchema.parse({})).toEqual({});
  });

  it.each([
    ["1", 1],
    ["50", 50],
    ["200", 200],
    // Leading zeros match the digit pattern and parse as the number: harmless, so accepted.
    ["007", 7],
  ])("parses limit %j as %i", (limit, expected) => {
    expect(listQuerySchema.parse({ limit })).toEqual({ limit: expected });
  });

  it.each(["0", "201", "1000", "abc", "1.5", "-1", "+1", "1e2", "", " 5", "5 ", "5\n", "٣"])(
    "rejects limit %j",
    (limit) => {
      expect(listQuerySchema.safeParse({ limit }).success).toBe(false);
    },
  );

  it("rejects a numeric limit: query values are strings", () => {
    expect(listQuerySchema.safeParse({ limit: 5 }).success).toBe(false);
  });

  it("accepts a cursor up to the maximum length and rejects one more", () => {
    const atLimit = "c".repeat(MAX_CURSOR_LENGTH);
    expect(listQuerySchema.safeParse({ cursor: atLimit }).success).toBe(true);
    expect(listQuerySchema.safeParse({ cursor: `${atLimit}c` }).success).toBe(false);
  });

  it("rejects unknown keys", () => {
    expect(listQuerySchema.safeParse({ limit: "5", offset: "1" }).success).toBe(false);
  });
});
