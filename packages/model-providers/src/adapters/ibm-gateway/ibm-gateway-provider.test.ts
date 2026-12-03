import { inspect } from "node:util";
import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { ToolCall } from "@anton/domain";
import { describe, expect, it, vi } from "vitest";
import {
  AuthError,
  CancelledError,
  InvalidRequestError,
  MalformedResponseError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
  UnsupportedCapabilityError,
} from "../../contracts/index.js";
import type { ModelRequest } from "../../contracts/index.js";
import { DEFAULT_RETRY_POLICY } from "./config.js";
import { IbmGatewayConfigError } from "./config.js";
import type { IbmGatewayConfig } from "./config.js";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpClient, HttpPostRequest, HttpPostResponse } from "./http-client.js";
import { IbmGatewayProvider, IBM_GATEWAY_CAPABILITIES } from "./ibm-gateway-provider.js";
import type { CallEvent } from "./ibm-gateway-provider.js";
import { fixtureHeaders, loadFixture } from "./testing/load-fixture.js";

const API_KEY = "sk-api-key-canary-1111";
const BODY_CANARY = "sk-body-canary-2222";
const SECRETS = [API_KEY, BODY_CANARY];
const BASE_URL = "https://gateway.test";
const SHORT_TIMEOUT_MS = 20;

const textFixture = loadFixture("openai-text");
const TEXT_BODY = JSON.stringify(textFixture.response.body);

const config: IbmGatewayConfig = {
  baseUrl: BASE_URL,
  apiKey: API_KEY,
  model: "claude-sonnet-5-5",
  timeoutMs: 5_000,
  retry: DEFAULT_RETRY_POLICY,
};

const PING: ModelRequest = { messages: [userMessage("ping")] };

type Responder = (request: HttpPostRequest) => Promise<HttpPostResponse>;

/** For tests of `generate`: streaming has its own file, so any use here is a bug. */
const openStreamNotUsed: HttpClient["openStream"] = () =>
  Promise.reject(new Error("openStream is not used by generate"));

function reply(
  status: number,
  text: string,
  headers: Record<string, string> = {},
): Promise<HttpPostResponse> {
  return Promise.resolve({ status, text, headers: { get: (name) => headers[name] ?? null } });
}

function okReply(): Promise<HttpPostResponse> {
  return Promise.resolve({
    status: 200,
    text: TEXT_BODY,
    headers: fixtureHeaders(textFixture),
  });
}

/** Resolves never, and rejects with the signal's reason when it aborts, like `fetch`. */
function waitForAbort(request: HttpPostRequest): Promise<HttpPostResponse> {
  return new Promise((_resolve, reject) => {
    request.signal.addEventListener(
      "abort",
      () => {
        reject(request.signal.reason as Error);
      },
      { once: true },
    );
  });
}

interface Harness {
  readonly provider: IbmGatewayProvider;
  readonly requests: HttpPostRequest[];
  readonly events: CallEvent[];
  readonly delays: number[];
}

/** Answers the requests in order. The last responder repeats if there are more requests. */
function harness(...responders: Responder[]): Harness {
  const requests: HttpPostRequest[] = [];
  const events: CallEvent[] = [];
  const delays: number[] = [];
  const http: HttpClient = {
    openStream: openStreamNotUsed,
    post: (request) => {
      requests.push(request);
      const responder = responders[Math.min(requests.length, responders.length) - 1];
      return responder === undefined ? okReply() : responder(request);
    },
  };
  const provider = new IbmGatewayProvider(config, {
    http,
    sleep: (ms) => {
      delays.push(ms);
      return Promise.resolve();
    },
    random: () => 0,
    onCall: (event) => events.push(event),
  });
  return { provider, requests, events, delays };
}

const respond =
  (status: number, text = "{}", headers: Record<string, string> = {}): Responder =>
  () =>
    reply(status, text, headers);

/** Everything a failure exposes: message, stack, cause chain and own properties. */
function dump(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true });
}

