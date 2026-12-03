import { describe, expect, it } from "vitest";
import { readErrorClass } from "./error-class.js";

const HOSTILE = "SECRET-NOTE-BODY sk-123";

describe("readErrorClass", () => {
  it("returns the constructor name of a normal error", () => {
    expect(readErrorClass(new TypeError("x"))).toBe("TypeError");
  });

  it("ignores a hostile `name` property, which is not the class", () => {
    const error = new Error("x");
    error.name = HOSTILE;

    expect(readErrorClass(error)).toBe("Error");
  });

  it("falls back for a class whose name is not an identifier", () => {
    const hostile = class HostileError extends Error {};
    Object.defineProperty(hostile, "name", { value: HOSTILE });

    expect(readErrorClass(new hostile())).toBe("Error");
  });

  it.each([null, undefined, "text", 42])("falls back for %s", (value) => {
    expect(readErrorClass(value)).toBe("Error");
  });

  it("falls back when reading the constructor throws", () => {
    const trap = new Proxy(
      {},
      {
        get() {
          throw new Error(HOSTILE);
        },
      },
    );

    expect(readErrorClass(trap)).toBe("Error");
  });
});
