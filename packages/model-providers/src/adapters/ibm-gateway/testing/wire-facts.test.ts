import { describe, expect, it } from "vitest";
import { factsOfWireBody } from "./wire-facts.js";

const toolDefinition = (name: string) => ({ type: "function", function: { name } });

describe("factsOfWireBody", () => {
  it("decodes the wire tool names back to the internal IDs", () => {
    const facts = factsOfWireBody({
      messages: [{ role: "user", content: "hi" }],
      tools: [toolDefinition("obsidian__search"), toolDefinition("clock__now")],
    });

    expect(facts.toolNames).toEqual(["obsidian.search", "clock.now"]);
  });

  it("rejects a dotted name on the wire, which the real gateway would not accept", () => {
    expect(() =>
      factsOfWireBody({
        messages: [{ role: "user", content: "hi" }],
        tools: [toolDefinition("obsidian.search")],
      }),
    ).toThrow(/does not accept/);
  });

  it("reads tool result IDs from tool messages only", () => {
    const facts = factsOfWireBody({
      messages: [
        { role: "user", content: "hi" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_1" }] },
        { role: "tool", tool_call_id: "call_1", content: "done" },
      ],
    });

    expect(facts.toolResultIds).toEqual(["call_1"]);
  });

  it("flags a json_schema response format and nothing else", () => {
    const messages = [{ role: "user", content: "hi" }];

    expect(
      factsOfWireBody({ messages, response_format: { type: "json_schema" } }).hasResponseSchema,
    ).toBe(true);
    expect(factsOfWireBody({ messages }).hasResponseSchema).toBe(false);
  });
});
