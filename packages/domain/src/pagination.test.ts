import { describe, expect, it } from "vitest";
import { DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, resolvePageLimit } from "./pagination.js";

describe("resolvePageLimit", () => {
  it("returns the default when no limit is given", () => {
    expect(resolvePageLimit()).toBe(DEFAULT_PAGE_LIMIT);
  });

  it.each([1, 50, MAX_PAGE_LIMIT])("accepts %i", (limit) => {
    expect(resolvePageLimit(limit)).toBe(limit);
  });

  it.each([0, MAX_PAGE_LIMIT + 1, 1.5, Number.NaN, -1, Number.POSITIVE_INFINITY])(
    "rejects %s instead of clamping",
    (limit) => {
      expect(() => resolvePageLimit(limit)).toThrow(
        expect.objectContaining({ code: "invalid_page_limit" }),
      );
    },
  );
});
