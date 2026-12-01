import { inspect } from "node:util";
import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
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
      streaming: false,
      toolCalling: false,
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
  const TOOL = { name: "clock.now", description: "Current time", inputSchema: {} };
  const unsupported: ReadonlyArray<readonly [string, ModelRequest, string]> = [
    ["tools", { ...PING, tools: [TOOL] }, "toolCalling"],
    [
      "a tool result message",
      { messages: [userMessage("hi"), toolResultMessage("call_1", "12:00")] },
      "toolCalling",
    ],
    [
      "an assistant tool call",
      {
        messages: [
          userMessage("hi"),
          assistantMessage("", [{ id: "call_1", name: "clock.now", arguments: {} }]),
        ],
      },
      "toolCalling",
    ],
    ["a response schema", { ...PING, responseSchema: { type: "object" } }, "structuredOutput"],
    [
      "an image",
      {
        messages: [
          {
            role: "user",
            content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
          },
        ],
      },
      "imageInput",
    ],
  ];

  it.each(unsupported)("refuses %s before sending", async (_name, request, capability) => {
    const { provider, requests } = harness(okReply);

    const failure = await failureOf(provider.generate(request));

    expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
    expect((failure as UnsupportedCapabilityError).capability).toBe(capability);
    expect(requests).toHaveLength(0);
  });

  it("refuses to stream when iteration starts, without sending", async () => {
    const { provider, requests } = harness(okReply);

    const failure = await failureOf(provider.stream(PING).next());

    expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
    expect((failure as UnsupportedCapabilityError).capability).toBe("streaming");
    expect(requests).toHaveLength(0);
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
        http: { post: responder },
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
  const http: HttpClient = { post: () => okReply() };
  const CANARY = "canary-pw-7c1d";

  it.each([
    ["userinfo", `https://user:${CANARY}@gateway.test/`],
    ["username only", `https://${CANARY}@gateway.test/`],
    ["query", `https://gateway.test/?key=${CANARY}`],
    ["fragment", `https://gateway.test/#${CANARY}`],
    ["not a URL", `not a url ${CANARY}`],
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

  it("keeps a path prefix that is not /v1", () => {
    expect(
      () => new IbmGatewayProvider({ ...config, baseUrl: "https://gateway.test/proxy/" }, { http }),
    ).not.toThrow();
  });
});
