import { inspect } from "node:util";
import { assistantMessage, userMessage } from "@anton/domain";
import type { ToolCall } from "@anton/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthError,
  CancelledError,
  InvalidRequestError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
  UnsupportedCapabilityError,
} from "../../contracts/index.js";
import type { ModelRequest, ModelStreamEvent, ProviderError } from "../../contracts/index.js";
import { DEFAULT_RETRY_POLICY } from "./config.js";
import type { IbmGatewayConfig } from "./config.js";
import { HttpTransportError, ResponseTooLargeError } from "./http-client.js";
import type { HttpClient, HttpPostRequest, HttpStreamResponse } from "./http-client.js";
import { IbmGatewayProvider } from "./ibm-gateway-provider.js";
import type { CallEvent } from "./ibm-gateway-provider.js";

const API_KEY = "sk-api-key-canary-1111";
const CHUNK_CANARY = "sk-chunk-canary-3333";
const SECRETS = [API_KEY, CHUNK_CANARY];
// Timing tests run on fake timers, so these are exact and never flaky.
const SHORT_TIMEOUT_MS = 1_000;
const LIVENESS_INTERVAL_MS = 600;
const EVENT_STREAM = "text/event-stream; charset=utf-8";

const config: IbmGatewayConfig = {
  baseUrl: "https://gateway.test",
  apiKey: API_KEY,
  model: "claude-sonnet-5-5",
  timeoutMs: 5_000,
  retry: DEFAULT_RETRY_POLICY,
};

const PING: ModelRequest = { messages: [userMessage("ping")] };
const encoder = new TextEncoder();

// --- wire helpers -------------------------------------------------------------------------------

const delta = (text: string): string =>
  sseData(JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] }));
const finish = (reason = "stop"): string =>
  sseData(JSON.stringify({ choices: [{ delta: {}, finish_reason: reason }] }));
const DONE = "data: [DONE]\n\n";

function sseData(json: string): string {
  return `data: ${json}\n\n`;
}

/** One piece of a scripted body: bytes to deliver, a pause, or a failure to throw. */
type BodyPart = string | { readonly wait: number } | { readonly fail: unknown };

function bodyOf(parts: readonly BodyPart[], onClosed?: () => void): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      try {
        for (const part of parts) {
          if (typeof part === "string") {
            yield encoder.encode(part);
          } else if ("wait" in part) {
            await new Promise((resolve) => setTimeout(resolve, part.wait));
          } else {
            throw part.fail;
          }
        }
      } finally {
        onClosed?.();
      }
    },
  };
}

/** Never resolves, and rejects with the signal's reason when it aborts, like `fetch` does. */
function rejectOnAbort(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = (): void => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener("abort", fail, { once: true });
  });
}

function neverEndingBody(signal: AbortSignal): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      await rejectOnAbort(signal);
      yield new Uint8Array();
    },
  };
}

/**
 * A body whose close (the iterator's `return()`) fails when `failClose()` says so, as a real
 * fetch body does after an abort. Delivering the parts is straightforward.
 */
function bodyWithFailingClose(
  parts: readonly string[],
  failClose: () => Error | undefined,
  onClosed: () => void = () => undefined,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      let position = 0;
      return {
        next: () => {
          const part = parts[position];
          position += 1;
          return Promise.resolve(
            part === undefined
              ? { done: true as const, value: undefined }
              : { done: false as const, value: encoder.encode(part) },
          );
        },
        return: () => {
          onClosed();
          const failure = failClose();
          return failure === undefined
            ? Promise.resolve({ done: true as const, value: undefined })
            : Promise.reject(failure);
        },
      };
    },
  };
}

/** Closing it after the request signal aborted throws an AbortError, like a real fetch body. */
function strictCloseBody(
  parts: readonly string[],
  signal: AbortSignal,
  onClosed: () => void,
): AsyncIterable<Uint8Array> {
  return bodyWithFailingClose(
    parts,
    () =>
      signal.aborted ? new DOMException("The operation was aborted", "AbortError") : undefined,
    onClosed,
  );
}

/** Delivers the parts, and fails with the abort reason as soon as the request aborts, like fetch. */
function abortAwareBody(parts: readonly string[], signal: AbortSignal): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const part of parts) {
        await Promise.resolve();
        if (signal.aborted) {
          throw signal.reason as Error;
        }
        yield encoder.encode(part);
      }
    },
  };
}

/** Sends a comment line every `beatMs` forever, and fails when the request aborts. */
function keepAliveBody(signal: AbortSignal, beatMs: number): AsyncIterable<Uint8Array> {
  return {
    async *[Symbol.asyncIterator]() {
      for (;;) {
        await Promise.race([
          new Promise((resolve) => setTimeout(resolve, beatMs)),
          rejectOnAbort(signal),
        ]);
        yield encoder.encode(": keep-alive\n\n");
      }
    },
  };
}

