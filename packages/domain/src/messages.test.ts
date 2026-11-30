import { describe, expect, it } from "vitest";
import { assistantMessage, systemMessage, toolResultMessage, userMessage } from "./messages.js";

describe("message constructors", () => {
  it("builds a system message", () => {
    expect(systemMessage("Be brief.")).toEqual({ role: "system", content: "Be brief." });
  });

  it("builds a user message with one text part", () => {
    expect(userMessage("hello")).toEqual({
      role: "user",
      content: [{ type: "text", text: "hello" }],
    });
  });

  it("builds an assistant message with no tool calls by default", () => {
    expect(assistantMessage("hi")).toEqual({
      role: "assistant",
      content: [{ type: "text", text: "hi" }],
      toolCalls: [],
    });
  });

  it("leaves content empty when the assistant only calls tools", () => {
    const toolCall = { id: "call_1", name: "obsidian.search", arguments: {} };

    expect(assistantMessage("", [toolCall])).toEqual({
      role: "assistant",
      content: [],
      toolCalls: [toolCall],
    });
  });

  it("builds a tool result that is not an error unless marked", () => {
    expect(toolResultMessage("call_1", "ok")).toEqual({
      role: "tool",
      toolCallId: "call_1",
      content: "ok",
      isError: false,
    });
    expect(toolResultMessage("call_1", "boom", true).isError).toBe(true);
  });
});
