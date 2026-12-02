import { describe, expect, it } from "vitest";
import type { JsonObject } from "./json.js";
import { systemMessage, userMessage } from "./messages.js";
import { RepositoryError } from "./repository-errors.js";
import {
  MAX_MESSAGE_JSON_LENGTH,
  MESSAGE_STATUSES,
  MAX_JSON_DEPTH,
  MAX_METADATA_JSON_LENGTH,
  assertAllowedTransition,
  assertRoleUnchanged,
  isAllowedTransition,
  isMessageStatus,
  isWithinJsonBounds,
  serializeBounded,
} from "./stored-message.js";

describe("isAllowedTransition", () => {
  const pairs = MESSAGE_STATUSES.flatMap((from) =>
    MESSAGE_STATUSES.map((to) => [from, to] as const),
  );

  it("covers all 16 pairs", () => {
    expect(pairs).toHaveLength(16);
  });

  it.each(pairs)("%s -> %s", (from, to) => {
    const expected = from === "streaming" && to !== "streaming";

    expect(isAllowedTransition(from, to)).toBe(expected);
  });
});

describe("assertAllowedTransition", () => {
  it("accepts streaming to complete", () => {
    expect(() => {
      assertAllowedTransition({ expected: "streaming", next: "complete" });
    }).not.toThrow();
  });

  it.each([
    ["streaming", "streaming"],
    ["complete", "failed"],
  ] as const)("rejects %s -> %s", (expected, next) => {
    expect(() => {
      assertAllowedTransition({ expected, next });
    }).toThrow(expect.objectContaining({ code: "invalid_status_transition" }));
  });
});

describe("serializeBounded", () => {
  // The JSON of a one-part user message is the text plus a fixed envelope.
  const envelopeLength = JSON.stringify(userMessage("")).length;
  const SECRET = "SECRET-thrown-text";

  function nestedObject(levels: number): JsonObject {
    let value: JsonObject = {};
    for (let level = 1; level < levels; level += 1) {
      value = { a: value };
    }
    return value;
  }

  function codeOf(action: () => unknown): unknown {
    try {
      action();
    } catch (error) {
      return error;
    }
    return undefined;
  }

  function expectRepositoryError(action: () => unknown, code: string): RepositoryError {
    const error = codeOf(action);
    expect(error).toBeInstanceOf(RepositoryError);
    expect(error).toMatchObject({ code });
    return error as RepositoryError;
  }

  it("returns the JSON text of the value", () => {
    expect(serializeBounded(userMessage("hi"), "message")).toBe(JSON.stringify(userMessage("hi")));
  });

  it("accepts a message exactly at the limit", () => {
    const message = userMessage("a".repeat(MAX_MESSAGE_JSON_LENGTH - envelopeLength));

    expect(serializeBounded(message, "message")).toHaveLength(MAX_MESSAGE_JSON_LENGTH);
  });

  it("rejects a message one character over the limit", () => {
    const message = userMessage("a".repeat(MAX_MESSAGE_JSON_LENGTH - envelopeLength + 1));

    expectRepositoryError(() => serializeBounded(message, "message"), "message_too_large");
  });

  it("applies the smaller metadata limit to metadata", () => {
    const overhead = JSON.stringify({ k: "" }).length;
    const atLimit = { k: "a".repeat(MAX_METADATA_JSON_LENGTH - overhead) };
    const overLimit = { k: "a".repeat(MAX_METADATA_JSON_LENGTH - overhead + 1) };

    expect(serializeBounded(atLimit, "metadata")).toHaveLength(MAX_METADATA_JSON_LENGTH);
    expectRepositoryError(() => serializeBounded(overLimit, "metadata"), "message_too_large");
    expect(serializeBounded(overLimit, "message")).toHaveLength(MAX_METADATA_JSON_LENGTH + 1);
  });

  it("accepts nesting of exactly MAX_JSON_DEPTH and rejects one level more", () => {
    expect(serializeBounded(nestedObject(MAX_JSON_DEPTH), "metadata")).toContain("{}");
    expectRepositoryError(
      () => serializeBounded(nestedObject(MAX_JSON_DEPTH + 1), "metadata"),
      "message_too_large",
    );
  });

  it("ignores brackets and quotes that sit inside strings when measuring depth", () => {
    const text = `${"[".repeat(MAX_JSON_DEPTH * 2)}\\"{`;

    expect(serializeBounded({ text }, "message")).toContain("[[[");
  });

  it.each([
    ["an object", nestedObject(200_000)],
    ["a toJSON result", { toJSON: () => nestedObject(200_000) }],
  ])("rejects %s too deep for stringify itself as too large", (_label, value) => {
    expectRepositoryError(() => serializeBounded(value, "message"), "message_too_large");
  });

  it("counts array nesting like object nesting", () => {
    let value: unknown = [];
    for (let level = 1; level <= MAX_JSON_DEPTH; level += 1) {
      value = [value];
    }

    expectRepositoryError(() => serializeBounded(value, "metadata"), "message_too_large");
  });

  it.each([
    ["a BigInt", { n: 1n }],
    ["undefined", undefined],
    ["a function", () => 1],
    [
      "a throwing getter",
      {
        get boom(): string {
          throw new Error(SECRET);
        },
      },
    ],
    [
      "a throwing toJSON",
      {
        toJSON(): string {
          throw new Error(SECRET);
        },
      },
    ],
    [
      "a cycle",
      (() => {
        const cyclic: Record<string, unknown> = {};
        cyclic["self"] = cyclic;
        return cyclic;
      })(),
    ],
  ])("turns %s into invalid_message without leaking the cause", (_label, value) => {
    const error = expectRepositoryError(
      () => serializeBounded(value, "message"),
      "invalid_message",
    );

    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(SECRET);
    expect(error.stack).not.toContain(SECRET);
    expect("cause" in error).toBe(false);
  });
});

describe("isWithinJsonBounds", () => {
  it("checks length and depth for the given kind", () => {
    expect(isWithinJsonBounds("[]", "metadata")).toBe(true);
    expect(isWithinJsonBounds("a".repeat(MAX_METADATA_JSON_LENGTH + 1), "metadata")).toBe(false);
    expect(isWithinJsonBounds("[".repeat(MAX_JSON_DEPTH + 1), "message")).toBe(false);
  });
});

describe("assertRoleUnchanged", () => {
  it("accepts the same role and rejects another or a non-object", () => {
    expect(() => {
      assertRoleUnchanged("user", userMessage("x"), "msg_1");
    }).not.toThrow();
    for (const replacement of [systemMessage("x"), null as never]) {
      expect(() => {
        assertRoleUnchanged("user", replacement, "msg_1");
      }).toThrow(expect.objectContaining({ code: "role_changed" }));
    }
  });
});

describe("isMessageStatus", () => {
  it.each(MESSAGE_STATUSES)("accepts %s", (status) => {
    expect(isMessageStatus(status)).toBe(true);
  });

  it.each(["done", "", null, undefined, 1])("rejects %s", (value) => {
    expect(isMessageStatus(value)).toBe(false);
  });
});
