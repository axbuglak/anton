import { describe, expect, it } from "vitest";
import { MAX_INPUT_SCHEMA_BYTES } from "./limits.js";
import { ToolRegistryError } from "./tool-errors.js";
import { validateToolMetadata } from "./tool-metadata.js";

const SENTINEL = "SECRET-fuzz-9c1d";
const FIXED_MESSAGE = "The tool definition is invalid.";
const CASES = 600;

/** mulberry32: a tiny seeded PRNG, so a failure reproduces from the seed alone. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;

function pick<T>(random: Random, items: readonly T[]): T {
  return items[Math.floor(random() * items.length)] as T;
}

function randomString(random: Random): string {
  const alphabets = [
    "abcdefghijklmnopqrstuvwxyz",
    "ABC_.-0123456789",
    "\u0000\u001b\u007f‮⁦‎",
    "пошукЖ🔍é",
    ` ${SENTINEL}`,
  ];
  const length = pick(random, [0, 1, 2, 5, 20, 70, 1100, 20_000]);
  const alphabet = pick(random, alphabets);
  return Array.from({ length }, () => alphabet[Math.floor(random() * alphabet.length)]).join("");
}

function randomLeaf(random: Random): unknown {
  return pick<() => unknown>(random, [
    () => randomString(random),
    () => Math.floor(random() * 300_000) - 1000,
    () => random() * 1e9,
    () => pick(random, [Number.NaN, Infinity, -Infinity, -0]),
    () => pick(random, [true, false, null, undefined]),
    () => 10n,
    () => Symbol(SENTINEL),
    () => () => SENTINEL,
    () => new Date(0),
    () => new Map(),
    () => new Uint8Array(4),
  ])();
}

function randomValue(random: Random, depth: number): unknown {
  if (depth <= 0 || random() < 0.4) return randomLeaf(random);
  if (random() < 0.4) {
    return Array.from({ length: Math.floor(random() * 5) }, () => randomValue(random, depth - 1));
  }
  const object: Record<string, unknown> = {};
  const keys = ["id", "description", "__proto__", "constructor", "prototype", SENTINEL, "type"];
  for (let index = 0; index < Math.floor(random() * 5); index += 1) {
    Object.defineProperty(object, pick(random, keys), {
      value: randomValue(random, depth - 1),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  return object;
}

function validBase(): Record<string, unknown> {
  return {
    id: "fuzz.tool",
    description: "A fuzz tool.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    risk: "low",
    permissions: ["memory.read"],
    timeoutMs: 1000,
    enabled: true,
    source: "native",
  };
}

function nestedArray(depth: number): unknown {
  let value: unknown = [];
  for (let level = 0; level < depth; level += 1) value = [value];
  return value;
}

function nestedObject(depth: number): unknown {
  let value: unknown = {};
  for (let level = 0; level < depth; level += 1) value = { key: value };
  return value;
}

function hostileValue(random: Random): unknown {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic["self"] = cyclic;
  const cyclicArray: unknown[] = [];
  cyclicArray.push(cyclicArray);
  const shared = { leaf: SENTINEL };
  const wide: Record<string, unknown> = {};
  for (let index = 0; index < 60; index += 1) wide[`k${String(index)}`] = shared;
  const fan = Array.from({ length: 60 }, () => wide);
  return pick<() => unknown>(random, [
    () => cyclic,
    () => cyclicArray,
    () => nestedArray(50_000),
    () => nestedObject(50_000),
    () => ({ type: "object", wide, fan }),
    () => JSON.parse(`{"__proto__":{"polluted":"${SENTINEL}"},"type":"object"}`) as unknown,
    () => Object.create(null) as unknown,
    () =>
      new Proxy(
        {},
        {
          ownKeys: () => {
            throw new Error(SENTINEL);
          },
        },
      ),
    () => ({
      get type(): string {
        throw new Error(SENTINEL);
      },
    }),
    () => ({ [Symbol(SENTINEL)]: 1 }),
    () => "x".repeat(MAX_INPUT_SCHEMA_BYTES * 4),
  ])();
}

function malformed(random: Random): unknown {
  const base = validBase();
  const mode = Math.floor(random() * 6);
  if (mode === 0) return randomValue(random, 4);
  if (mode === 1) return { ...base, [pick(random, Object.keys(base))]: randomValue(random, 3) };
  if (mode === 2) return { ...base, inputSchema: hostileValue(random) };
  if (mode === 3) {
    const chosen = pick(random, Object.keys(base));
    return { ...base, [chosen]: hostileValue(random) };
  }
  if (mode === 4) {
    const copy: Record<string, unknown> = { ...base };
    Object.defineProperty(copy, pick(random, ["__proto__", "constructor", "toString"]), {
      value: randomValue(random, 2),
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return copy;
  }
  return { ...base, id: randomString(random), description: randomString(random) };
}

function outcome(raw: unknown): { readonly accepted: boolean; readonly error?: unknown } {
  try {
    validateToolMetadata(raw);
    return { accepted: true };
  } catch (error) {
    return { accepted: false, error };
  }
}

describe("validateToolMetadata fuzz", () => {
  it(`accepts or throws exactly ToolRegistryError over ${String(CASES)} seeded malformed inputs`, () => {
    const random = createRandom(0xa11ce);
    let rejected = 0;

    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const result = outcome(malformed(random));
      if (result.accepted) continue;
      rejected += 1;
      expect(result.error, `case ${String(caseIndex)}`).toBeInstanceOf(ToolRegistryError);
      expect((result.error as ToolRegistryError).code).toBe("invalid_tool_definition");
    }

    expect(rejected).toBeGreaterThan(CASES * 0.9);
  });

  it("never puts the offending input in the error message or its own properties", () => {
    const random = createRandom(0xbee5);

    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const result = outcome(malformed(random));
      if (result.accepted) continue;
      const error = result.error as ToolRegistryError;
      expect(error.message, `case ${String(caseIndex)}`).toBe(FIXED_MESSAGE);
      expect(Object.keys(error).sort()).toEqual(["code"]);
      expect(error.cause).toBeUndefined();
    }
  });

  it("returns a frozen, normalized result for every accepted random variation", () => {
    const random = createRandom(0xc0ffee);
    const permissionPool = ["memory.read", "memory.write", "files.read", "files.write"];
    const keywordPool = ["Notes", "search", "VAULT", "notes", "заметки", "a-b", "x1"];

    for (let caseIndex = 0; caseIndex < CASES; caseIndex += 1) {
      const permissions = Array.from({ length: Math.floor(random() * 6) }, () =>
        pick(random, permissionPool),
      );
      const keywords = Array.from({ length: Math.floor(random() * 6) }, () =>
        pick(random, keywordPool),
      );
      const result = validateToolMetadata({ ...validBase(), permissions, keywords });

      expect(Object.isFrozen(result), `case ${String(caseIndex)}`).toBe(true);
      expect(result.permissions).toEqual([...new Set(permissions)].sort());
      expect(result.keywords).toEqual([...result.keywords].sort());
      expect(new Set(result.keywords).size).toBe(result.keywords.length);
      expect(result.keywords.every((word) => word === word.toLowerCase())).toBe(true);
    }
  });

  it("does not pollute Object.prototype through __proto__ or constructor keys", () => {
    const random = createRandom(0xd00d);

    for (let caseIndex = 0; caseIndex < 100; caseIndex += 1) {
      outcome(malformed(random));
      outcome(JSON.parse(`{"__proto__":{"polluted":true},"constructor":{"prototype":{"p":1}}}`));
    }

    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
    expect(({} as Record<string, unknown>)["p"]).toBeUndefined();
  });
});
