import { inspect } from "node:util";
import { assistantMessage, userMessage } from "@anton/domain";
import type { Message } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ToolDefinition } from "../../contracts/index.js";
import { MAX_TOOL_NAME_LENGTH, createToolNameTable } from "./tool-name-mapper.js";

const CANARY = "SECRET-CANARY-7f3a";

function tool(name: string): ToolDefinition {
  return { name, description: "d", inputSchema: {} };
}

function historyCalling(...names: string[]): Message[] {
  return [
    userMessage("hi"),
    assistantMessage(
      "",
      names.map((name, index) => ({ id: `call_${String(index)}`, name, arguments: {} })),
    ),
  ];
}

function captureFailure(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected the action to throw");
}

describe("createToolNameTable", () => {
  it("round-trips a dotted name through the wire form", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("obsidian.search")] });

    expect(table.toWire("obsidian.search")).toBe("obsidian__search");
    expect(table.fromWire("obsidian__search")).toBe("obsidian.search");
  });

  it("encodes every dot", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b.c")] });

    expect(table.toWire("a.b.c")).toBe("a__b__c");
    expect(table.fromWire("a__b__c")).toBe("a.b.c");
  });

  it("leaves names without dots unchanged", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("get_time-2")] });

    expect(table.toWire("get_time-2")).toBe("get_time-2");
    expect(table.fromWire("get_time-2")).toBe("get_time-2");
  });

  it("encodes names that appear only in assistant history, one way only", () => {
    const table = createToolNameTable({ messages: historyCalling("web.search") });

    expect(table.toWire("web.search")).toBe("web__search");
    expect(table.fromWire("web__search")).toBe("web__search");
    expect(table.isOfferedWireName("web__search")).toBe(false);
  });

  it("reports offered wire names", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b")] });

    expect(table.isOfferedWireName("a__b")).toBe(true);
    expect(table.isOfferedWireName("a.b")).toBe(false);
    expect(table.isOfferedWireName("constructor")).toBe(false);
  });

  it("accepts the same name offered and used in history", () => {
    const table = createToolNameTable({
      messages: historyCalling("web.search"),
      tools: [tool("web.search")],
    });

    expect(table.toWire("web.search")).toBe("web__search");
  });

  it("returns an unknown wire name as-is", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b")] });

    expect(table.fromWire("not_offered")).toBe("not_offered");
  });

  it("does not decode a wire name that only looks encoded", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b")] });

    expect(table.fromWire("x__y")).toBe("x__y");
  });

  it("does not resolve prototype keys", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b")] });

    expect(table.fromWire("constructor")).toBe("constructor");
    expect(table.fromWire("__proto__")).toBe("__proto__");
  });

  it("refuses to encode a name outside the request", () => {
    const table = createToolNameTable({ messages: [], tools: [tool("a.b")] });

    expect(() => table.toWire("other.tool")).toThrow(InvalidRequestError);
  });

  it("reports whether tools were offered", () => {
    expect(createToolNameTable({ messages: [] }).offered).toBe(false);
    expect(createToolNameTable({ messages: [], tools: [] }).offered).toBe(false);
    expect(createToolNameTable({ messages: historyCalling("a.b") }).offered).toBe(false);
    expect(createToolNameTable({ messages: [], tools: [tool("a.b")] }).offered).toBe(true);
  });

  it("accepts a name at the length limit", () => {
    const name = "n".repeat(MAX_TOOL_NAME_LENGTH);

    expect(createToolNameTable({ messages: [], tools: [tool(name)] }).toWire(name)).toBe(name);
  });

  it("measures the length after encoding", () => {
    const dotted = `${"a.".repeat(MAX_TOOL_NAME_LENGTH / 2 - 1)}a`;

    expect(dotted.length).toBeLessThan(MAX_TOOL_NAME_LENGTH);
    expect(() => createToolNameTable({ messages: [], tools: [tool(dotted)] })).toThrow(
      InvalidRequestError,
    );
  });

  it.each([
    ["too long", "n".repeat(MAX_TOOL_NAME_LENGTH + 1)],
    ["empty", ""],
    ["a space", "a b"],
    ["unicode", "tööl"],
    ["a slash", "a/b"],
    ["a newline", "a\nb"],
  ])("rejects a name that is %s", (_label, name) => {
    expect(() => createToolNameTable({ messages: [], tools: [tool(name)] })).toThrow(
      InvalidRequestError,
    );
    expect(() => createToolNameTable({ messages: historyCalling(name) })).toThrow(
      InvalidRequestError,
    );
  });

  it("rejects a collision between two internal names", () => {
    const failure = captureFailure(() =>
      createToolNameTable({ messages: [], tools: [tool("a__b"), tool("a.b")] }),
    );

    expect(failure).toBeInstanceOf(InvalidRequestError);
  });

  it("sends a history-only name that collides with an offered tool as that tool's wire name", () => {
    const table = createToolNameTable({
      messages: historyCalling("x__y"),
      tools: [tool("x.y")],
    });

    expect(table.toWire("x__y")).toBe("x__y");
    expect(table.toWire("x.y")).toBe("x__y");
    expect(table.fromWire("x__y")).toBe("x.y");
  });

  it("rejects a collision between an offered tool and a later offered tool", () => {
    expect(() => createToolNameTable({ messages: [], tools: [tool("a.b"), tool("a__b")] })).toThrow(
      InvalidRequestError,
    );
  });

  it("rejects the same tool offered twice", () => {
    const failure = captureFailure(() =>
      createToolNameTable({ messages: [], tools: [tool("a.b"), tool("a.b")] }),
    );

    expect(failure).toBeInstanceOf(InvalidRequestError);
  });

  it("does not let a history name from another turn break an offered set", () => {
    expect(() =>
      createToolNameTable({ messages: historyCalling("old.tool", "a.b"), tools: [tool("a__b")] }),
    ).not.toThrow();
  });

  it("never echoes either name of a collision", () => {
    const failure = captureFailure(() =>
      createToolNameTable({
        messages: [],
        tools: [tool(`${CANARY}.b`), tool(`${CANARY}__b`)],
      }),
    );

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
  });

  it("never echoes a name that failed the allowlist", () => {
    const failure = captureFailure(() =>
      createToolNameTable({ messages: [], tools: [tool(`bad ${CANARY}`)] }),
    );

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
  });

  it("never echoes an over-long name", () => {
    const failure = captureFailure(() =>
      createToolNameTable({
        messages: [],
        tools: [tool(CANARY.padEnd(MAX_TOOL_NAME_LENGTH + 1, "x"))],
      }),
    );

    expect(failure.message).not.toContain(CANARY);
    expect(inspect(failure, { depth: null, showHidden: true })).not.toContain(CANARY);
  });
});