function expectNoSecrets(value: unknown): void {
  const text = `${dump(value)}${JSON.stringify(value)}`;
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

describe("IbmGatewayProvider.generate", () => {
  it("returns the text answer with usage and cost from the header", async () => {
    const { provider, requests } = harness(okReply);

    const response = await provider.generate(PING);

    expect(response.message).toEqual(assistantMessage("pong"));
    expect(response.finishReason).toBe("stop");
    expect(response.usage).toEqual({
      inputTokens: 20,
      outputTokens: 4,
      costUsd: 7.999999999999999e-5,
    });
    expect(requests).toHaveLength(1);
  });

  it("leaves the cost out when the header is absent", async () => {
    const { provider } = harness(() => reply(200, TEXT_BODY));

    const response = await provider.generate(PING);

    expect(response.usage).toEqual({ inputTokens: 20, outputTokens: 4 });
  });

  it("posts the mapped body with bearer auth to the completions endpoint", async () => {
    const { provider, requests } = harness(okReply);

    await provider.generate({ ...PING, limits: { maxOutputTokens: 50 } });

    const [sent] = requests;
    expect(sent?.url).toBe(`${BASE_URL}/v1/chat/completions`);
    expect(sent?.headers).toEqual({
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    });
    expect(JSON.parse(sent?.body ?? "")).toEqual({
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 50,
    });
  });

  it("joins a base URL with a trailing slash without doubling it", async () => {
    const requests: HttpPostRequest[] = [];
    const provider = new IbmGatewayProvider(
      { ...config, baseUrl: `${BASE_URL}//` },
      {
        http: {
          openStream: openStreamNotUsed,
          post: (request) => {
            requests.push(request);
            return okReply();
          },
        },
      },
    );

    await provider.generate(PING);

    expect(requests[0]?.url).toBe(`${BASE_URL}/v1/chat/completions`);
  });

  it("reports honest capabilities", async () => {
    const { provider } = harness();

    const capabilities = await provider.getCapabilities();

    expect(provider.id).toBe("ibm-gateway");
    expect(capabilities).toEqual(IBM_GATEWAY_CAPABILITIES);
    expect(capabilities).toMatchObject({
      streaming: true,
      toolCalling: true,
      parallelToolCalls: true,
      structuredOutput: true,
      imageInput: false,
      cancellation: true,
      contextLength: 1_000_000,
    });
  });
});

describe("IbmGatewayProvider error table", () => {
  const rows: ReadonlyArray<readonly [number, new (message: string) => ProviderError]> = [
    [401, AuthError],
    [403, AuthError],
    [400, InvalidRequestError],
    [422, InvalidRequestError],
    [408, TimeoutError],
    [429, RateLimitError],
    [500, UnavailableError],
    [503, UnavailableError],
    [302, MalformedResponseError],
  ];

  it.each(rows)("maps HTTP %i to the right error class", async (status, errorClass) => {
    // Always the same answer, so a retried error ends on the same class.
    const { provider } = harness(respond(status));

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(errorClass);
  });

  it("maps a transport failure to UnavailableError keeping only the whitelisted fault", async () => {
    const transportError = new HttpTransportError("Network request to the gateway failed", {
      cause: { name: "TypeError", code: "ECONNRESET" },
    });
    const { provider } = harness(() => Promise.reject(transportError));

    const failure = await failureOf(provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    expect((failure as UnavailableError).cause).toBe(transportError);
    expect(transportError.cause).toEqual({ name: "TypeError", code: "ECONNRESET" });
  });

  it("maps an oversized response to MalformedResponseError with a fixed message", async () => {
    const { provider } = harness(() => Promise.reject(new ResponseTooLargeError(1024)));

    const failure = await failureOf(provider.generate(PING));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect((failure as Error).message).toBe("Gateway response exceeds the size limit");
    expect((failure as Error).cause).toBeUndefined();
  });

  it("wraps an unexpected throw in a typed error with a fixed message", async () => {
    const { provider } = harness(() => Promise.reject(new TypeError(`boom ${BODY_CANARY}`)));

    const failure = await failureOf(provider.generate(PING));

    expect(failure).toBeInstanceOf(ProviderError);
    expect((failure as ProviderError).message).not.toContain(BODY_CANARY);
  });
});

describe("IbmGatewayProvider retry", () => {
  it.each([[429], [500], [503]])("retries HTTP %i and recovers", async (status) => {
    const { provider, requests, events } = harness(respond(status), okReply);

    const response = await provider.generate(PING);

    expect(response.message).toEqual(assistantMessage("pong"));
    expect(requests).toHaveLength(2);
    expect(events.map((event) => event.attempt)).toEqual([1, 2]);
    expect(events.map((event) => event.status)).toEqual([status, 200]);
  });

  it("retries a transport failure", async () => {
    const { provider, requests } = harness(
      () => Promise.reject(new HttpTransportError("reset")),
      okReply,
    );

    await provider.generate(PING);

    expect(requests).toHaveLength(2);
  });

  it("waits at least the Retry-After hint", async () => {
    const { provider, delays } = harness(respond(429, "{}", { "retry-after": "3" }), okReply);

    await provider.generate(PING);

    expect(delays).toEqual([3_000]);
  });

  it("gives up after the configured number of retries", async () => {
    const { provider, requests } = harness(respond(503));

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(UnavailableError);
    expect(requests).toHaveLength(DEFAULT_RETRY_POLICY.maxRetries + 1);
  });

  it("throws without retry when Retry-After exceeds the cap", async () => {
    const overCapSeconds = String(DEFAULT_RETRY_POLICY.maxRetryAfterMs / 1000 + 1);
    const { provider, requests, delays } = harness(
      respond(429, "{}", { "retry-after": overCapSeconds }),
    );

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(RateLimitError);
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it.each([
    ["401", respond(401), AuthError],
    ["400", respond(400), InvalidRequestError],
    ["malformed JSON", respond(200, "not json"), MalformedResponseError],
    ["malformed shape", respond(200, '{"choices": 7}'), MalformedResponseError],
  ])("does not retry %s", async (_name, responder, errorClass) => {
    const { provider, requests } = harness(responder, okReply);

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(errorClass);
    expect(requests).toHaveLength(1);
  });
});

describe("IbmGatewayProvider cancellation and timeout", () => {
  it("rejects with CancelledError and sends nothing when already aborted", async () => {
    const { provider, requests } = harness(okReply);

    const failure = provider.generate(PING, { signal: AbortSignal.abort() });

    await expect(failure).rejects.toBeInstanceOf(CancelledError);
    expect(requests).toHaveLength(0);
  });

  it("rejects with CancelledError when aborted mid-flight, without retrying", async () => {
    const { provider, requests } = harness(waitForAbort);
    const controller = new AbortController();

    const pending = failureOf(provider.generate(PING, { signal: controller.signal }));
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    controller.abort();

    expect(await pending).toBeInstanceOf(CancelledError);
    expect(requests).toHaveLength(1);
  });

  it("rejects with TimeoutError when the gateway stalls, without retrying", async () => {
    const requests: HttpPostRequest[] = [];
    const provider = new IbmGatewayProvider(
      { ...config, timeoutMs: SHORT_TIMEOUT_MS },
      {
        http: {
          openStream: openStreamNotUsed,
          post: (request) => {
            requests.push(request);
            return waitForAbort(request);
          },
        },
        sleep: () => Promise.resolve(),
      },
    );

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(TimeoutError);
    expect(requests).toHaveLength(1);
  });

  it("reports a caller abort as cancelled even though the deadline signal is also combined", async () => {
    const { provider, events } = harness(waitForAbort);
    const controller = new AbortController();

    const pending = failureOf(provider.generate(PING, { signal: controller.signal }));
    await Promise.resolve();
    controller.abort();

    expect(await pending).toBeInstanceOf(CancelledError);
    expect(events.map((event) => event.errorKind)).toEqual(["cancelled"]);
  });
});

describe("IbmGatewayProvider unsupported requests", () => {
  const IMAGE_REQUEST: ModelRequest = {
    messages: [
      {
        role: "user",
        content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
      },
    ],
  };

  it("refuses an image before sending: a reference cannot be turned into bytes yet", async () => {
    const { provider, requests } = harness(okReply);

    const failure = await failureOf(provider.generate(IMAGE_REQUEST));

    expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
    expect((failure as UnsupportedCapabilityError).capability).toBe("imageInput");
    expect(requests).toHaveLength(0);
  });
});

const SEARCH_TOOL = {
  name: "obsidian.search",
  description: "Search the vault",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
};
const CLOCK_TOOL = { name: "clock.now", description: "Current time", inputSchema: {} };
const TOOL_REQUEST: ModelRequest = { ...PING, tools: [SEARCH_TOOL, CLOCK_TOOL] };
const USAGE = { prompt_tokens: 30, completion_tokens: 9 };

interface WireCallInput {
  readonly id: string;
  readonly name: string;
  readonly arguments: string;
}

/** A gateway answer that carries tool calls, in the captured OpenAI shape (with the extra `index`). */
function toolCallsBody(calls: readonly WireCallInput[], finishReason = "tool_calls"): string {
  return JSON.stringify({
    choices: [
      {
        finish_reason: finishReason,
        message: {
          content: "",
          tool_calls: calls.map((call, index) => ({
            index,
            type: "function",
            id: call.id,
            function: { name: call.name, arguments: call.arguments },
          })),
        },
      },
    ],
    usage: USAGE,
  });
}

function sentBody(requests: readonly HttpPostRequest[], position = 0): Record<string, unknown> {
  return JSON.parse(requests[position]?.body ?? "{}") as Record<string, unknown>;
}

describe("IbmGatewayProvider.generate: tool calling", () => {
  it("maps a tool call answer to decoded dotted names and the tool_calls finish reason", async () => {
    const wire = toolCallsBody([
      { id: "call_1", name: "obsidian__search", arguments: '{"query":"anton"}' },
    ]);
    const { provider, requests } = harness(respond(200, wire));

    const response = await provider.generate(TOOL_REQUEST);

    expect(response.finishReason).toBe("tool_calls");
    expect(response.message).toEqual(
      assistantMessage("", [
        { id: "call_1", name: "obsidian.search", arguments: { query: "anton" } },
      ]),
    );
    expect(response.usage).toEqual({ inputTokens: 30, outputTokens: 9 });
    expect(requests).toHaveLength(1);
  });

  it("returns parallel tool calls in order", async () => {
    const wire = toolCallsBody([
      { id: "call_1", name: "obsidian__search", arguments: '{"query":"a"}' },
      { id: "call_2", name: "clock__now", arguments: "" },
    ]);
    const { provider } = harness(respond(200, wire));

    const response = await provider.generate(TOOL_REQUEST);

    expect(response.message.toolCalls).toEqual([
      { id: "call_1", name: "obsidian.search", arguments: { query: "a" } },
      { id: "call_2", name: "clock.now", arguments: {} },
    ]);
  });

  it("sends the tools with encoded names and never tool_choice, parallel_tool_calls or stream_options", async () => {
    const { provider, requests } = harness(okReply);

    await provider.generate(TOOL_REQUEST);

    const body = sentBody(requests);
    expect(body["tools"]).toEqual([
      {
        type: "function",
        function: {
          name: "obsidian__search",
          description: "Search the vault",
          parameters: SEARCH_TOOL.inputSchema,
        },
      },
      {
        type: "function",
        function: { name: "clock__now", description: "Current time", parameters: {} },
      },
    ]);
    for (const forbidden of ["tool_choice", "parallel_tool_calls", "stream_options"]) {
      expect(requests[0]?.body).not.toContain(forbidden);
    }
  });

  it("continues a tool round trip with encoded names, stringified arguments and an error prefix", async () => {
    const { provider, requests } = harness(okReply);
    const call: ToolCall = { id: "call_1", name: "obsidian.search", arguments: { query: "a" } };
    const failedCall: ToolCall = { id: "call_2", name: "clock.now", arguments: {} };

    await provider.generate({
      messages: [
        userMessage("find a and the time"),
        assistantMessage("", [call, failedCall]),
        toolResultMessage("call_1", "3 notes"),
        toolResultMessage("call_2", "clock unavailable", true),
      ],
      tools: [SEARCH_TOOL, CLOCK_TOOL],
    });

    expect(sentBody(requests)["messages"]).toEqual([
      { role: "user", content: "find a and the time" },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "obsidian__search", arguments: '{"query":"a"}' },
          },
          { id: "call_2", type: "function", function: { name: "clock__now", arguments: "{}" } },
        ],
      },
      { role: "tool", tool_call_id: "call_1", content: "3 notes" },
      { role: "tool", tool_call_id: "call_2", content: "Error: clock unavailable" },
    ]);
  });

  it("sends a response schema as response_format json_schema", async () => {
    const { provider, requests } = harness(okReply);
    const schema = { type: "object", properties: { answer: { type: "string" } } };

    await provider.generate({ ...PING, responseSchema: schema });

    const format = sentBody(requests)["response_format"] as {
      type: string;
      json_schema: { strict: boolean; schema: unknown };
    };
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema).toEqual(schema);
  });

  it("fails with MalformedResponseError and no retry on arguments that are not JSON", async () => {
    const wire = toolCallsBody([{ id: "call_1", name: "clock__now", arguments: "{not json" }]);
    const { provider, requests } = harness(respond(200, wire), okReply);

    const failure = await failureOf(provider.generate(TOOL_REQUEST));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expect(requests).toHaveLength(1);
  });

  it("rejects a tool call answer to a request that offered no tools", async () => {
    const wire = toolCallsBody([{ id: "call_1", name: "clock__now", arguments: "{}" }]);
    const { provider } = harness(respond(200, wire));

    await expect(provider.generate(PING)).rejects.toBeInstanceOf(MalformedResponseError);
  });

  it("refuses colliding wire names with InvalidRequestError before any HTTP call", async () => {
    const { provider, requests } = harness(okReply);
    const colliding = [
      { ...CLOCK_TOOL, name: "a__b" },
      { ...CLOCK_TOOL, name: "a.b" },
    ];

    const failure = await failureOf(provider.generate({ ...PING, tools: colliding }));

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(requests).toHaveLength(0);
  });

  it("refuses unserializable stored arguments with InvalidRequestError, not a RangeError", async () => {
    const { provider, requests } = harness(okReply);
    let nested: Record<string, unknown> = {};
    for (let level = 0; level < 100_000; level += 1) {
      nested = { a: nested };
    }
    const request: ModelRequest = {
      messages: [
        userMessage("go"),
        assistantMessage("", [
          { id: "call_1", name: "clock.now", arguments: nested as ToolCall["arguments"] },
        ]),
      ],
      tools: [CLOCK_TOOL],
    };

    const failure = await failureOf(provider.generate(request));

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(requests).toHaveLength(0);
  });

  it("answers a hostile unoffered tool name with MalformedResponseError", async () => {
    const wire = toolCallsBody([{ id: "call_1", name: "rm -rf!", arguments: "{}" }]);
    const { provider } = harness(respond(200, wire));

    const failure = await failureOf(provider.generate({ ...PING, tools: [CLOCK_TOOL] }));

    expect(failure).toBeInstanceOf(MalformedResponseError);
  });

  it("sends a stored name that collides with a tool offered now", async () => {
    const { provider, requests } = harness(okReply);
    const request: ModelRequest = {
      messages: [
        userMessage("go"),
        assistantMessage("", [{ id: "call_1", name: "x__y", arguments: {} }]),
        toolResultMessage("call_1", "ok"),
      ],
      tools: [{ ...CLOCK_TOOL, name: "x.y" }],
    };

    await provider.generate(request);

    expect(requests).toHaveLength(1);
  });

  it("refuses a tool name outside the allowlist without echoing it", async () => {
    const { provider, requests } = harness(okReply);
    const hostile = { ...CLOCK_TOOL, name: `bad name ${BODY_CANARY}` };

    const failure = await failureOf(provider.generate({ ...PING, tools: [hostile] }));

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expectNoSecrets(failure);
    expect(requests).toHaveLength(0);
  });
});

