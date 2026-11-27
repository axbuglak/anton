import { describe, expect, it } from "vitest";
import { prefixedUlid, ulid, type UlidSources } from "./prefixed-ulid.js";

const ZERO_BYTES = (size: number): Uint8Array => new Uint8Array(size);

function sourcesAt(now: number): UlidSources {
  return { now: () => now, randomBytes: ZERO_BYTES };
}

describe("ulid", () => {
  it("is 26 Crockford base32 characters", () => {
    expect(ulid()).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
  });

  it("encodes the timestamp first and the randomness after it", () => {
    expect(ulid(sourcesAt(0))).toBe("00000000000000000000000000");
    expect(ulid(sourcesAt(1))).toBe("00000000010000000000000000");
  });

  it("encodes all 80 bits of randomness", () => {
    const allOnes = { now: () => 0, randomBytes: (size: number) => new Uint8Array(size).fill(255) };

    expect(ulid(allOnes)).toBe(`0000000000${"Z".repeat(16)}`);
  });

  it("sorts by time", () => {
    expect(ulid(sourcesAt(1_000)) < ulid(sourcesAt(2_000))).toBe(true);
  });

  it("does not repeat", () => {
    const ids = new Set(Array.from({ length: 1_000 }, () => ulid()));

    expect(ids.size).toBe(1_000);
  });
});

describe("prefixedUlid", () => {
  it("joins the prefix and a ULID with an underscore", () => {
    expect(prefixedUlid("req")).toMatch(/^req_[0-9A-HJKMNP-TV-Z]{26}$/);
  });
});
