import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { MalformedResponseError } from "../../contracts/index.js";
import {
  MAX_TOOL_ARGUMENT_CHARS,
  MAX_TOOL_ARGUMENT_DEPTH,
  MAX_TOOL_CALLS_PER_TURN,
  MAX_TOOL_ID_CHARS,
  MAX_TOOL_NAME_WIRE_CHARS,
  MAX_TOTAL_TOOL_ARGUMENT_CHARS,
  buildToolCall,
  parseToolArguments,
} from "./tool-arguments.js";
import { MAX_TOOL_NAME_LENGTH, createToolNameTable } from "./tool-name-mapper.js";

const CANARY = "SECRET-CANARY-7f3a";

function captureFailure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the action to throw");
}

function expectMalformed(action: () => unknown): void {
  const failure = captureFailure(action);
  expect(failure).toBeInstanceOf(MalformedResponseError);
  expect(failure.message).not.toContain(CANARY);
  expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
}

describe("parseToolArguments", () => {
  it("parses a JSON object", () => {
    expect(parseToolArguments('{"query":"cats","limit":3,"nested":{"a":[1,null]}}')).toEqual({
      query: "cats",
      limit: 3,
      nested: { a: [1, null] },
    });
  });

  it.each(["", "   ", "\n\t "])("treats %j as no arguments", (text) => {
    expect(parseToolArguments(text)).toEqual({});
  });

  it("rejects invalid JSON without echoing it", () => {
    expectMalformed(() => parseToolArguments(`{"token": "${CANARY}`));
    expectMalformed(() => parseToolArguments(`not json ${CANARY}`));
  });

  it.each(["[]", "[1,2]", "null", "42", "true", '"text"'])(
    "rejects %s as not an object",
    (text) => {
      expectMalformed(() => parseToolArguments(text));
    },
  );

  it("does not echo a non-object value", () => {
    expectMalformed(() => parseToolArguments(`["${CANARY}"]`));
    expectMalformed(() => parseToolArguments(`"${CANARY}"`));
  });

  it("accepts text at the cap and rejects text above it", () => {
    const padding = " ".repeat(MAX_TOOL_ARGUMENT_CHARS - 2);

    expect(parseToolArguments(`{${padding}}`)).toEqual({});
    expectMalformed(() => parseToolArguments(`{${padding} }${CANARY}`));
  });

  it("keeps __proto__ as an own data property and leaves Object.prototype alone", () => {
    const parsed = parseToolArguments('{"__proto__":{"polluted":true},"safe":1}');

    expect(Object.getOwnPropertyNames(parsed)).toContain("__proto__");
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

/** `{"a":{"a":...1...}}` whose outermost object is level 1. */
function nestedObjects(depth: number): string {
  return `${'{"a":'.repeat(depth - 1)}{}${"}".repeat(depth - 1)}`;
}

describe("parseToolArguments value checks", () => {
  it("accepts nesting at the depth limit and rejects one level more", () => {
    expect(() => parseToolArguments(nestedObjects(MAX_TOOL_ARGUMENT_DEPTH))).not.toThrow();
    expectMalformed(() => parseToolArguments(nestedObjects(MAX_TOOL_ARGUMENT_DEPTH + 1)));
  });

  it("counts arrays toward the depth", () => {
    const atLimit = `{"a":${"[".repeat(MAX_TOOL_ARGUMENT_DEPTH - 1)}${"]".repeat(MAX_TOOL_ARGUMENT_DEPTH - 1)}}`;
    const overLimit = `{"a":${"[".repeat(MAX_TOOL_ARGUMENT_DEPTH)}${"]".repeat(MAX_TOOL_ARGUMENT_DEPTH)}}`;

    expect(() => parseToolArguments(atLimit)).not.toThrow();
    expectMalformed(() => parseToolArguments(overLimit));
  });

  it("rejects a payload nested far deeper than the stack allows without overflowing", () => {
    // Under the size cap, deep enough to overflow a recursive walk or JSON.stringify.
    const depth = 100_000;
    const payload = `${'{"a":'.repeat(depth)}{}${"}".repeat(depth)}`;

    expect(payload.length).toBeLessThan(MAX_TOOL_ARGUMENT_CHARS);
    expectMalformed(() => parseToolArguments(payload));
  });

  it("does not echo content of a deeply nested payload", () => {
    expectMalformed(() => parseToolArguments(`${nestedObjects(40).slice(0, -1)},"k":"${CANARY}"}`));
  });

  it.each(["1e999", "-1e999"])("rejects the non-finite number %s", (number) => {
    expectMalformed(() => parseToolArguments(`{"a":[${number}]}`));
  });

  it("rejects an integer that JSON.parse would silently change", () => {
    expectMalformed(() => parseToolArguments('{"a":9007199254740993}'));
    expectMalformed(() => parseToolArguments('{"a":-9007199254740993}'));
  });

  it("rejects an integer-valued number beyond the safe range, even when it is exact", () => {
    expectMalformed(() => parseToolArguments('{"a":1e300}'));
  });

  it("accepts the largest safe integer and ordinary floats", () => {
    const parsed = parseToolArguments(
      `{"max":${String(Number.MAX_SAFE_INTEGER)},"min":${String(Number.MIN_SAFE_INTEGER)},"f":1.5,"e":-2.5e-3,"tiny":1.5e-300}`,
    );

    expect(parsed).toEqual({
      max: Number.MAX_SAFE_INTEGER,
      min: Number.MIN_SAFE_INTEGER,
      f: 1.5,
      e: -0.0025,
      tiny: 1.5e-300,
    });
  });
});

describe("buildToolCall", () => {
  const table = createToolNameTable({
    messages: [],
    tools: [{ name: "obsidian.search", description: "d", inputSchema: {} }],
  });

  it("builds a call with the decoded internal name", () => {
    expect(buildToolCall("tooluse_1", "obsidian__search", '{"q":"x"}', table)).toEqual({
      id: "tooluse_1",
      name: "obsidian.search",
      arguments: { q: "x" },
    });
  });

  it("surfaces an unknown wire name as-is", () => {
    expect(buildToolCall("id", "unknown__tool", "", table)).toEqual({
      id: "id",
      name: "unknown__tool",
      arguments: {},
    });
  });

  it("accepts an id and a name at their limits", () => {
    const id = "i".repeat(MAX_TOOL_ID_CHARS);
    const name = "n".repeat(MAX_TOOL_NAME_LENGTH);

    expect(buildToolCall(id, name, "{}", table)).toMatchObject({ id, name });
  });

  it("surfaces an unoffered name that is a valid tool name", () => {
    expect(buildToolCall("id", "a.b-c_D9", "{}", table).name).toBe("a.b-c_D9");
  });

  it.each([
    ["spaces and punctuation", "rm -rf!"],
    ["a name over the wire limit", "n".repeat(MAX_TOOL_NAME_LENGTH + 1)],
    ["unicode", "tööl"],
    ["a newline", "a\nb"],
  ])("rejects an unoffered name with %s without echoing it", (_label, name) => {
    const failure = captureFailure(() => buildToolCall("id", `${CANARY}${name}`, "{}", table));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
  });

  it("accepts an offered name even when it is long", () => {
    const longName = "t".repeat(MAX_TOOL_NAME_LENGTH);
    const longTable = createToolNameTable({
      messages: [],
      tools: [{ name: longName, description: "d", inputSchema: {} }],
    });

    expect(buildToolCall("id", longName, "{}", longTable).name).toBe(longName);
  });

  it.each([
    ["empty id", "", "obsidian__search"],
    ["oversized id", "i".repeat(MAX_TOOL_ID_CHARS + 1), "obsidian__search"],
    ["empty name", "id", ""],
    ["oversized name", "id", "n".repeat(MAX_TOOL_NAME_WIRE_CHARS + 1)],
    ["name outside the allowlist", "id", "bad name"],
  ])("rejects %s", (_label, id, name) => {
    expectMalformed(() => buildToolCall(id, name, "{}", table));
  });

  it("rejects bad arguments without echoing them", () => {
    expectMalformed(() => buildToolCall("id", "obsidian__search", `{"a":${CANARY}`, table));
  });
});

describe("limits", () => {
  it("exports the documented caps", () => {
    expect(MAX_TOOL_CALLS_PER_TURN).toBe(32);
    expect(MAX_TOOL_ARGUMENT_CHARS).toBe(1024 * 1024);
    expect(MAX_TOTAL_TOOL_ARGUMENT_CHARS).toBe(4 * 1024 * 1024);
    expect(MAX_TOOL_ARGUMENT_DEPTH).toBe(32);
  });
});
