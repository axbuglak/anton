import { CanonicalJsonError, TOOL_CALL_HASH_VECTORS, type JsonValue } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  TOOL_CALL_HASH_DOMAIN,
  ToolCallHashError,
  hashToolCall,
  isToolCallHash,
  toolCallHashesEqual,
} from "./tool-call-hash.js";

const parse = (text: string): JsonValue => JSON.parse(text) as JsonValue;

describe("hashToolCall", () => {
  it("is a 64 character lowercase hex SHA-256 and is pinned to the v1 format", () => {
    expect(hashToolCall("t", {})).toBe(
      "5aa6ced87639c3d76593f5f1700f249181dd2b1424250ec8d2a0b0cb29d0ad5e",
    );
    expect(TOOL_CALL_HASH_DOMAIN).toBe("anton.tool-args.v1");
  });

  it("ignores key order and whitespace of the source", () => {
    expect(hashToolCall("a.b", parse('{ "z": [1, {"y": 2, "x": 3}],\n "a": "s" }'))).toBe(
      hashToolCall("a.b", parse('{"a":"s","z":[1,{"x":3,"y":2}]}')),
    );
  });

  it("changes with any argument change, the tool ID, and array order", () => {
    const base = hashToolCall("a.b", { n: 1, list: [1, 2] });
    expect(hashToolCall("a.b", { n: 2, list: [1, 2] })).not.toBe(base);
    expect(hashToolCall("a.c", { n: 1, list: [1, 2] })).not.toBe(base);
    expect(hashToolCall("a.b", { n: 1, list: [2, 1] })).not.toBe(base);
    expect(hashToolCall("a.b", { n: 1, list: [1, 2], extra: null })).not.toBe(base);
  });

  it("does not normalise Unicode: NFC and NFD spellings hash differently", () => {
    expect(hashToolCall("a.b", { t: "é" })).not.toBe(hashToolCall("a.b", { t: "é" }));
  });

  it('treats 1 and 1.0 as one number and keeps the string "1" apart', () => {
    expect(hashToolCall("a.b", { n: 1 })).toBe(hashToolCall("a.b", parse('{"n":1.0}')));
    expect(hashToolCall("a.b", { n: 1 })).not.toBe(hashToolCall("a.b", { n: "1" }));
    expect(hashToolCall("a.b", { n: 0 })).toBe(hashToolCall("a.b", { n: -0 }));
  });

  it("cannot shift text between the tool ID and the arguments", () => {
    // Without a separator, tool "ab" with "c" and tool "a" with "bc" would collide.
    expect(hashToolCall("ab", "c")).not.toBe(hashToolCall("a", "bc"));
    // The separator is a line feed, which no tool ID can contain.
    expect(() => hashToolCall("a\nb", {})).toThrow(ToolCallHashError);
  });

  it("treats a __proto__ key as ordinary data", () => {
    const withProto = parse('{"__proto__":{"admin":true}}');
    expect(hashToolCall("a.b", withProto)).not.toBe(hashToolCall("a.b", {}));
    expect(hashToolCall("a.b", withProto)).toBe(
      hashToolCall("a.b", parse('{"__proto__":{"admin":true}}')),
    );
  });

  it.each([
    ["undefined", undefined],
    ["a function", () => 1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a bigint", 1n],
    ["a symbol", Symbol("s")],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["a nested undefined", { a: undefined }],
  ])("refuses %s with a typed error", (_name, value) => {
    expect(() => hashToolCall("a.b", value as JsonValue)).toThrow(CanonicalJsonError);
  });

  it("refuses a cycle, a too deep value and a too large value", () => {
    const cycle: { self?: unknown } = {};
    cycle.self = cycle;
    let deep: JsonValue = 1;
    for (let level = 0; level < 100; level += 1) deep = [deep];

    expect(() => hashToolCall("a.b", cycle as JsonValue)).toThrow(CanonicalJsonError);
    expect(() => hashToolCall("a.b", deep)).toThrow(CanonicalJsonError);
    expect(() => hashToolCall("a.b", "x".repeat(1_000_001))).toThrow(CanonicalJsonError);
  });

  it.each(["", "A.b", "a b", "a\nb", ".a", "1a", "a".repeat(65)])(
    "refuses the tool ID %j",
    (toolId) => {
      expect(() => hashToolCall(toolId, {})).toThrow(ToolCallHashError);
    },
  );
});

describe("toolCallHashesEqual", () => {
  const hash = hashToolCall("a.b", { n: 1 });

  it("is true for equal hashes and false for different ones", () => {
    expect(toolCallHashesEqual(hash, hash)).toBe(true);
    expect(toolCallHashesEqual(hash, hashToolCall("a.b", { n: 2 }))).toBe(false);
  });

  it.each([
    ["uppercase", hash.toUpperCase()],
    ["short", hash.slice(1)],
    ["long", `${hash}0`],
    ["non-hex", "z".repeat(64)],
    ["empty", ""],
    ["a number", 5],
    ["null", null],
    ["undefined", undefined],
  ])("is false, and never throws, for a %s value", (_name, other) => {
    expect(toolCallHashesEqual(hash, other)).toBe(false);
    expect(toolCallHashesEqual(other, hash)).toBe(false);
  });

  it("recognises a valid hash only in lowercase hex", () => {
    expect(isToolCallHash(hash)).toBe(true);
    expect(isToolCallHash(hash.toUpperCase())).toBe(false);
  });
});

describe("hashToolCall and Proxy objects", () => {
  it("refuses a Proxy at the top and nested, without calling its traps", () => {
    let touched = 0;
    const trap = new Proxy(
      { a: 1 },
      {
        get() {
          touched += 1;
          return 1;
        },
        ownKeys() {
          touched += 1;
          return ["a"];
        },
      },
    );
    expect(() => hashToolCall("a.b", trap as JsonValue)).toThrow(CanonicalJsonError);
    expect(() => hashToolCall("a.b", { deep: [trap] })).toThrow(CanonicalJsonError);
    expect(() => hashToolCall("a.b", new Proxy([1], {}))).toThrow(CanonicalJsonError);
    expect(touched).toBe(0);
  });

  it("hashes shared sub-objects quickly and refuses them when they expand past the cap", () => {
    let value: JsonValue = { x: 1 };
    for (let level = 0; level < 28; level += 1) value = { l: value, r: value };
    const started = Date.now();
    expect(() => hashToolCall("a.b", value)).toThrow(CanonicalJsonError);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe("golden vectors shared with agent-runtime", () => {
  it.each(TOOL_CALL_HASH_VECTORS)("$name", ({ toolId, input, hash }) => {
    expect(hashToolCall(toolId, input)).toBe(hash);
  });
});
