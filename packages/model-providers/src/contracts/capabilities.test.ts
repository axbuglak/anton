import { assistantMessage, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import {
  UnsupportedCapabilityError,
  assertRequestSupported,
  requireCapability,
  type ModelCapabilities,
} from "./capabilities.js";
import type { ModelRequest } from "./request.js";

const NO_CAPABILITIES: ModelCapabilities = {
  streaming: false,
  toolCalling: false,
  parallelToolCalls: false,
  structuredOutput: false,
  imageInput: false,
  audioInput: false,
  audioOutput: false,
  cancellation: false,
  contextLength: null,
};

const PROVIDER_ID = "test-provider";

const plainRequest: ModelRequest = { messages: [userMessage("hello")] };

const toolRequest: ModelRequest = {
  messages: [userMessage("hello")],
  tools: [
    { name: "obsidian.search", description: "Search notes", inputSchema: { type: "object" } },
  ],
};

const imageRequest: ModelRequest = {
  messages: [
    {
      role: "user",
      content: [{ type: "image", reference: "img_01", mediaType: "image/png" }],
    },
  ],
};

describe("requireCapability", () => {
  it("passes when the capability is present", () => {
    expect(() => {
      requireCapability(PROVIDER_ID, { ...NO_CAPABILITIES, streaming: true }, "streaming");
    }).not.toThrow();
  });

  it("throws a typed error naming the provider and the capability", () => {
    const attempt = () => {
      requireCapability(PROVIDER_ID, NO_CAPABILITIES, "toolCalling");
    };

    expect(attempt).toThrow(UnsupportedCapabilityError);
    expect(attempt).toThrow(/test-provider.*toolCalling/);
  });
});

describe("assertRequestSupported", () => {
  it("accepts a plain generate request from a provider with no capabilities", () => {
    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, plainRequest, "generate");
    }).not.toThrow();
  });

  it("refuses streaming without the streaming capability", () => {
    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, plainRequest, "stream");
    }).toThrow(UnsupportedCapabilityError);
  });

  it("refuses tools without tool calling", () => {
    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, toolRequest, "generate");
    }).toThrow(/toolCalling/);
  });

  it("accepts an empty tool list without tool calling", () => {
    const request: ModelRequest = { ...plainRequest, tools: [] };

    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, request, "generate");
    }).not.toThrow();
  });

  it("refuses a response schema without structured output", () => {
    const request: ModelRequest = { ...plainRequest, responseSchema: { type: "object" } };

    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, request, "generate");
    }).toThrow(/structuredOutput/);
  });

  it("refuses image input without image support", () => {
    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, imageRequest, "generate");
    }).toThrow(/imageInput/);
  });

  it("ignores images outside user messages", () => {
    const request: ModelRequest = {
      messages: [userMessage("hi"), assistantMessage("hello")],
    };

    expect(() => {
      assertRequestSupported(PROVIDER_ID, NO_CAPABILITIES, request, "generate");
    }).not.toThrow();
  });

  it("accepts a request when every needed capability is present", () => {
    const capable: ModelCapabilities = {
      ...NO_CAPABILITIES,
      streaming: true,
      toolCalling: true,
      imageInput: true,
    };

    expect(() => {
      assertRequestSupported(PROVIDER_ID, capable, toolRequest, "stream");
      assertRequestSupported(PROVIDER_ID, capable, imageRequest, "generate");
    }).not.toThrow();
  });
});
