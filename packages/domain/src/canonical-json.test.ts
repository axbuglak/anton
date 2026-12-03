import { describe, expect, it } from "vitest";
import { CanonicalJsonError, canonicalJson } from "./canonical-json.js";
import type { JsonValue } from "./json.js";
import { MAX_JSON_DEPTH } from "./stored-message.js";

function reasonOf(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error instanceof CanonicalJsonError ? error.reason : error;
  }
  return undefined;
}

function nested(depth: number): JsonValue {
  let value: JsonValue = 1;
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

describe("canonicalJson", () => {
  it("sorts keys recursively and writes no whitespace", () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: "x" } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":2,"z":1}]},"b":1}',
    );
  });

  it("gives the same text for any key order", () => {
    expect(canonicalJson({ one: 1, two: 2 })).toBe(canonicalJson({ two: 2, one: 1 }));
  });

  it("keeps array order", () => {
    expect(canonicalJson([2, 1])).toBe("[2,1]");
  });

  it("sorts keys by UTF-16 code unit, not by locale", () => {
    // "B" (66) < "a" (97) < "é" (233); a locale sort would put "a" first.
    expect(canonicalJson({ é: 1, a: 2, B: 3 })).toBe('{"B":3,"a":2,"é":1}');
    // An astral character sorts by its high surrogate (0xD83D), before U+FF5E.
    expect(canonicalJson({ "～": 1, "\u{1F600}": 2 })).toBe('{"😀":2,"～":1}');
  });

  it("writes numbers like JSON.stringify and turns -0 into 0", () => {
    expect(canonicalJson([-0, 0, 1.5, 1e21, 1e-7, -3])).toBe("[0,0,1.5,1e+21,1e-7,-3]");
  });

  it("escapes strings and keys", () => {
    expect(canonicalJson({ 'a"b': 'line\n"quote"' })).toBe('{"a\\"b":"line\\n\\"quote\\""}');
  });

  it("writes scalars and empty containers", () => {
    expect(canonicalJson(null)).toBe("null");
    expect(canonicalJson(true)).toBe("true");
    expect(canonicalJson("x")).toBe('"x"');
    expect(canonicalJson({})).toBe("{}");
    expect(canonicalJson([])).toBe("[]");
  });

  it("treats __proto__ as an ordinary key", () => {
    const parsed = JSON.parse('{"__proto__":{"x":1},"a":2}') as JsonValue;
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"x":1},"a":2}');
  });

  it("accepts the maximum depth and rejects one level more", () => {
    expect(reasonOf(() => canonicalJson(nested(MAX_JSON_DEPTH - 1)))).toBeUndefined();
    expect(reasonOf(() => canonicalJson(nested(MAX_JSON_DEPTH + 1)))).toBe("too_deep");
  });

  it("allows the same object twice when it is not an ancestor of itself", () => {
    const shared = { a: 1 };
    expect(canonicalJson([shared, shared])).toBe('[{"a":1},{"a":1}]');
  });

  it.each([
    ["undefined", undefined],
    ["a function", () => 1],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["a bigint", 1n],
    ["a symbol", Symbol("s")],
    ["an undefined member", { a: undefined }],
    ["a sparse array", new Array<number>(3)],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
  ])("rejects %s as not JSON", (_name, value) => {
    expect(reasonOf(() => canonicalJson(value as JsonValue))).toBe("not_json");
  });

  it("rejects a cycle in an object and in an array", () => {
    const object: { self?: unknown } = {};
    object.self = object;
    const array: unknown[] = [];
    array.push(array);

    expect(reasonOf(() => canonicalJson(object as JsonValue))).toBe("cyclic");
    expect(reasonOf(() => canonicalJson(array as JsonValue))).toBe("cyclic");
  });

  it("never echoes the rejected value in the error", () => {
    const error = new CanonicalJsonError("not_json");
    expect(error.message).toBe("The value is not JSON data.");
    expect(error.name).toBe("CanonicalJsonError");
  });
});
