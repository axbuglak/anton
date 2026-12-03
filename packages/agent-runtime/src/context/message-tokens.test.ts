import { assistantMessage, systemMessage, toolResultMessage, type Message } from "@anton/domain";
import type { ToolDefinition } from "@anton/model-providers";
import { describe, expect, it } from "vitest";
import { estimateMessageTokens, estimateToolDefinitionTokens } from "./message-tokens.js";
import {
  IMAGE_PART_TOKENS,
  MESSAGE_OVERHEAD_TOKENS,
  TOOL_CALL_OVERHEAD_TOKENS,
  type TokenEstimator,
} from "./types.js";

/** One token per character: makes every expectation an exact sum. */
const perCharacter: TokenEstimator = (text) => text.length;

describe("estimateMessageTokens", () => {
  it("prices a system message as its text plus the message overhead", () => {
    expect(estimateMessageTokens(systemMessage("abcde"), perCharacter)).toBe(
      5 + MESSAGE_OVERHEAD_TOKENS,
    );
  });

  it("prices every text part of a user message", () => {
    const message: Message = {
      role: "user",
      content: [
        { type: "text", text: "abc" },
        { type: "text", text: "de" },
      ],
    };
    expect(estimateMessageTokens(message, perCharacter)).toBe(5 + MESSAGE_OVERHEAD_TOKENS);
  });

  it("prices an image part at the flat image cost, not by its reference", () => {
    const message: Message = {
      role: "user",
      content: [
        { type: "text", text: "see" },
        { type: "image", reference: "x".repeat(500), mediaType: "image/png" },
      ],
    };
    expect(estimateMessageTokens(message, perCharacter)).toBe(
      3 + IMAGE_PART_TOKENS + MESSAGE_OVERHEAD_TOKENS,
    );
  });

  it("prices an assistant text-only message like text plus overhead", () => {
    expect(estimateMessageTokens(assistantMessage("hello"), perCharacter)).toBe(
      5 + MESSAGE_OVERHEAD_TOKENS,
    );
  });

  it("prices an empty assistant message as the overhead alone", () => {
    expect(estimateMessageTokens(assistantMessage(""), perCharacter)).toBe(MESSAGE_OVERHEAD_TOKENS);
  });

  it("prices each tool call by name, JSON arguments and the call overhead", () => {
    const argumentsObject = { query: "abc", limit: 3 };
    const message = assistantMessage("", [
      { id: "call_1", name: "notes.search", arguments: argumentsObject },
      { id: "call_2", name: "clock.now", arguments: {} },
    ]);
    const expected =
      MESSAGE_OVERHEAD_TOKENS +
      ("notes.search".length + JSON.stringify(argumentsObject).length + TOOL_CALL_OVERHEAD_TOKENS) +
      ("clock.now".length + "{}".length + TOOL_CALL_OVERHEAD_TOKENS);
    expect(estimateMessageTokens(message, perCharacter)).toBe(expected);
  });

  it("prices assistant text and tool calls together", () => {
    const message = assistantMessage("thinking", [
      { id: "call_1", name: "a.b", arguments: { k: "v" } },
    ]);
    const expected =
      "thinking".length +
      MESSAGE_OVERHEAD_TOKENS +
      ("a.b".length + JSON.stringify({ k: "v" }).length + TOOL_CALL_OVERHEAD_TOKENS);
    expect(estimateMessageTokens(message, perCharacter)).toBe(expected);
  });

  it("prices a tool message by its framed content plus overhead, errors included", () => {
    const framed = '<anton:tool-result id="1" status="ok">\n{"a":1}\n</anton:tool-result>';
    expect(estimateMessageTokens(toolResultMessage("call_1", framed), perCharacter)).toBe(
      framed.length + MESSAGE_OVERHEAD_TOKENS,
    );
    expect(estimateMessageTokens(toolResultMessage("call_1", framed, true), perCharacter)).toBe(
      framed.length + MESSAGE_OVERHEAD_TOKENS,
    );
  });

  it("prices non-ASCII argument text through the injected estimator", () => {
    const message = assistantMessage("", [{ id: "c", name: "n", arguments: { q: "привет" } }]);
    const seen: string[] = [];
    const recording: TokenEstimator = (text) => {
      seen.push(text);
      return text.length;
    };
    estimateMessageTokens(message, recording);
    expect(seen).toContain(JSON.stringify({ q: "привет" }));
    expect(seen).toContain("n");
  });

  it("never undercounts: a sum of parts is at least the estimate of their concatenation", () => {
    const message = assistantMessage("some text", [
      { id: "c", name: "tool.name", arguments: { a: "b" } },
    ]);
    const concatenated = "some text" + "tool.name" + JSON.stringify({ a: "b" });
    expect(estimateMessageTokens(message, perCharacter)).toBeGreaterThanOrEqual(
      perCharacter(concatenated),
    );
  });

  it("fails loudly on a message variant it does not know", () => {
    const unknown = { role: "developer", content: "x" } as unknown as Message;
    expect(() => estimateMessageTokens(unknown, perCharacter)).toThrow();
  });
});

describe("estimateToolDefinitionTokens", () => {
  it("prices name, description and the JSON of the input schema plus the overhead", () => {
    const definition: ToolDefinition = {
      name: "notes.search",
      description: "Search notes by keyword.",
      inputSchema: {
        type: "object",
        properties: { query: { type: "string" } },
        required: ["query"],
      },
    };
    const expected =
      definition.name.length +
      definition.description.length +
      JSON.stringify(definition.inputSchema).length +
      TOOL_CALL_OVERHEAD_TOKENS;
    expect(estimateToolDefinitionTokens(definition, perCharacter)).toBe(expected);
  });

  it("grows when the schema grows", () => {
    const small: ToolDefinition = { name: "a.b", description: "d", inputSchema: {} };
    const large: ToolDefinition = {
      ...small,
      inputSchema: { type: "object", properties: { x: { type: "string", description: "long" } } },
    };
    expect(estimateToolDefinitionTokens(large, perCharacter)).toBeGreaterThan(
      estimateToolDefinitionTokens(small, perCharacter),
    );
  });
});