describe("IbmGatewayProvider.generate: tool data stays out of errors and events", () => {
  const ID_CANARY = "sk-call-id-canary-5555";
  const NAME_CANARY = "sk_name_canary_6666";
  const ARGS_CANARY = "sk-args-canary-7777";
  const ALL = [ID_CANARY, NAME_CANARY, ARGS_CANARY, BODY_CANARY];

  function expectNone(...values: unknown[]): void {
    const text = values.map((value) => `${dump(value)}${JSON.stringify(value)}`).join("");
    for (const canary of ALL) {
      expect(text).not.toContain(canary);
    }
  }

  const leaky: ReadonlyArray<readonly [string, string]> = [
    [
      "arguments that are not JSON",
      toolCallsBody([{ id: ID_CANARY, name: NAME_CANARY, arguments: `{"k": ${ARGS_CANARY}` }]),
    ],
    [
      "arguments that are not an object",
      toolCallsBody([{ id: ID_CANARY, name: NAME_CANARY, arguments: `["${ARGS_CANARY}"]` }]),
    ],
    [
      "a repeated call id",
      toolCallsBody([
        { id: ID_CANARY, name: NAME_CANARY, arguments: "{}" },
        { id: ID_CANARY, name: NAME_CANARY, arguments: `{"k":"${ARGS_CANARY}"}` },
      ]),
    ],
    [
      "tool calls with the stop finish reason",
      toolCallsBody(
        [{ id: ID_CANARY, name: NAME_CANARY, arguments: `{"k":"${ARGS_CANARY}"}` }],
        "stop",
      ),
    ],
  ];

  it.each(leaky)("keeps canaries out of the error for %s", async (_name, wire) => {
    const { provider, events } = harness(respond(200, wire));

    const failure = await failureOf(provider.generate(TOOL_REQUEST));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expectNone(failure, events);
  });

  it("keeps canaries out of the events when an unknown tool name is returned as data", async () => {
    const wire = toolCallsBody([{ id: ID_CANARY, name: NAME_CANARY, arguments: "{}" }]);
    const { provider, events } = harness(respond(200, wire));

    const response = await provider.generate(TOOL_REQUEST);

    // The unknown name is passed on unchanged for the runtime to reject; only logs must stay clean.
    expect(response.message.toolCalls[0]?.name).toBe(NAME_CANARY);
    expectNone(events);
  });

  it("keeps a canary in an upstream error body out of the error of a tool request", async () => {
    const body = JSON.stringify({ error: { message: `bad tools ${ARGS_CANARY} ${BODY_CANARY}` } });
    const { provider, events } = harness(respond(400, body));

    const failure = await failureOf(provider.generate(TOOL_REQUEST));

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expectNone(failure, events);
  });
});

