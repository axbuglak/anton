import { describe, expect, it } from "vitest";
import { DEFAULT_MAX_OUTPUT_TOKENS, parseAskArgs } from "./parse-ask-args.js";

describe("parseAskArgs", () => {
  it("applies defaults for a bare prompt", () => {
    expect(parseAskArgs(["hello"])).toEqual({
      kind: "ask",
      args: { prompt: "hello", stream: false, maxOutputTokens: DEFAULT_MAX_OUTPUT_TOKENS },
    });
  });

  it("reads the flags in any position", () => {
    expect(parseAskArgs(["--stream", "--max-output-tokens", "4096", "hello"])).toEqual({
      kind: "ask",
      args: { prompt: "hello", stream: true, maxOutputTokens: 4096 },
    });
  });

  it("accepts the smallest token limit", () => {
    const parsed = parseAskArgs(["hello", "--max-output-tokens", "1"]);

    expect(parsed).toMatchObject({ kind: "ask", args: { maxOutputTokens: 1 } });
  });

  it("returns help when asked, even without a prompt", () => {
    expect(parseAskArgs(["--help"])).toEqual({ kind: "help" });
  });

  it.each([
    { name: "no prompt", argv: [] },
    { name: "a blank prompt", argv: ["  "] },
    { name: "a second prompt", argv: ["a", "b"] },
    { name: "an unknown flag", argv: ["a", "--nope"] },
    { name: "a flag without its value", argv: ["a", "--max-output-tokens"] },
    { name: "a decimal limit", argv: ["a", "--max-output-tokens", "1.5"] },
    { name: "a negative limit", argv: ["a", "--max-output-tokens=-3"] },
    { name: "a limit of zero", argv: ["a", "--max-output-tokens", "0"] },
    { name: "a limit above 4096", argv: ["a", "--max-output-tokens", "4097"] },
  ])("returns a usage error for $name", ({ argv }) => {
    expect(parseAskArgs(argv)).toMatchObject({ kind: "usage-error" });
  });
});
