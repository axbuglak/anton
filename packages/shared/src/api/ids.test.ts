import { describe, expect, it } from "vitest";
import { conversationIdSchema, messageIdSchema, runIdSchema } from "./ids.js";

const ULID_SUFFIX = "01HZX3Y0A1B2C3D4E5F6G7H8J9";
const MAX_SUFFIX_LENGTH = 64;

const CASES = [
  { name: "conversation", prefix: "conv", schema: conversationIdSchema },
  { name: "message", prefix: "msg", schema: messageIdSchema },
  { name: "run", prefix: "run", schema: runIdSchema },
] as const;

describe.each(CASES)("$name id schema", ({ prefix, schema }) => {
  it("accepts a prefixed ULID", () => {
    expect(schema.safeParse(`${prefix}_${ULID_SUFFIX}`).success).toBe(true);
  });

  it("accepts the shortest and the longest suffix", () => {
    expect(schema.safeParse(`${prefix}_A`).success).toBe(true);
    expect(schema.safeParse(`${prefix}_${"a".repeat(MAX_SUFFIX_LENGTH)}`).success).toBe(true);
  });

  it("rejects a suffix that is too long or empty", () => {
    expect(schema.safeParse(`${prefix}_${"a".repeat(MAX_SUFFIX_LENGTH + 1)}`).success).toBe(false);
    expect(schema.safeParse(`${prefix}_`).success).toBe(false);
    expect(schema.safeParse("").success).toBe(false);
  });

  it.each([
    ["trailing newline", `${prefix}_${ULID_SUFFIX}\n`],
    ["leading newline", `\n${prefix}_${ULID_SUFFIX}`],
    ["embedded newline", `${prefix}_01HZX3\nY0A1`],
    ["trailing space", `${prefix}_${ULID_SUFFIX} `],
    ["fullwidth letters", `${prefix}_ＡＢＣ`],
    ["cyrillic lookalike", `${prefix}_АBC`],
    ["unicode digit", `${prefix}_٣`],
    ["path separator", `${prefix}_a/b`],
    ["dash", `${prefix}_a-b`],
    ["wrong prefix", `other_${ULID_SUFFIX}`],
    ["no prefix", ULID_SUFFIX],
    ["upper-case prefix", `${prefix.toUpperCase()}_${ULID_SUFFIX}`],
  ])("rejects %s", (_label, value) => {
    expect(schema.safeParse(value).success).toBe(false);
  });

  it("rejects non-strings", () => {
    expect(schema.safeParse(undefined).success).toBe(false);
    expect(schema.safeParse(1).success).toBe(false);
    expect(schema.safeParse(null).success).toBe(false);
  });
});

describe("id schemas are not interchangeable", () => {
  it("rejects an id of another kind", () => {
    expect(conversationIdSchema.safeParse(`msg_${ULID_SUFFIX}`).success).toBe(false);
    expect(messageIdSchema.safeParse(`run_${ULID_SUFFIX}`).success).toBe(false);
    expect(runIdSchema.safeParse(`conv_${ULID_SUFFIX}`).success).toBe(false);
  });
});
