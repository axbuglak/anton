import { describe, expect, it } from "vitest";
import { deepFreeze } from "./freeze.js";

describe("deepFreeze", () => {
  it("freezes nested objects and arrays and returns the same reference", () => {
    const value = { a: { b: [{ c: 1 }] } };

    const result = deepFreeze(value);

    expect(result).toBe(value);
    expect(Object.isFrozen(value.a)).toBe(true);
    expect(Object.isFrozen(value.a.b)).toBe(true);
    expect(Object.isFrozen(value.a.b[0])).toBe(true);
  });

  it("makes a mutation throw in strict mode", () => {
    const value = deepFreeze({ list: [1], nested: { x: 1 } });

    expect(() => {
      value.nested.x = 2;
    }).toThrow(TypeError);
    expect(() => value.list.push(2)).toThrow(TypeError);
  });

  it("tolerates cycles and shared nodes", () => {
    const shared = { n: 1 };
    const cyclic: { self?: unknown; left: object; right: object } = { left: shared, right: shared };
    cyclic.self = cyclic;

    expect(() => deepFreeze(cyclic)).not.toThrow();
    expect(Object.isFrozen(cyclic)).toBe(true);
    expect(Object.isFrozen(shared)).toBe(true);
  });

  it("passes primitives, null and undefined through", () => {
    expect(deepFreeze(1)).toBe(1);
    expect(deepFreeze("text")).toBe("text");
    expect(deepFreeze(null)).toBeNull();
    const missing = undefined as unknown;
    expect(deepFreeze(missing)).toBeUndefined();
  });

  it("leaves typed arrays and other buffer views untouched instead of throwing", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const holder = { bytes };

    expect(() => deepFreeze(holder)).not.toThrow();

    expect(Object.isFrozen(holder)).toBe(true);
    expect(Object.isFrozen(bytes)).toBe(false);
  });

  it("never runs an accessor property", () => {
    let calls = 0;
    const value = {
      get trap(): object {
        calls += 1;
        return {};
      },
    };

    deepFreeze(value);

    expect(calls).toBe(0);
    expect(Object.isFrozen(value)).toBe(true);
  });

  it("freezes values under symbol keys and non-enumerable keys", () => {
    const hidden = { h: 1 };
    const symbolic = { s: 1 };
    const value: object = { [Symbol("k")]: symbolic };
    Object.defineProperty(value, "hidden", { value: hidden, enumerable: false });

    deepFreeze(value);

    expect(Object.isFrozen(hidden)).toBe(true);
    expect(Object.isFrozen(symbolic)).toBe(true);
  });

  it("handles a 100000-deep structure without a stack overflow", () => {
    const root: { next?: unknown } = {};
    let cursor = root;
    for (let depth = 0; depth < 100_000; depth += 1) {
      const next: { next?: unknown } = {};
      cursor.next = next;
      cursor = next;
    }

    expect(() => deepFreeze(root)).not.toThrow();
    expect(Object.isFrozen(cursor)).toBe(true);
  });

  it("freezes Map and Set containers themselves without throwing", () => {
    const container = new Map([["k", { v: 1 }]]);

    expect(() => deepFreeze(container)).not.toThrow();
    expect(Object.isFrozen(container)).toBe(true);
  });

  it("never calls toJSON and never reads a getter, even when toJSON would be hostile", () => {
    let calls = 0;
    const value = Object.assign([{ a: 1 }], {
      toJSON() {
        calls += 1;
        return "x".repeat(5_000_000);
      },
    });
    Object.defineProperty(value, "trap", {
      get(): object {
        calls += 1;
        return {};
      },
      enumerable: true,
    });

    deepFreeze(value);

    expect(calls).toBe(0);
    expect(Object.isFrozen(value[0])).toBe(true);
  });

  it("freezes a huge sparse array without visiting its holes", () => {
    const sparse = new Array<unknown>(2 ** 27);
    const started = performance.now();

    deepFreeze(sparse);

    expect(Object.isFrozen(sparse)).toBe(true);
    expect(performance.now() - started).toBeLessThan(500);
  });
});
