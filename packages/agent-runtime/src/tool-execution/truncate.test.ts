import { describe, expect, it } from "vitest";
import { truncationMarker } from "./truncate.js";

describe("truncationMarker", () => {
  it("states how much was shown", () => {
    expect(truncationMarker(10, 25)).toBe("\n[truncated: 10 of 25 characters shown]");
  });
});