function streamResponse(
  body: AsyncIterable<Uint8Array>,
  overrides: { status?: number; headers?: Record<string, string> } = {},
): HttpStreamResponse {
  const headers: Record<string, string | undefined> = {
    "content-type": EVENT_STREAM,
    ...overrides.headers,
  };
  return {
    status: overrides.status ?? 200,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    body,
  };
}

const okStream =
  (...parts: BodyPart[]) =>
  (): Promise<HttpStreamResponse> =>
    Promise.resolve(streamResponse(bodyOf(parts)));

const failedOpen =
  (status: number, headers: Record<string, string> = {}) =>
  (): Promise<HttpStreamResponse> =>
    Promise.resolve(streamResponse(bodyOf([]), { status, headers }));

type OpenResponder = (request: HttpPostRequest) => Promise<HttpStreamResponse>;

interface Harness {
  readonly provider: IbmGatewayProvider;
  readonly requests: HttpPostRequest[];
  readonly events: CallEvent[];
  readonly delays: number[];
}

/** Answers the opens in order. The last responder repeats if there are more requests. */
function harness(
  responders: readonly OpenResponder[],
  overrides: Partial<IbmGatewayConfig> = {},
): Harness {
  const requests: HttpPostRequest[] = [];
  const events: CallEvent[] = [];
  const delays: number[] = [];
  const http: HttpClient = {
    post: () => Promise.reject(new Error("post is not used by stream")),
    openStream: (request) => {
      requests.push(request);
      const responder = responders[Math.min(requests.length, responders.length) - 1];
      return responder === undefined
        ? Promise.reject(new Error("no responder"))
        : responder(request);
    },
  };
  const provider = new IbmGatewayProvider(
    { ...config, ...overrides },
    {
      http,
      sleep: (ms) => {
        delays.push(ms);
        return Promise.resolve();
      },
      random: () => 0,
      onCall: (event) => events.push(event),
    },
  );
  return { provider, requests, events, delays };
}

async function collect(
  provider: IbmGatewayProvider,
  signal?: AbortSignal,
): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream(PING, signal === undefined ? {} : { signal })) {
    events.push(event);
  }
  return events;
}

/** Runs the stream while the fake clock moves `totalMs` forward, so a timeout needs no real wait. */
async function collectOnFakeClock(
  provider: IbmGatewayProvider,
  totalMs: number,
): Promise<ModelStreamEvent[]> {
  vi.useFakeTimers();
  const pending = collect(provider);
  await vi.advanceTimersByTimeAsync(totalMs);
  return pending;
}

async function firstNextFailure(provider: IbmGatewayProvider, request: ModelRequest) {
  return provider
    .stream(request)
    .next()
    .then(
      () => undefined,
      (error: unknown) => error,
    );
}

function terminalEvents(events: readonly ModelStreamEvent[]): ModelStreamEvent[] {
  return events.filter((event) => event.type === "done" || event.type === "error");
}

function textOf(events: readonly ModelStreamEvent[]): string {
  return events.flatMap((event) => (event.type === "text-delta" ? [event.text] : [])).join("");
}

function errorOf(events: readonly ModelStreamEvent[]): ProviderError {
  const last = events.at(-1);
  if (last?.type !== "error") {
    throw new Error(`expected a terminal error event, got ${String(last?.type)}`);
  }
  return last.error;
}

function dump(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true });
}

function expectNoSecrets(...values: unknown[]): void {
  const text = values.map((value) => `${dump(value)}${JSON.stringify(value)}`).join("");
  for (const secret of SECRETS) {
    expect(text).not.toContain(secret);
  }
}

afterEach(() => {
  vi.useRealTimers();
});

// --- tests --------------------------------------------------------------------------------------

