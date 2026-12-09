import { describe, expect, it } from "vitest";
import { checkSeedAllowed, MAX_EXISTING_MEMORIES, SeedRefusedError } from "./seed-memories.js";

const memory = (content: string, reviewStatus = "pending_review") => ({ content, reviewStatus });

describe("checkSeedAllowed", () => {
  it("refuses without --confirm", () => {
    expect(() => {
      checkSeedAllowed([], []);
    }).toThrow(SeedRefusedError);
    expect(() => {
      checkSeedAllowed(["--force"], []);
    }).toThrow(/--confirm/);
  });

  it("allows an empty database", () => {
    expect(() => {
      checkSeedAllowed(["--confirm"], []);
    }).not.toThrow();
  });

  it("refuses a database with a confirmed memory that is not a seed", () => {
    expect(() => {
      checkSeedAllowed(["--confirm"], [memory("I like tea", "confirmed")]);
    }).toThrow(/may be a real one/);
  });

  it("refuses a database with many non-seed memories", () => {
    const many = Array.from({ length: MAX_EXISTING_MEMORIES + 1 }, (_, index) =>
      memory(`m${String(index)}`),
    );
    expect(() => {
      checkSeedAllowed(["--confirm"], many);
    }).toThrow(SeedRefusedError);
  });

  it("allows both with --force", () => {
    expect(() => {
      checkSeedAllowed(["--confirm", "--force"], [memory("I like tea", "confirmed")]);
    }).not.toThrow();
  });
});
