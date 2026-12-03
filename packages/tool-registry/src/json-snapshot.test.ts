import { describe, expect, it } from "vitest";
import { snapshotInputSchema, snapshotJson, type SnapshotLimits } from "./json-snapshot.js";
import { MAX_SCHEMA_KEY_LENGTH, MAX_SCHEMA_STRING_LENGTH } from "./limits.js";
import { HIDDEN_CODE_POINTS } from "./testing/hidden-text.js";

const LIMITS: SnapshotLimits = {
  maxDepth: 8,
  maxNodes: 1000,
  maxTotalChars: 10_000,
  rejectHiddenText: false,
};

const QUICK_MS = 500;

describe("snapshotJson", () => {
  it("copies plain JSON into a value that shares nothing with the original", () => {
    const original = { a: [1, { b: "x" }], c: null };

    const result = snapshotJson(original, LIMITS);

    expect(result).toEqual({ ok: true, value: original });
    expect(result.ok && result.value).not.toBe(original);
  });

  it("reads a getter exactly once, so a later change cannot alter what was checked", () => {
    let reads = 0;
    const original = {
      get value(): string {
        reads += 1;
        return reads === 1 ? "small" : "x".repeat(1_000_000);
      },
    };

    const result = snapshotJson(original, LIMITS);

    expect(reads).toBe(1);
    expect(result).toEqual({ ok: true, value: { value: "small" } });
  });

  it("never calls toJSON on an object or an array", () => {
    let calls = 0;
    const deep: unknown[] = [];
    let cursor = deep;
    for (let level = 0; level < 100; level += 1) {
      const next: unknown[] = [];
      cursor.push(next);
      cursor = next;
    }
    const withToJson = Object.assign([1], {
      toJSON() {
        calls += 1;
        return deep;
      },
    });

    const result = snapshotJson({ list: withToJson }, LIMITS);

    expect(calls).toBe(0);
    expect(result).toEqual({ ok: true, value: { list: [1] } });
  });

  it("rejects a sparse array with a huge length quickly", () => {
    const started = performance.now();

    const result = snapshotJson(new Array<unknown>(2 ** 27), LIMITS);

    expect(result).toEqual({ ok: false, reason: "too_large" });
    expect(performance.now() - started).toBeLessThan(QUICK_MS);
  });

  it("rejects a small array with a hole", () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(snapshotJson([1, , 3], LIMITS)).toEqual({ ok: false, reason: "not_json" });
  });

  it("reports too_large when the node budget is exceeded", () => {
    const wide = Array.from({ length: 2000 }, () => 1);

    expect(snapshotJson(wide, LIMITS)).toEqual({ ok: false, reason: "too_large" });
  });

  it("reports too_large when the character budget is exceeded", () => {
    expect(snapshotJson("x".repeat(10_001), LIMITS)).toEqual({ ok: false, reason: "too_large" });
  });

  it("rejects a cycle and a structure deeper than the limit", () => {
    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    let deep: unknown = 1;
    for (let level = 0; level < 20; level += 1) deep = [deep];

    expect(snapshotJson(cyclic, LIMITS).ok).toBe(false);
    expect(snapshotJson(deep, LIMITS).ok).toBe(false);
  });

  it.each([
    ["undefined", undefined],
    ["NaN", Number.NaN],
    ["Infinity", Infinity],
    ["a function", () => 1],
    ["a bigint", 10n],
    ["a symbol", Symbol("s")],
    ["a Date", new Date(0)],
    ["a Map", new Map()],
    ["a URL", new URL("https://example.test")],
  ])("rejects %s", (_label, value) => {
    expect(snapshotJson({ v: value }, LIMITS)).toEqual({ ok: false, reason: "not_json" });
  });

  it("turns a throwing getter and a hostile proxy into not_json without throwing", () => {
    const throwing = {
      get a(): string {
        throw new Error("boom");
      },
    };
    const proxy = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("boom");
        },
      },
    );

    expect(snapshotJson(throwing, LIMITS)).toEqual({ ok: false, reason: "not_json" });
    expect(snapshotJson(proxy, LIMITS)).toEqual({ ok: false, reason: "not_json" });
  });

  it("keeps an own __proto__ key as plain data and does not pollute prototypes", () => {
    const original = JSON.parse('{"__proto__":{"polluted":true},"a":1}') as unknown;

    const result = snapshotJson(original, LIMITS);

    expect(result.ok).toBe(true);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(result.ok && Object.keys(result.value as object)).toEqual(["__proto__", "a"]);
  });

  it("normalizes -0 to 0", () => {
    expect(snapshotJson(-0, LIMITS)).toEqual({ ok: true, value: 0 });
    expect(Object.is((snapshotJson(-0, LIMITS) as { value: number }).value, 0)).toBe(true);
  });
});

describe("snapshotJson with per-string limits and hidden text", () => {
  const strict: SnapshotLimits = {
    ...LIMITS,
    maxStringLength: 10,
    maxKeyLength: 5,
    rejectHiddenText: true,
  };

  it("caps string values and keys separately", () => {
    expect(snapshotJson({ ok: "x".repeat(10) }, strict).ok).toBe(true);
    expect(snapshotJson({ ok: "x".repeat(11) }, strict).ok).toBe(false);
    expect(snapshotJson({ [`k`.repeat(5)]: 1 }, strict).ok).toBe(true);
    expect(snapshotJson({ [`k`.repeat(6)]: 1 }, strict).ok).toBe(false);
  });

  it.each(HIDDEN_CODE_POINTS)("rejects %s in a string value and in a key", (_l, codePoint) => {
    const text = `a${String.fromCodePoint(codePoint)}b`;

    expect(snapshotJson({ v: text }, strict).ok).toBe(false);
    expect(snapshotJson({ [text]: 1 }, strict).ok).toBe(false);
    expect(snapshotJson([text], strict).ok).toBe(false);
  });
});

describe("snapshotInputSchema", () => {
  it("returns a clone for a bounded schema", () => {
    const schema = { type: "object", properties: {}, additionalProperties: false };

    const result = snapshotInputSchema(schema);

    expect(result).toEqual(schema);
    expect(result).not.toBe(schema);
  });

  it("rejects non-objects", () => {
    for (const value of ["x", 1, null, undefined, []]) {
      expect(snapshotInputSchema(value)).toBeUndefined();
    }
  });

  it(`rejects a string over ${String(MAX_SCHEMA_STRING_LENGTH)} characters, accepts exactly the limit`, () => {
    expect(
      snapshotInputSchema({ description: "d".repeat(MAX_SCHEMA_STRING_LENGTH) }),
    ).toBeDefined();
    expect(
      snapshotInputSchema({ description: "d".repeat(MAX_SCHEMA_STRING_LENGTH + 1) }),
    ).toBeUndefined();
  });

  it(`rejects a key over ${String(MAX_SCHEMA_KEY_LENGTH)} characters`, () => {
    expect(snapshotInputSchema({ [`k`.repeat(MAX_SCHEMA_KEY_LENGTH)]: 1 })).toBeDefined();
    expect(snapshotInputSchema({ [`k`.repeat(MAX_SCHEMA_KEY_LENGTH + 1)]: 1 })).toBeUndefined();
  });

  it("rejects a schema whose serialized size is over the byte limit", () => {
    const wide = Object.fromEntries(
      Array.from({ length: 200 }, (_u, index) => [`k${String(index)}`, "v".repeat(100)]),
    );

    expect(snapshotInputSchema(wide)).toBeUndefined();
  });
});
