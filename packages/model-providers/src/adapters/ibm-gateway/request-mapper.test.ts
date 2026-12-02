import { assistantMessage, systemMessage, toolResultMessage, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import { toChatCompletionRequest } from "./request-mapper.js";
import { loadFixture } from "./testing/load-fixture.js";

const MODEL = "claude-sonnet-5-5";

describe("toChatCompletionRequest", () => {
  it("maps system, user and assistant text in order", () => {
    const request: ModelRequest = {
      messages: [
        systemMessage("Be brief."),
        userMessage("Hi"),
        assistantMessage("Hello"),
        userMessage("Bye"),
      ],
    };

    expect(toChatCompletionRequest(request, MODEL)).toEqual({
      model: MODEL,
      messages: [
        { role: "system", content: "Be brief." },
        { role: "user", content: "Hi" },
        { role: "assistant", content: "Hello" },
        { role: "user", content: "Bye" },
      ],
    });
  });

  it("produces the same body as the verified openai-text fixture request", () => {
    const fixtureBody = loadFixture("openai-text").request.body;
    const request: ModelRequest = { messages: [userMessage("Reply with exactly one word: pong")] };

    expect(toChatCompletionRequest(request, MODEL)).toEqual(fixtureBody);
  });

  it("adds stream:true only when asked, and never stream_options", () => {
    const request: ModelRequest = { messages: [userMessage("Hi")], limits: { maxOutputTokens: 7 } };

    const streaming = toChatCompletionRequest(request, MODEL, { stream: true });
    const plain = toChatCompletionRequest(request, MODEL, { stream: false });

    expect(streaming).toEqual({
      model: MODEL,
      messages: [{ role: "user", content: "Hi" }],
      max_tokens: 7,
      stream: true,
    });
    expect(streaming).not.toHaveProperty("stream_options");
    expect(plain).not.toHaveProperty("stream");
    expect(toChatCompletionRequest(request, MODEL)).toEqual(plain);
  });

  it("joins several text parts of one message", () => {
    const request: ModelRequest = {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "a" },
            { type: "text", text: "b" },
          ],
        },
      ],
    };

    expect(toChatCompletionRequest(request, MODEL).messages).toEqual([
      { role: "user", content: "a\nb" },
    ]);
  });

  it("sends an empty assistant message as an empty string", () => {
    const request: ModelRequest = { messages: [assistantMessage("")] };

    expect(toChatCompletionRequest(request, MODEL).messages).toEqual([
      { role: "assistant", content: "" },
    ]);
  });

  it("maps the output token limit and omits it when absent", () => {
    const messages = [userMessage("Hi")];

    expect(toChatCompletionRequest({ messages, limits: { maxOutputTokens: 50 } }, MODEL)).toEqual({
      model: MODEL,
      messages: [{ role: "user", content: "Hi" }],
      max_tokens: 50,
    });
    expect(toChatCompletionRequest({ messages }, MODEL)).not.toHaveProperty("max_tokens");
  });

  describe("safety net for features the provider rejects earlier", () => {
    const unsupportedRequests: ReadonlyArray<readonly [string, ModelRequest]> = [
      ["tool result message", { messages: [userMessage("Hi"), toolResultMessage("call_1", "ok")] }],
      [
        "assistant tool calls",
        {
          messages: [assistantMessage("", [{ id: "call_1", name: "clock.now", arguments: {} }])],
        },
      ],
      [
        "tool definitions",
        {
          messages: [userMessage("Hi")],
          tools: [{ name: "clock.now", description: "Time", inputSchema: {} }],
        },
      ],
      ["response schema", { messages: [userMessage("Hi")], responseSchema: { type: "object" } }],
      [
        "image part",
        {
          messages: [
            {
              role: "user",
              content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
            },
          ],
        },
      ],
    ];

    it.each(unsupportedRequests)("throws instead of dropping a %s", (_name, request) => {
      expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
    });
  });
});
