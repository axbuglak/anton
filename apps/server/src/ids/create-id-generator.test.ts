import { describe, expect, it } from "vitest";
import { createIdGenerator } from "./create-id-generator.js";

describe("createIdGenerator", () => {
  it("applies the requested prefix", () => {
    const ids = createIdGenerator();

    expect(ids.next("conv")).toMatch(/^conv_[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(ids.next("msg")).toMatch(/^msg_[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("does not repeat", () => {
    const ids = createIdGenerator();
    const generated = new Set(Array.from({ length: 500 }, () => ids.next("msg")));

    expect(generated.size).toBe(500);
  });
});
