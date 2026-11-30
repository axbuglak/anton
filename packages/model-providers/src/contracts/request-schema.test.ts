import { assistantMessage, systemMessage, toolResultMessage, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import type { ModelRequest } from "./request.js";
import { modelRequestSchema } from "./request-schema.js";

describe("modelRequestSchema", () => {
  it("accepts a conversation that uses every message role", () => {
    const request: ModelRequest = {
      messages: [
        systemMessage("Be brief."),
        userMessage("Search my notes."),
        assistantMessage("", [
          { id: "call_1", name: "obsidian.search", arguments: { query: "x" } },
        ]),
        toolResultMessage("call_1", "No results", false),
        assistantMessage("Nothing found."),
      ],
      tools: [{ name: "obsidian.search", description: "Search", inputSchema: { type: "object" } }],
      limits: { maxOutputTokens: 256 },
    };

    expect(modelRequestSchema.parse(request)).toEqual(request);
  });

  it("accepts an image reference", () => {
    const request = {
      messages: [
        { role: "user", content: [{ type: "image", reference: "img_01", mediaType: "image/png" }] },
      ],
    };

    expect(modelRequestSchema.safeParse(request).success).toBe(true);
  });

  it.each([
    ["no messages", { messages: [] }],
    ["an unknown role", { messages: [{ role: "robot", content: "hi" }] }],
    [
      "a non-image media type",
      {
        messages: [
          { role: "user", content: [{ type: "image", reference: "x", mediaType: "text/plain" }] },
        ],
      },
    ],
    [
      "a tool result without a call id",
      { messages: [{ role: "tool", content: "x", isError: false }] },
    ],
    [
      "a non-positive output limit",
      { messages: [{ role: "system", content: "x" }], limits: { maxOutputTokens: 0 } },
    ],
  ])("rejects %s", (_name, request) => {
    expect(modelRequestSchema.safeParse(request).success).toBe(false);
  });
});