describe("IbmGatewayProvider.stream: success", () => {
  it("streams the text and ends with exactly one done event", async () => {
    const { provider } = harness([okStream(delta("po"), delta("ng"), finish(), DONE)]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("pong");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(terminalEvents(events)).toHaveLength(1);
  });

  it("reassembles chunks split anywhere, even inside a multi-byte character", async () => {
    const wire = encoder.encode(delta("héllo") + finish() + DONE);
    const middle = wire.indexOf(0xc3) + 1;
    const body: AsyncIterable<Uint8Array> = {
      async *[Symbol.asyncIterator]() {
        await Promise.resolve();
        yield wire.slice(0, middle);
        yield wire.slice(middle);
      },
    };
    const { provider } = harness([() => Promise.resolve(streamResponse(body))]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("héllo");
    expect(terminalEvents(events)).toHaveLength(1);
  });

  it("sends stream:true with the key in the header and no stream_options", async () => {
    const { provider, requests } = harness([okStream(delta("x"), finish(), DONE)]);

    await collect(provider);

    const [request] = requests;
    expect(request?.url).toBe("https://gateway.test/v1/chat/completions");
    expect(request?.headers["Authorization"]).toBe(`Bearer ${API_KEY}`);
    const body = JSON.parse(request?.body ?? "{}") as Record<string, unknown>;
    expect(body["stream"]).toBe(true);
    expect(body).not.toHaveProperty("stream_options");
    expect(request?.body).not.toContain("stream_options");
  });

  it("stops reading after [DONE] and closes the body", async () => {
    let closed = false;
    const { provider } = harness([
      () =>
        Promise.resolve(
          streamResponse(
            bodyOf([delta("a"), finish(), DONE, delta("ignored")], () => {
              closed = true;
            }),
          ),
        ),
    ]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("a");
    expect(closed).toBe(true);
  });

  it("keeps a stream alive with comment lines, beyond the idle limit in total", async () => {
    const pauses: BodyPart[] = [];
    for (let beat = 0; beat < 6; beat += 1) {
      pauses.push({ wait: LIVENESS_INTERVAL_MS }, ": keep-alive\n\n");
    }
    const { provider } = harness([okStream(...pauses, delta("late"), finish(), DONE)], {
      timeoutMs: SHORT_TIMEOUT_MS,
    });

    const events = await collectOnFakeClock(provider, SHORT_TIMEOUT_MS * 10);

    expect(textOf(events)).toBe("late");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("does not need a usage event: none is emitted without a usage chunk", async () => {
    const { provider } = harness([okStream(delta("a"), finish(), DONE)]);

    const events = await collect(provider);

    expect(events.some((event) => event.type === "usage")).toBe(false);
  });
});

describe("IbmGatewayProvider.stream: refusals", () => {
  const IMAGE_REQUEST: ModelRequest = {
    messages: [
      {
        role: "user",
        content: [{ type: "image", reference: "img_1", mediaType: "image/png" }],
      },
    ],
  };

  it("refuses an image when iteration starts, without sending", async () => {
    const { provider, requests } = harness([okStream()]);

    const failure = await firstNextFailure(provider, IMAGE_REQUEST);

    expect(failure).toBeInstanceOf(UnsupportedCapabilityError);
    expect(requests).toHaveLength(0);
  });

  it("refuses colliding tool names at the first next(), without sending", async () => {
    const { provider, requests } = harness([okStream()]);
    const colliding: ModelRequest = {
      ...PING,
      tools: [
        { name: "a__b", description: "one", inputSchema: {} },
        { name: "a.b", description: "two", inputSchema: {} },
      ],
    };
    const iterator = provider.stream(colliding);

    // Creating the generator must not throw: a refusal surfaces at the first pull, as in the fake.
    expect(requests).toHaveLength(0);
    const failure = await iterator.next().then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(requests).toHaveLength(0);
  });
});

describe("IbmGatewayProvider.stream: unserializable history", () => {
  it("throws InvalidRequestError at the first pull and sends nothing", async () => {
    const { provider, requests } = harness([okStream()]);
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
      tools: [{ name: "clock.now", description: "Time", inputSchema: {} }],
    };

    const failure = await provider
      .stream(request)
      .next()
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(InvalidRequestError);
    expect(requests).toHaveLength(0);
  });
});

describe("IbmGatewayProvider.stream: tool calls", () => {
  const SEARCH_TOOL = { name: "obsidian.search", description: "Search", inputSchema: {} };
  const CLOCK_TOOL = { name: "clock.now", description: "Time", inputSchema: {} };
  const TOOL_REQUEST: ModelRequest = { ...PING, tools: [SEARCH_TOOL, CLOCK_TOOL] };
  const ID_CANARY = "sk-call-id-canary-5555";
  const NAME_CANARY = "sk_name_canary_6666";
  const ARGS_CANARY = "sk-args-canary-7777";

  const toolChunk = (fragment: Record<string, unknown>): string =>
    sseData(
      JSON.stringify({ choices: [{ delta: { tool_calls: [fragment] }, finish_reason: null }] }),
    );
  const opening = (index: number, id: string, name: string): string =>
    toolChunk({ index, id, type: "function", function: { name, arguments: "" } });
  const fragmentOf = (index: number, text: string): string =>
    toolChunk({ index, function: { arguments: text } });

  async function collectTools(
    provider: IbmGatewayProvider,
    signal?: AbortSignal,
  ): Promise<ModelStreamEvent[]> {
    const events: ModelStreamEvent[] = [];
    for await (const event of provider.stream(
      TOOL_REQUEST,
      signal === undefined ? {} : { signal },
    )) {
      events.push(event);
    }
    return events;
  }

  it("streams deltas, then completes the calls, then done with tool_calls", async () => {
    const { provider } = harness([
      okStream(
        opening(0, "call_1", "obsidian__search"),
        fragmentOf(0, '{"query":'),
        fragmentOf(0, '"anton"}'),
        finish("tool_calls"),
        DONE,
      ),
    ]);

    const events = await collectTools(provider);

    expect(events).toEqual([
      {
        type: "tool-call-delta",
        toolCallId: "call_1",
        name: "obsidian.search",
        argumentsDelta: '{"query":',
      },
      {
        type: "tool-call-delta",
        toolCallId: "call_1",
        name: "obsidian.search",
        argumentsDelta: '"anton"}',
      },
      {
        type: "tool-call-complete",
        toolCall: { id: "call_1", name: "obsidian.search", arguments: { query: "anton" } },
      },
      { type: "done", finishReason: "tool_calls" },
    ]);
    expect(terminalEvents(events)).toHaveLength(1);
  });

  it("completes parallel calls interleaved on the wire, in index order", async () => {
    const { provider } = harness([
      okStream(
        opening(0, "call_1", "obsidian__search"),
        opening(1, "call_2", "clock__now"),
        fragmentOf(1, "{}"),
        fragmentOf(0, '{"query":"a"}'),
        finish("tool_calls"),
        DONE,
      ),
    ]);

    const events = await collectTools(provider);

    const completed = events.flatMap((event) =>
      event.type === "tool-call-complete" ? [event.toolCall] : [],
    );
    expect(completed).toEqual([
      { id: "call_1", name: "obsidian.search", arguments: { query: "a" } },
      { id: "call_2", name: "clock.now", arguments: {} },
    ]);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
  });

  it("sends the encoded tools and never tool_choice, parallel_tool_calls or stream_options", async () => {
    const { provider, requests } = harness([okStream(delta("x"), finish(), DONE)]);

    await collectTools(provider);

    const body = JSON.parse(requests[0]?.body ?? "{}") as {
      tools: Array<{ function: { name: string } }>;
    };
    expect(body.tools.map((tool) => tool.function.name)).toEqual([
      "obsidian__search",
      "clock__now",
    ]);
    for (const forbidden of ["tool_choice", "parallel_tool_calls", "stream_options"]) {
      expect(requests[0]?.body).not.toContain(forbidden);
    }
  });

  it("ends with a MalformedResponseError event on invalid arguments, and does not throw", async () => {
    const { provider } = harness([
      okStream(
        opening(0, "call_1", "clock__now"),
        fragmentOf(0, "{not json"),
        finish("tool_calls"),
        DONE,
      ),
    ]);

    const events = await collectTools(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expect(terminalEvents(events)).toHaveLength(1);
    expect(events.some((event) => event.type === "tool-call-complete")).toBe(false);
  });

  it("ends with CancelledError last when aborted in the middle of a tool call", async () => {
    const controller = new AbortController();
    let closed = false;
    const { provider } = harness([
      () =>
        Promise.resolve(
          streamResponse(
            bodyOf(
              [
                opening(0, "call_1", "clock__now"),
                fragmentOf(0, '{"a":'),
                fragmentOf(0, "1}"),
                finish("tool_calls"),
                DONE,
              ],
              () => {
                closed = true;
              },
            ),
          ),
        ),
    ]);

    const seen: ModelStreamEvent[] = [];
    for await (const event of provider.stream(TOOL_REQUEST, { signal: controller.signal })) {
      seen.push(event);
      if (event.type === "tool-call-delta") {
        controller.abort();
      }
    }

    expect(errorOf(seen)).toBeInstanceOf(CancelledError);
    expect(terminalEvents(seen)).toHaveLength(1);
    expect(seen.some((event) => event.type === "tool-call-complete")).toBe(false);
    expect(closed).toBe(true);
  });

  it("keeps canaries in tool ids, names and arguments out of errors, events and call events", async () => {
    const leaky: ReadonlyArray<readonly string[]> = [
      [
        opening(0, ID_CANARY, NAME_CANARY),
        fragmentOf(0, `{"k": ${ARGS_CANARY}`),
        finish("tool_calls"),
        DONE,
      ],
      [
        opening(0, ID_CANARY, "clock__now"),
        fragmentOf(0, `["${ARGS_CANARY}"]`),
        finish("tool_calls"),
        DONE,
      ],
      [
        opening(0, ID_CANARY, "clock__now"),
        fragmentOf(0, `{"k":"${ARGS_CANARY}"}`),
        finish("stop"),
        DONE,
      ],
    ];

    for (const parts of leaky) {
      const { provider, events: calls } = harness([okStream(...parts)]);

      const events = await collectTools(provider);

      expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
      for (const exposed of [errorOf(events), calls]) {
        const text = `${dump(exposed)}${JSON.stringify(exposed)}`;
        for (const canary of [ID_CANARY, NAME_CANARY, ARGS_CANARY]) {
          expect(text).not.toContain(canary);
        }
      }
    }
  });
});

describe("IbmGatewayProvider.stream: open phase", () => {
  it("recovers from a 429 and waits at least the Retry-After", async () => {
    const {
      provider,
      requests,
      delays,
      events: calls,
    } = harness([failedOpen(429, { "retry-after": "3" }), okStream(delta("ok"), finish(), DONE)]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("ok");
    expect(requests).toHaveLength(2);
    expect(delays).toEqual([3_000]);
    expect(calls.map(({ attempt, status, errorKind }) => ({ attempt, status, errorKind }))).toEqual(
      [
        { attempt: 1, status: 429, errorKind: "rate-limit" },
        { attempt: 2, status: 200, errorKind: undefined },
      ],
    );
  });

  it("does not retry a 401: the terminal event carries an AuthError and nothing throws", async () => {
    const { provider, requests, delays } = harness([failedOpen(401), okStream(DONE)]);

    const events = await collect(provider);

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(AuthError);
    expect(requests).toHaveLength(1);
    expect(delays).toEqual([]);
  });

  it("ends with an UnavailableError event after exhausting retries on a persistent 503", async () => {
    const { provider, requests } = harness([failedOpen(503)]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(UnavailableError);
    expect(requests).toHaveLength(DEFAULT_RETRY_POLICY.maxRetries + 1);
  });

  it("gives a RateLimitError event when Retry-After exceeds the cap", async () => {
    const overCap = String(DEFAULT_RETRY_POLICY.maxRetryAfterMs / 1000 + 1);
    const { provider, requests } = harness([failedOpen(429, { "retry-after": overCap })]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(RateLimitError);
    expect(requests).toHaveLength(1);
  });

  it("rejects a 200 with the wrong content type as malformed, closes it and does not retry", async () => {
    const aborted: boolean[] = [];
    const { provider, requests } = harness([
      (request) => {
        request.signal.addEventListener("abort", () => aborted.push(true), { once: true });
        return Promise.resolve(
          streamResponse(bodyOf([]), { headers: { "content-type": "application/json" } }),
        );
      },
    ]);

    const events = await collect(provider);

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expect(requests).toHaveLength(1);
    // Aborting the request is what closes the unread body of a rejected answer.
    expect(aborted).toEqual([true]);
  });

  it("retries a reset before the headers like a 503", async () => {
    const reset = (): Promise<HttpStreamResponse> =>
      Promise.reject(new HttpTransportError("fail", { cause: { name: "TypeError" } }));
    const { provider, requests } = harness([reset, okStream(delta("ok"), finish(), DONE)]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("ok");
    expect(requests).toHaveLength(2);
  });

  it("does not retry after the headers arrived, even before the first token", async () => {
    const { provider, requests } = harness([
      okStream({ fail: new HttpTransportError("reset") }),
      okStream(delta("never"), finish(), DONE),
    ]);

    const events = await collect(provider);

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(UnavailableError);
    expect(requests).toHaveLength(1);
  });
});

describe("IbmGatewayProvider.stream: failures mid-stream", () => {
  it("turns a connection reset into an UnavailableError after the text already sent", async () => {
    const { provider, requests } = harness([
      okStream(delta("par"), { fail: new HttpTransportError("reset") }),
      okStream(delta("again"), finish(), DONE),
    ]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("par");
    expect(errorOf(events)).toBeInstanceOf(UnavailableError);
    expect(terminalEvents(events)).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it("reports a stream that ends without [DONE] as malformed", async () => {
    const { provider } = harness([okStream(delta("a"), finish())]);

    const events = await collect(provider);

    expect(textOf(events)).toBe("a");
    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
  });

  it("reports a cut JSON chunk as malformed", async () => {
    const { provider } = harness([okStream(delta("a"), 'data: {"choices":[{"delta":{"con\n\n')]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expect(terminalEvents(events)).toHaveLength(1);
  });

  it("reports a chunk that fails the schema as malformed", async () => {
    const { provider } = harness([okStream(sseData(JSON.stringify({ choices: "nope" })))]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
  });

  it("reports an over-long line as malformed", async () => {
    const { provider } = harness([okStream(`data: ${"x".repeat(1024 * 1024 + 1)}`)]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
  });

  it("reports a body over the size cap as malformed", async () => {
    const { provider } = harness([okStream(delta("a"), { fail: new ResponseTooLargeError(10) })]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expect(errorOf(events).message).toBe("Gateway response exceeds the size limit");
  });

  it("maps an unknown body error to a fixed MalformedResponseError without a cause", async () => {
    const { provider } = harness([okStream({ fail: new Error(`boom ${CHUNK_CANARY}`) })]);

    const events = await collect(provider);

    const error = errorOf(events);
    expect(error).toBeInstanceOf(MalformedResponseError);
    expect(error.cause).toBeUndefined();
    expectNoSecrets(events);
  });
});

describe("IbmGatewayProvider.stream: timeouts", () => {
  it("ends with a TimeoutError when the gateway never sends headers, without retrying", async () => {
    const { provider, requests } = harness([(request) => rejectOnAbort(request.signal)], {
      timeoutMs: SHORT_TIMEOUT_MS,
    });

    const events = await collectOnFakeClock(provider, SHORT_TIMEOUT_MS * 2);

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(TimeoutError);
    expect(requests).toHaveLength(1);
  });

  it("ends with a TimeoutError when the gateway goes quiet after the headers", async () => {
    const { provider, requests } = harness(
      [
        (request) =>
          Promise.resolve(
            streamResponse({
              async *[Symbol.asyncIterator]() {
                yield encoder.encode(delta("par"));
                yield* neverEndingBody(request.signal);
              },
            }),
          ),
      ],
      { timeoutMs: SHORT_TIMEOUT_MS },
    );

    const events = await collectOnFakeClock(provider, SHORT_TIMEOUT_MS * 2);

    expect(textOf(events)).toBe("par");
    expect(errorOf(events)).toBeInstanceOf(TimeoutError);
    expect(terminalEvents(events)).toHaveLength(1);
    expect(requests).toHaveLength(1);
  });

  it("leaves no timer behind after a finished stream or an abandoned one", async () => {
    vi.useFakeTimers();
    const finished = harness([okStream(delta("a"), finish(), DONE)]);
    await collect(finished.provider);
    expect(vi.getTimerCount()).toBe(0);

    const abandoned = harness([okStream(delta("a"), delta("b"), finish(), DONE)]);
    const iterator = abandoned.provider.stream(PING);
    await iterator.next();
    await iterator.return(undefined);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("IbmGatewayProvider.stream: cancellation", () => {
  it("yields a single CancelledError event and sends nothing when already aborted", async () => {
    const { provider, requests, events: calls } = harness([okStream(delta("a"), finish(), DONE)]);

    const events = await collect(provider, AbortSignal.abort());

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(CancelledError);
    expect(requests).toHaveLength(0);
    expect(calls).toEqual([]);
  });

  it("ends with a CancelledError event right after an abort, with no delta after it", async () => {
    let closed = false;
    const controller = new AbortController();
    const { provider } = harness([
      () =>
        Promise.resolve(
          streamResponse(
            // This body keeps delivering after the abort, which a real one would not.
            bodyOf([delta("one"), delta("two"), delta("three"), finish(), DONE], () => {
              closed = true;
            }),
          ),
        ),
    ]);

    const seen: ModelStreamEvent[] = [];
    for await (const event of provider.stream(PING, { signal: controller.signal })) {
      seen.push(event);
      if (seen.length === 1) {
        controller.abort();
      }
    }

    expect(textOf(seen)).toBe("one");
    expect(errorOf(seen)).toBeInstanceOf(CancelledError);
    expect(terminalEvents(seen)).toHaveLength(1);
    expect(closed).toBe(true);
  });

  it("reports a CancelledError, not a timeout, when the abort cuts a pending read", async () => {
    const controller = new AbortController();
    const { provider } = harness([
      (request) =>
        Promise.resolve(
          streamResponse({
            async *[Symbol.asyncIterator]() {
              yield encoder.encode(delta("a"));
              yield* neverEndingBody(request.signal);
            },
          }),
        ),
    ]);

    const seen: ModelStreamEvent[] = [];
    for await (const event of provider.stream(PING, { signal: controller.signal })) {
      seen.push(event);
      controller.abort();
    }

    expect(errorOf(seen)).toBeInstanceOf(CancelledError);
    expect(terminalEvents(seen)).toHaveLength(1);
  });

  it("reports a CancelledError when the abort arrives while the open is pending", async () => {
    const controller = new AbortController();
    const { provider, requests } = harness([(request) => rejectOnAbort(request.signal)]);

    const pending = collect(provider, controller.signal);
    await vi.waitFor(() => {
      expect(requests).toHaveLength(1);
    });
    controller.abort();

    const events = await pending;
    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(CancelledError);
    expect(requests).toHaveLength(1);
  });
});

describe("IbmGatewayProvider.stream: call events and secrets", () => {
  it("reports one event per stream with status, latency and attempt", async () => {
    const { provider, events: calls } = harness([okStream(delta("a"), finish(), DONE)]);

    await collect(provider);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      providerId: "ibm-gateway",
      model: "claude-sonnet-5-5",
      status: 200,
      attempt: 1,
    });
    expect(calls[0]?.errorKind).toBeUndefined();
    expect(calls[0]?.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("reports the error kind of a failed stream", async () => {
    const { provider, events: calls } = harness([okStream(delta("a"))]);

    await collect(provider);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 200, errorKind: "malformed-response" });
  });

  it("still ends the stream normally when the log callback throws", async () => {
    const http: HttpClient = {
      post: () => Promise.reject(new Error("unused")),
      openStream: okStream(delta("a"), finish(), DONE),
    };
    const provider = new IbmGatewayProvider(config, {
      http,
      onCall: () => {
        throw new Error(`log sink down ${API_KEY}`);
      },
    });

    const events = await collect(provider);

    expect(textOf(events)).toBe("a");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("keeps secrets planted in a chunk out of events, errors and call events", async () => {
    const leakyChunk = `data: {"choices":[{"delta":{"content":"${CHUNK_CANARY} ${API_KEY}"\n\n`;
    const { provider, events: calls } = harness([okStream(leakyChunk)]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expectNoSecrets(events, calls);
  });

  it("keeps secrets planted in a schema-failing chunk out of the error", async () => {
    const leakyChunk = sseData(JSON.stringify({ choices: [{ [CHUNK_CANARY]: API_KEY }] }));
    const { provider, events: calls } = harness([okStream(leakyChunk)]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(MalformedResponseError);
    expectNoSecrets(events, calls);
  });

  it("keeps secrets planted in an error response header out of the error", async () => {
    const { provider, events: calls } = harness([
      failedOpen(503, { "x-upstream": `${CHUNK_CANARY} ${API_KEY}` }),
    ]);

    const events = await collect(provider);

    expect(errorOf(events)).toBeInstanceOf(UnavailableError);
    expectNoSecrets(events, calls);
  });
});

describe("IbmGatewayProvider.stream: nothing follows a terminal event", () => {
  /** A body that fails when closed after an abort, as a real one does, plus a flag for the close. */
  function strictHarness(parts: readonly string[], overrides: Partial<IbmGatewayConfig> = {}) {
    const state = { closed: false };
    const built = harness(
      [
        (request) =>
          Promise.resolve(
            streamResponse(
              strictCloseBody(parts, request.signal, () => {
                state.closed = true;
              }),
            ),
          ),
      ],
      overrides,
    );
    return { ...built, state };
  }

  const TEXT_THEN_DONE = [delta("hi"), finish(), DONE];

  it("closes the body and stops every timer before done is delivered", async () => {
    vi.useFakeTimers();
    const { provider, state } = strictHarness(TEXT_THEN_DONE);
    const iterator = provider.stream(PING);

    expect((await iterator.next()).value).toEqual({ type: "text-delta", text: "hi" });
    const done = await iterator.next();

    expect(done.value).toEqual({ type: "done", finishReason: "stop" });
    expect(state.closed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ends cleanly when the caller aborts between the done pull and the next pull", async () => {
    const controller = new AbortController();
    const { provider, events: calls } = strictHarness(TEXT_THEN_DONE);
    const iterator = provider.stream(PING, { signal: controller.signal });

    const seen: ModelStreamEvent[] = [];
    seen.push((await iterator.next()).value as ModelStreamEvent);
    seen.push((await iterator.next()).value as ModelStreamEvent);
    controller.abort();
    const after = await iterator.next();

    expect(seen.map((event) => event.type)).toEqual(["text-delta", "done"]);
    expect(after.done).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.errorKind).toBeUndefined();
  });

  it("ends cleanly when the consumer stays away for longer than the idle limit after done", async () => {
    vi.useFakeTimers();
    const { provider, events: calls } = strictHarness(TEXT_THEN_DONE, {
      timeoutMs: SHORT_TIMEOUT_MS,
    });
    const iterator = provider.stream(PING);
    await iterator.next();
    expect((await iterator.next()).value).toEqual({ type: "done", finishReason: "stop" });

    await vi.advanceTimersByTimeAsync(SHORT_TIMEOUT_MS * 5);
    const after = await iterator.next();

    expect(after.done).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.errorKind).toBeUndefined();
  });

  it("resolves return() after done with no event", async () => {
    const { provider, events: calls } = strictHarness(TEXT_THEN_DONE);
    const iterator = provider.stream(PING);
    await iterator.next();
    await iterator.next();

    const result = await iterator.return(undefined);

    expect(result).toEqual({ done: true, value: undefined });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.errorKind).toBeUndefined();
  });

  it("resolves return() with no error event after an abort between two pulls", async () => {
    const controller = new AbortController();
    const { provider } = strictHarness([delta("a"), delta("b"), finish(), DONE]);
    const iterator = provider.stream(PING, { signal: controller.signal });
    await iterator.next();
    controller.abort();

    const result = await iterator.return(undefined);

    expect(result).toEqual({ done: true, value: undefined });
  });

  it("resolves return() after an error event, with nothing more", async () => {
    const { provider } = harness([okStream(delta("a"))]);
    const iterator = provider.stream(PING);
    await iterator.next();
    const terminal = await iterator.next();
    expect(terminal.value).toMatchObject({ type: "error" });

    const result = await iterator.return(undefined);

    expect(result).toEqual({ done: true, value: undefined });
    expect((await iterator.next()).done).toBe(true);
  });

  it("records a failure to close the body after completion in the end event, and still sends done", async () => {
    const failingClose = bodyWithFailingClose(
      [delta("a") + finish() + DONE + delta("never read")],
      () => new HttpTransportError("close failed"),
    );
    const { provider, events: calls } = harness([
      () => Promise.resolve(streamResponse(failingClose)),
    ]);

    const events = await collect(provider);

    expect(events.map((event) => event.type)).toEqual(["text-delta", "done"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 200, cleanupFailed: true });
    expect(calls[0]?.errorKind).toBeUndefined();
  });
});

describe("IbmGatewayProvider.stream: a slow consumer", () => {
  const BODY = [delta("one"), delta("two"), finish(), DONE];

  it("gets the full text and done although it pauses longer than the idle limit between pulls", async () => {
    vi.useFakeTimers();
    const { provider } = harness(
      [(request) => Promise.resolve(streamResponse(abortAwareBody(BODY, request.signal)))],
      { timeoutMs: SHORT_TIMEOUT_MS },
    );
    const seen: ModelStreamEvent[] = [];

    for await (const event of provider.stream(PING)) {
      seen.push(event);
      await vi.advanceTimersByTimeAsync(SHORT_TIMEOUT_MS * 3);
    }

    expect(textOf(seen)).toBe("onetwo");
    expect(seen.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(terminalEvents(seen)).toHaveLength(1);
  });

  it("still lets the caller abort a paused stream", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    const { provider } = harness([okStream(...BODY)], { timeoutMs: SHORT_TIMEOUT_MS });
    const iterator = provider.stream(PING, { signal: controller.signal });
    await iterator.next();

    controller.abort();
    const next = await iterator.next();

    expect(next.value).toMatchObject({ type: "error" });
    expect(errorOf([next.value as ModelStreamEvent])).toBeInstanceOf(CancelledError);
  });

  it("still times out an upstream that goes quiet once the consumer asks for more", async () => {
    vi.useFakeTimers();
    const { provider } = harness(
      [
        (request) =>
          Promise.resolve(
            streamResponse({
              async *[Symbol.asyncIterator]() {
                yield encoder.encode(delta("par"));
                yield* neverEndingBody(request.signal);
              },
            }),
          ),
      ],
      { timeoutMs: SHORT_TIMEOUT_MS },
    );
    const iterator = provider.stream(PING);
    const first = await iterator.next();
    // The paused guard must not fire while the consumer holds the first event.
    await vi.advanceTimersByTimeAsync(SHORT_TIMEOUT_MS * 3);

    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(SHORT_TIMEOUT_MS);
    const second = await pending;

    expect(first.value).toEqual({ type: "text-delta", text: "par" });
    expect(errorOf([second.value as ModelStreamEvent])).toBeInstanceOf(TimeoutError);
    expect((await iterator.next()).done).toBe(true);
  });
});

describe("IbmGatewayProvider.stream: total duration limit", () => {
  const BEAT_MS = SHORT_TIMEOUT_MS - 1;
  const TOTAL_MS = SHORT_TIMEOUT_MS * 10;

  const keepAliveGateway = (overrides: Partial<IbmGatewayConfig>) =>
    harness(
      [(request) => Promise.resolve(streamResponse(keepAliveBody(request.signal, BEAT_MS)))],
      { timeoutMs: SHORT_TIMEOUT_MS, ...overrides },
    );

  it("ends a keep-alive-only stream with exactly one TimeoutError at the total limit", async () => {
    const { provider, events: calls } = keepAliveGateway({ maxStreamDurationMs: TOTAL_MS });

    const events = await collectOnFakeClock(provider, TOTAL_MS + SHORT_TIMEOUT_MS);

    expect(events).toHaveLength(1);
    expect(errorOf(events)).toBeInstanceOf(TimeoutError);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.errorKind).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps a stream alive up to the default limit of ten minutes", async () => {
    const { provider } = keepAliveGateway({});

    vi.useFakeTimers();
    const iterator = provider.stream(PING);
    const pending = iterator.next();
    await vi.advanceTimersByTimeAsync(9 * 60 * 1000);

    const settled = await Promise.race([pending.then(() => "ended"), Promise.resolve("running")]);
    expect(settled).toBe("running");

    await vi.advanceTimersByTimeAsync(60 * 1000 + SHORT_TIMEOUT_MS);
    expect((await pending).value).toMatchObject({ type: "error" });
  });

  it("does not affect a normal stream and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { provider } = harness([okStream(delta("a"), finish(), DONE)], {
      maxStreamDurationMs: TOTAL_MS,
    });

    const events = await collect(provider);

    expect(events.at(-1)?.type).toBe("done");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("IbmGatewayProvider.stream: call events of a failed open", () => {
  it("reports a rejected status once, with the failed attempt only", async () => {
    const { provider, events: calls } = harness([failedOpen(401)]);

    await collect(provider);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ attempt: 1, status: 401, errorKind: "auth" });
  });

  it("reports one event per attempt of an exhausted retry, and no extra end event", async () => {
    const { provider, events: calls } = harness([failedOpen(503)]);

    await collect(provider);

    expect(calls.map(({ attempt }) => attempt)).toEqual([1, 2, 3]);
    expect(calls.every(({ errorKind }) => errorKind === "unavailable")).toBe(true);
  });

  it("reports a wrong content type once", async () => {
    const { provider, events: calls } = harness([
      () =>
        Promise.resolve(
          streamResponse(bodyOf([]), { headers: { "content-type": "application/json" } }),
        ),
    ]);

    await collect(provider);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ status: 200, errorKind: "malformed-response" });
  });

  it("reports a started stream once per attempt plus its end after a recovered open", async () => {
    const { provider, events: calls } = harness([
      failedOpen(503),
      okStream(delta("a"), finish(), DONE),
    ]);

    await collect(provider);

    expect(calls.map(({ attempt, errorKind }) => ({ attempt, errorKind }))).toEqual([
      { attempt: 1, errorKind: "unavailable" },
      { attempt: 2, errorKind: undefined },
    ]);
  });
});