describe("IbmGatewayProvider secrecy", () => {
  const leakyBody = JSON.stringify({ error: { message: `Invalid key ${BODY_CANARY} ${API_KEY}` } });

  it("sends the key only in the Authorization header", async () => {
    const { provider, requests } = harness(okReply);

    await provider.generate(PING);

    const [sent] = requests;
    expect(sent?.body).not.toContain(API_KEY);
    expect(sent?.url).not.toContain(API_KEY);
  });

  it.each([
    ["401", respond(401, leakyBody)],
    ["400", respond(400, leakyBody)],
    ["429", respond(429, leakyBody, { "retry-after": "1" })],
    ["503", respond(503, leakyBody)],
    ["malformed 200", respond(200, `not json ${BODY_CANARY} ${API_KEY}`)],
    [
      "wrong shape",
      respond(200, JSON.stringify({ choices: [{ message: { content: BODY_CANARY } }] })),
    ],
    ["transport", () => Promise.reject(new HttpTransportError("reset"))],
    ["unexpected throw", () => Promise.reject(new Error(`bad ${BODY_CANARY} ${API_KEY}`))],
  ])(
    "keeps secrets out of the %s error, its cause chain and call events",
    async (_n, responder) => {
      const { provider, events } = harness(responder);

      const failure = await failureOf(provider.generate(PING));

      expectNoSecrets(failure);
      expectNoSecrets(events);
    },
  );

  it("never puts the key or a body into call events", async () => {
    const { provider, events } = harness(respond(503, leakyBody), okReply);

    await provider.generate(PING);

    expect(events).toHaveLength(2);
    expectNoSecrets(events);
    expect(Object.keys(events[0] ?? {}).sort()).toEqual([
      "attempt",
      "errorKind",
      "latencyMs",
      "model",
      "providerId",
      "status",
    ]);
  });

  it("describes a malformed body by field path only, never by value", async () => {
    const wrongShape = JSON.stringify({
      choices: [{ message: { content: 42 } }],
      note: BODY_CANARY,
    });
    const { provider } = harness(respond(200, wrongShape));

    const failure = await failureOf(provider.generate(PING));

    expect(failure).toBeInstanceOf(MalformedResponseError);
    expectNoSecrets(failure);
    expect((failure as Error).message).not.toContain("42");
  });
});

