import { describe, expect, it } from "vitest";
import { CanonicalJsonError, MAX_CANONICAL_JSON_CHARS, canonicalJson } from "./canonical-json.js";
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

describe("canonicalJson hardening (ADR-0038)", () => {
  it("refuses a symbol key, a non-enumerable key, an accessor and extra array keys", () => {
    const withSymbol = { a: 1, [Symbol("s")]: 2 };
    const hidden = { a: 1 };
    Object.defineProperty(hidden, "b", { value: 2, enumerable: false });
    const accessor = {
      get a() {
        return 1;
      },
    };
    const array = [1, 2];
    (array as unknown as Record<string, number>)["x"] = 3;

    for (const value of [withSymbol, hidden, accessor, array]) {
      expect(reasonOf(() => canonicalJson(value as JsonValue))).toBe("not_json");
    }
  });

  it("refuses text above the size cap, and accepts text at it", () => {
    expect(reasonOf(() => canonicalJson("x".repeat(MAX_CANONICAL_JSON_CHARS) as JsonValue))).toBe(
      "too_large",
    );
    expect(
      reasonOf(() => canonicalJson("x".repeat(MAX_CANONICAL_JSON_CHARS - 2) as JsonValue)),
    ).toBeUndefined();
  });

  it("does not normalise Unicode: NFC and NFD spellings differ", () => {
    expect(canonicalJson("é")).not.toBe(canonicalJson("é"));
  });

  it('writes 1 and 1.0 alike (one JS number) and keeps the string "1" apart', () => {
    expect(canonicalJson(1.0)).toBe(canonicalJson(1));
    expect(canonicalJson("1")).not.toBe(canonicalJson(1));
  });
});

describe("canonicalJson review hardening", () => {
  it("refuses an array accessor, so a getter cannot answer differently each time", () => {
    let calls = 0;
    const items = [0];
    Object.defineProperty(items, 0, {
      get() {
        calls += 1;
        return calls;
      },
      enumerable: true,
    });
    expect(reasonOf(() => canonicalJson(items as JsonValue))).toBe("not_json");
    expect(calls).toBe(0);
  });

  it("refuses holes, also in the middle, and a symbol on an array", () => {
    // eslint-disable-next-line no-sparse-arrays
    const holes = [1, , 3];
    const symbol = [1];
    (symbol as unknown as Record<symbol, number>)[Symbol("s")] = 1;
    expect(reasonOf(() => canonicalJson(holes as JsonValue))).toBe("not_json");
    expect(reasonOf(() => canonicalJson(symbol as JsonValue))).toBe("not_json");
  });

  it("stops early on shared sub-objects instead of expanding them", () => {
    let value: JsonValue = { x: 1 };
    for (let level = 0; level < 28; level += 1) value = { l: value, r: value };
    const started = Date.now();
    expect(reasonOf(() => canonicalJson(value))).toBe("too_large");
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it("stops early on a wide array of long strings", () => {
    const wide = Array.from({ length: 50 }, () => "x".repeat(MAX_CANONICAL_JSON_CHARS / 10));
    expect(reasonOf(() => canonicalJson(wide))).toBe("too_large");
  });

  it("compares NFC and NFD spelled with escapes", () => {
    expect(canonicalJson("\u00e9")).not.toBe(canonicalJson("e\u0301"));
  });

  it("accepts text of exactly the cap and refuses one more", () => {
    // A string value costs its length plus two quotes.
    expect(reasonOf(() => canonicalJson("x".repeat(MAX_CANONICAL_JSON_CHARS - 2)))).toBeUndefined();
    expect(reasonOf(() => canonicalJson("x".repeat(MAX_CANONICAL_JSON_CHARS - 1)))).toBe(
      "too_large",
    );
  });
});
