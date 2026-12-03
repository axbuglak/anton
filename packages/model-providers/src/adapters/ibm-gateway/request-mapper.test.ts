import { assistantMessage, systemMessage, toolResultMessage, userMessage } from "@anton/domain";
import { describe, expect, it } from "vitest";
import { InvalidRequestError } from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import {
  RESPONSE_FORMAT_NAME,
  TOOL_ERROR_PREFIX,
  toChatCompletionRequest as mapRequest,
} from "./request-mapper.js";
import type { RequestMappingOptions } from "./request-mapper.js";
import { loadFixture } from "./testing/load-fixture.js";
import { createToolNameTable } from "./tool-name-mapper.js";
import type { JsonObject } from "@anton/domain";

const MODEL = "claude-sonnet-5-5";
const FORBIDDEN_BODY_KEYS = ["tool_choice", "parallel_tool_calls", "stream_options"];

/** Builds the name table the way the provider does, then maps. */
function toChatCompletionRequest(
  request: ModelRequest,
  model: string,
  options?: RequestMappingOptions,
) {
  return mapRequest(request, model, createToolNameTable(request), options);
}

const TIME_TOOL = {
  name: "clock.now",
  description: "Current time",
  inputSchema: { type: "object", properties: { city: { type: "string" } } },
} as const;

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

  describe("tools", () => {
    it("sends dotted names encoded and the schema untouched", () => {
      const body = toChatCompletionRequest(
        { messages: [userMessage("Hi")], tools: [TIME_TOOL] },
        MODEL,
      );

      expect(body.tools).toEqual([
        {
          type: "function",
          function: {
            name: "clock__now",
            description: "Current time",
            parameters: TIME_TOOL.inputSchema,
          },
        },
      ]);
    });

    it("omits tools when the list is empty", () => {
      const body = toChatCompletionRequest({ messages: [userMessage("Hi")], tools: [] }, MODEL);

      expect(body).not.toHaveProperty("tools");
    });

    it("matches the tool shape of the verified openai-tool-call fixture", () => {
      const fixtureBody = loadFixture("openai-tool-call").request.body as {
        tools: Array<{ function: { parameters: JsonObject } }>;
      };
      const request: ModelRequest = {
        messages: [userMessage("What time is it in Berlin? Use the tool.")],
        tools: [
          {
            name: "get_current_time",
            description: "Returns the current time in a city.",
            inputSchema: fixtureBody.tools[0]?.function.parameters ?? {},
          },
        ],
      };

      expect(toChatCompletionRequest(request, MODEL)).toEqual(fixtureBody);
    });
  });

  describe("tool history", () => {
    const calls = [{ id: "call_1", name: "clock.now", arguments: { city: "Berlin" } }];

    it("encodes call names, stringifies arguments and maps the result by id", () => {
      const request: ModelRequest = {
        messages: [
          userMessage("Time?"),
          assistantMessage("", calls),
          toolResultMessage("call_1", '{"time":"12:00"}'),
        ],
        tools: [TIME_TOOL],
      };

      expect(toChatCompletionRequest(request, MODEL).messages).toEqual([
        { role: "user", content: "Time?" },
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "clock__now", arguments: '{"city":"Berlin"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: '{"time":"12:00"}' },
      ]);
    });

    it("sends null content for a tool-call message without text, an empty string otherwise", () => {
      const withCalls = toChatCompletionRequest(
        { messages: [assistantMessage("", calls)], tools: [TIME_TOOL] },
        MODEL,
      ).messages[0];
      const withoutCalls = toChatCompletionRequest({ messages: [assistantMessage("")] }, MODEL)
        .messages[0];

      expect(withCalls).toMatchObject({ role: "assistant", content: null });
      expect(withoutCalls).toEqual({ role: "assistant", content: "" });
    });

    it("keeps assistant text next to its tool calls and sends no index field", () => {
      const request: ModelRequest = {
        messages: [assistantMessage("Checking.", calls)],
        tools: [TIME_TOOL],
      };

      const [message] = toChatCompletionRequest(request, MODEL).messages;

      expect(message).toMatchObject({ role: "assistant", content: "Checking." });
      expect(JSON.stringify(message)).not.toContain('"index"');
    });

    it("produces the history of the verified openai-tool-result fixture", () => {
      const fixtureBody = loadFixture("openai-tool-result").request.body as {
        messages: unknown[];
        tools: Array<{ function: { parameters: JsonObject } }>;
      };
      const request: ModelRequest = {
        messages: [
          userMessage("What time is it in Berlin? Use the tool."),
          assistantMessage("", [
            { id: "tooluse_fixture_1", name: "get_current_time", arguments: { city: "Berlin" } },
          ]),
          toolResultMessage("tooluse_fixture_1", '{"time":"2025-01-01T12:00:00+01:00"}'),
        ],
        tools: [
          {
            name: "get_current_time",
            description: "Returns the current time in a city.",
            inputSchema: fixtureBody.tools[0]?.function.parameters ?? {},
          },
        ],
      };

      const { messages } = toChatCompletionRequest(request, MODEL);

      // The fixture is a raw capture: it carries the gateway's `index` (never sent back) and
      // spaced JSON arguments, so arguments are compared in their compact form.
      const expected = JSON.parse(JSON.stringify(fixtureBody.messages)) as Array<
        Record<string, unknown>
      >;
      const fixtureCalls = expected[1]?.["tool_calls"] as Array<Record<string, unknown>>;
      // Deliberate difference: the capture sent "" next to tool_calls, the mapper sends null (P3-04).
      const fixtureAssistant = expected[1] ?? {};
      expect(fixtureAssistant["content"]).toBe("");
      fixtureAssistant["content"] = null;
      for (const call of fixtureCalls) {
        delete call["index"];
        const fn = call["function"] as { arguments: string };
        fn.arguments = JSON.stringify(JSON.parse(fn.arguments));
      }
      expect(JSON.parse(JSON.stringify(messages))).toEqual(expected);
    });

    it("prefixes the content of an error result and nothing else", () => {
      const request: ModelRequest = {
        messages: [assistantMessage("", calls), toolResultMessage("call_1", "boom", true)],
        tools: [TIME_TOOL],
      };

      const [, toolMessage] = toChatCompletionRequest(request, MODEL).messages;

      expect(toolMessage).toEqual({
        role: "tool",
        tool_call_id: "call_1",
        content: `${TOOL_ERROR_PREFIX}boom`,
      });
    });

    it("rejects a result whose id matches no earlier call", () => {
      const request: ModelRequest = {
        messages: [assistantMessage("", calls), toolResultMessage("call_other", "ok")],
        tools: [TIME_TOOL],
      };

      expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
    });

    it("rejects a result that comes before its call", () => {
      const request: ModelRequest = {
        messages: [toolResultMessage("call_1", "ok"), assistantMessage("", calls)],
        tools: [TIME_TOOL],
      };

      expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
    });

    it("rejects a second result for the same call id", () => {
      const request: ModelRequest = {
        messages: [
          assistantMessage("", calls),
          toolResultMessage("call_1", "first"),
          toolResultMessage("call_1", "second"),
        ],
        tools: [TIME_TOOL],
      };

      expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
    });

    it("rejects a call id reused across assistant turns", () => {
      const request: ModelRequest = {
        messages: [
          assistantMessage("", calls),
          toolResultMessage("call_1", "ok"),
          assistantMessage("", calls),
        ],
        tools: [TIME_TOOL],
      };

      expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
    });

    it("rejects duplicate tool definitions without echoing the name", () => {
      const canary = "sk-planted-canary-1234567890";
      const request: ModelRequest = {
        messages: [userMessage("hi")],
        tools: [TIME_TOOL, { ...TIME_TOOL }, { ...TIME_TOOL, name: canary }],
      };

      const error = captureError(() => toChatCompletionRequest(request, MODEL));

      expect(error).toBeInstanceOf(InvalidRequestError);
      expect(error.message).not.toContain(canary);
    });

    it("sends a stored history name that collides with a tool offered now", () => {
      const request: ModelRequest = {
        messages: [assistantMessage("", [{ id: "call_1", name: "x__y", arguments: {} }])],
        tools: [{ name: "x.y", description: "d", inputSchema: {} }],
      };

      const [message] = toChatCompletionRequest(request, MODEL).messages;

      expect(message).toMatchObject({
        tool_calls: [{ function: { name: "x__y" } }],
      });
    });

    it("refuses stored history that cannot be serialized, with a typed error", () => {
      let nested: Record<string, unknown> = {};
      for (let level = 0; level < 100_000; level += 1) {
        nested = { a: nested };
      }
      const request: ModelRequest = {
        messages: [
          assistantMessage("", [
            { id: "call_1", name: "clock.now", arguments: nested as JsonObject },
          ]),
        ],
        tools: [TIME_TOOL],
      };

      const error = captureError(() => toChatCompletionRequest(request, MODEL));

      expect(error).toBeInstanceOf(InvalidRequestError);
      expect(error).not.toBeInstanceOf(RangeError);
    });

    it("rejects a stored name that cannot be encoded, without echoing it", () => {
      const canary = "sk-planted-canary-1234567890";
      const request: ModelRequest = {
        messages: [assistantMessage("", [{ id: "call_1", name: `bad ${canary}`, arguments: {} }])],
      };

      const error = captureError(() => toChatCompletionRequest(request, MODEL));

      expect(error).toBeInstanceOf(InvalidRequestError);
      expect(error.message).not.toContain(canary);
    });

    it("rejects a result without any call and keeps the id out of the message", () => {
      const canary = "sk-planted-canary-1234567890";
      const request: ModelRequest = { messages: [toolResultMessage(canary, "ok")] };

      const error = captureError(() => toChatCompletionRequest(request, MODEL));

      expect(error).toBeInstanceOf(InvalidRequestError);
      expect(error.message).not.toContain(canary);
    });
  });

  describe("structured output", () => {
    it("maps the schema to a strict json_schema response format", () => {
      const schema = { type: "object", properties: { city: { type: "string" } } };

      const body = toChatCompletionRequest(
        { messages: [userMessage("Hi")], responseSchema: schema },
        MODEL,
      );

      expect(body.response_format).toEqual({
        type: "json_schema",
        json_schema: { name: RESPONSE_FORMAT_NAME, strict: true, schema },
      });
    });

    it("matches the response format of the verified openai-structured-output fixture", () => {
      const fixtureBody = loadFixture("openai-structured-output").request.body as {
        response_format: { json_schema: { schema: JsonObject } };
      };
      const schema = fixtureBody.response_format.json_schema.schema;

      const body = toChatCompletionRequest(
        { messages: [userMessage("Hi")], responseSchema: schema },
        MODEL,
      );

      expect(body.response_format?.json_schema.schema).toEqual(schema);
      expect(body.response_format?.json_schema.strict).toBe(true);
    });

    it("neither mutates nor copies away a frozen schema, tools or history", () => {
      const schema = deepFreeze({
        type: "object",
        properties: { a: { type: "array", items: { type: "string" } } },
      });
      const tool = deepFreeze({ ...TIME_TOOL, inputSchema: { ...TIME_TOOL.inputSchema } });
      const snapshot = JSON.parse(JSON.stringify({ schema, tool })) as unknown;

      expect(() =>
        toChatCompletionRequest(
          { messages: [userMessage("Hi")], responseSchema: schema, tools: [tool] },
          MODEL,
        ),
      ).not.toThrow();
      expect(JSON.parse(JSON.stringify({ schema, tool }))).toEqual(snapshot);
    });
  });

  describe("fields the adapter never sends", () => {
    const requests: ReadonlyArray<readonly [string, ModelRequest, RequestMappingOptions]> = [
      ["plain text", { messages: [userMessage("Hi")] }, {}],
      ["tools", { messages: [userMessage("Hi")], tools: [TIME_TOOL] }, {}],
      [
        "structured output",
        { messages: [userMessage("Hi")], responseSchema: { type: "object" } },
        {},
      ],
      ["streaming", { messages: [userMessage("Hi")], tools: [TIME_TOOL] }, { stream: true }],
    ];

    it.each(requests)(
      "leaves them out of the serialized body for %s",
      (_name, request, options) => {
        const body = JSON.parse(
          JSON.stringify(toChatCompletionRequest(request, MODEL, options)),
        ) as Record<string, unknown>;

        for (const key of FORBIDDEN_BODY_KEYS) {
          expect(body).not.toHaveProperty(key);
        }
      },
    );
  });

  describe("name table errors", () => {
    it("rejects a tool the table does not know", () => {
      const request: ModelRequest = { messages: [userMessage("Hi")], tools: [TIME_TOOL] };

      expect(() =>
        mapRequest(request, MODEL, createToolNameTable({ messages: [], tools: [] })),
      ).toThrow(InvalidRequestError);
    });
  });

  it("refuses image parts instead of dropping them", () => {
    const request: ModelRequest = {
      messages: [
        {
          role: "user",
          content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
        },
      ],
    };

    expect(() => toChatCompletionRequest(request, MODEL)).toThrow(InvalidRequestError);
  });
});

function captureError(action: () => unknown): Error {
  try {
    action();
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
  }
  throw new Error("Expected the action to throw");
}

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (typeof child === "object" && child !== null) {
      deepFreeze(child);
    }
  }
  return Object.freeze(value);
}