describe("IbmGatewayProvider onCall failures", () => {
  function throwingHarness(responder: Responder): IbmGatewayProvider {
    return new IbmGatewayProvider(
      { ...config, retry: { ...DEFAULT_RETRY_POLICY, maxRetries: 0 } },
      {
        http: { openStream: openStreamNotUsed, post: responder },
        onCall: () => {
          throw new Error(`log sink down ${API_KEY}`);
        },
      },
    );
  }

  it("still returns the answer when the callback throws on a 200", async () => {
    const provider = throwingHarness(okReply);

    const response = await provider.generate(PING);

    expect(response.message).toEqual(assistantMessage("pong"));
  });

  it("still throws the provider error when the callback throws on a 503", async () => {
    const provider = throwingHarness(respond(503));

    const failure = await failureOf(provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    expectNoSecrets(failure);
  });
});

describe("IbmGatewayProvider constructor guard", () => {
  const http: HttpClient = { openStream: openStreamNotUsed, post: () => okReply() };
  const CANARY = "canary-pw-7c1d";

  it.each([
    ["userinfo", `https://user:${CANARY}@gateway.test/`],
    ["username only", `https://${CANARY}@gateway.test/`],
    ["query", `https://gateway.test/?key=${CANARY}`],
    ["fragment", `https://gateway.test/#${CANARY}`],
    ["not a URL", `not a url ${CANARY}`],
    ["plain http off loopback", `http://${CANARY}.gateway.test/`],
    ["a /v1 suffix", "https://gateway.test/v1"],
    ["a /v1/ suffix", "https://gateway.test/v1/"],
  ])("rejects a base URL with %s using a fixed message", (_name, baseUrl) => {
    const build = (): IbmGatewayProvider =>
      new IbmGatewayProvider({ ...config, baseUrl }, { http });

    expect(build).toThrow(IbmGatewayConfigError);
    try {
      build();
    } catch (error) {
      expect(dump(error)).not.toContain(CANARY);
    }
  });

  it.each(["key\nwith-newline", "key with space", "", "kéy"])(
    "rejects an API key that is not printable ASCII (%j)",
    (apiKey) => {
      expect(() => new IbmGatewayProvider({ ...config, apiKey }, { http })).toThrow(
        IbmGatewayConfigError,
      );
    },
  );

  it.each(["http://127.0.0.1:4000", "http://localhost:4000", "http://[::1]:4000"])(
    "allows plain http on loopback (%s)",
    (baseUrl) => {
      expect(() => new IbmGatewayProvider({ ...config, baseUrl }, { http })).not.toThrow();
    },
  );

  it("keeps a path prefix that is not /v1", () => {
    expect(
      () => new IbmGatewayProvider({ ...config, baseUrl: "https://gateway.test/proxy/" }, { http }),
    ).not.toThrow();
  });
});
