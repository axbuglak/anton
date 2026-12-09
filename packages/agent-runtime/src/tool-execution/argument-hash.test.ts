import { TOOL_CALL_HASH_VECTORS, canonicalJson } from "@anton/domain";
import type { JsonValue } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { hashArguments } from "./argument-hash.js";

const hashOf = (toolId: string, value: JsonValue): string =>
  hashArguments(toolId, canonicalJson(value));

describe("hashArguments", () => {
  it("returns a 64 character lowercase hex SHA-256", () => {
    expect(hashOf("test.echo", { text: "a" })).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is the same for any key order and whitespace of the source", () => {
    const fromReordered = hashOf("test.echo", JSON.parse('{ "b": 1,   "a": [1, 2] }') as JsonValue);
    const fromOriginal = hashOf("test.echo", JSON.parse('{"a":[1,2],"b":1}') as JsonValue);

    expect(fromReordered).toBe(fromOriginal);
  });

  it("changes when a value changes", () => {
    expect(hashOf("test.echo", { text: "a" })).not.toBe(hashOf("test.echo", { text: "b" }));
  });

  it("changes with the tool ID, so an approval for one tool never fits another", () => {
    expect(hashOf("test.echo", { text: "a" })).not.toBe(hashOf("test.other", { text: "a" }));
  });

  it("is pinned to the v1 format", () => {
    expect(hashArguments("t", "{}")).toBe(
      "5aa6ced87639c3d76593f5f1700f249181dd2b1424250ec8d2a0b0cb29d0ad5e",
    );
  });
});

describe("golden vectors shared with the policy package", () => {
  it.each(TOOL_CALL_HASH_VECTORS)("$name", ({ toolId, input, hash }) => {
    expect(hashOf(toolId, input)).toBe(hash);
  });
});
