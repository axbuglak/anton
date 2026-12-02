import { inspect } from "node:util";
import { assistantMessage, toolResultMessage, userMessage } from "@anton/domain";
import type { ToolCall } from "@anton/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AuthError,
  CancelledError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnavailableError,
} from "../../contracts/index.js";
import type { ModelRequest, ModelStreamEvent, ProviderError } from "../../contracts/index.js";
import { DEFAULT_RETRY_POLICY } from "./config.js";
import type { CallEvent } from "./ibm-gateway-provider.js";
import { TEST_API_KEY, startGatewayUnderTest } from "./testing/gateway-under-test.js";
import type { GatewayUnderTest, GatewayUnderTestOptions } from "./testing/gateway-under-test.js";
import { wireReplyFor } from "./testing/scenario-replies.js";
import type { MockReply } from "./testing/mock-gateway-server.js";

/** Real HTTP between the real provider and a local mock gateway, with retry timing faked. */

const CANARY = "sk-canary-4242-do-not-repeat";
const RETRY_AFTER_SECONDS = 3;
const TOO_LONG_RETRY_AFTER_SECONDS = DEFAULT_RETRY_POLICY.maxRetryAfterMs / 1000 + 1;
const MAX_RETRIES = DEFAULT_RETRY_POLICY.maxRetries;
const ATTEMPTS_WHEN_EXHAUSTED = MAX_RETRIES + 1;
const PING: ModelRequest = { messages: [userMessage("ping")] };

const okReply: MockReply = wireReplyFor({
  kind: "text",
  text: "pong",
  usage: { inputTokens: 5, outputTokens: 1 },
});

const failureBody = (status: number): MockReply => ({
  kind: "respond",
  status,
  json: { error: { message: `upstream echoed ${CANARY}` } },
});

const started: GatewayUnderTest[] = [];

afterEach(async () => {
  await Promise.all(started.splice(0).map(({ gateway }) => gateway.dispose()));
});

interface Harness extends GatewayUnderTest {
  readonly sleeps: number[];
  readonly events: CallEvent[];
}

/** Retry waits are recorded instead of slept, and jitter is fixed at zero. */
async function start(
  replies: readonly MockReply[],
  options: Omit<GatewayUnderTestOptions, "replies"> = {},
): Promise<Harness> {
  const sleeps: number[] = [];
  const events: CallEvent[] = [];
  const under = await startGatewayUnderTest({
    ...options,
    replies,
    dependencies: {
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
      random: () => 0,
      onCall: (event) => events.push(event),
      ...options.dependencies,
    },
  });
  started.push(under);
  return { ...under, sleeps, events };
}

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the promise to reject");
}

/** Everything a failure exposes: message, stack, cause chain and own properties. */
function dump(value: unknown): string {
  return inspect(value, { depth: null, showHidden: true });
}

describe("IbmGatewayProvider over HTTP: retry", () => {
  it("recovers from a 429 and waits at least the Retry-After", async () => {
    const harness = await start([
      {
        kind: "respond",
        status: 429,
        headers: { "retry-after": String(RETRY_AFTER_SECONDS) },
        json: {},
      },
      okReply,
    ]);

    const response = await harness.provider.generate(PING);

    expect(response.message.content).toEqual([{ type: "text", text: "pong" }]);
    expect(harness.gateway.requests).toHaveLength(2);
    expect(harness.sleeps).toEqual([RETRY_AFTER_SECONDS * 1000]);
  });

  it("recovers from a 503", async () => {
    const harness = await start([failureBody(503), okReply]);

    const response = await harness.provider.generate(PING);

    expect(response.finishReason).toBe("stop");
    expect(harness.gateway.requests).toHaveLength(2);
    expect(harness.sleeps).toHaveLength(1);
  });

  it("throws UnavailableError after exactly maxRetries + 1 requests of a persistent 503", async () => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED + 2 }, () => failureBody(503)),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    expect(harness.gateway.requests).toHaveLength(ATTEMPTS_WHEN_EXHAUSTED);
    expect(harness.sleeps).toHaveLength(MAX_RETRIES);
  });

  it("does not retry a 401", async () => {
    const harness = await start([failureBody(401), okReply]);

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(AuthError);
    expect(harness.gateway.requests).toHaveLength(1);
    expect(harness.sleeps).toEqual([]);
  });

  it("does not wait out a Retry-After above the configured limit", async () => {
    const harness = await start([
      {
        kind: "respond",
        status: 429,
        headers: { "retry-after": String(TOO_LONG_RETRY_AFTER_SECONDS) },
        json: {},
      },
    ]);

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(RateLimitError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("reports a connection reset in the middle of the body as unavailable", async () => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED }, () => ({ kind: "reset-mid-body" as const })),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(UnavailableError);
    // A reset is transient, so it is retried like a 503 before the error surfaces.
    expect(harness.gateway.requests).toHaveLength(ATTEMPTS_WHEN_EXHAUSTED);
  });
});

describe("IbmGatewayProvider over HTTP: request", () => {
  it("sends the bearer key and JSON body to /v1/chat/completions", async () => {
    const harness = await start([okReply]);

    await harness.provider.generate(PING);

    const [request] = harness.gateway.requests;
    expect(request?.method).toBe("POST");
    expect(request?.path).toBe("/v1/chat/completions");
    expect(request?.headers.authorization).toBe(`Bearer ${TEST_API_KEY}`);
    expect(request?.headers["content-type"]).toBe("application/json");
  });

  it("is refused by the mock when the key is wrong, which proves the header is checked", async () => {
    const harness = await start([okReply], { config: { apiKey: "sk-test-wrong-key" } });

    const failure = await failureOf(harness.provider.generate(PING));

    expect(failure).toBeInstanceOf(AuthError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("handles trailing slashes on the base URL", async () => {
    const harness = await start([okReply], { baseUrlSuffix: "//" });

    await harness.provider.generate(PING);

    expect(harness.gateway.requests[0]?.path).toBe("/v1/chat/completions");
  });
});

describe("IbmGatewayProvider over HTTP: secrets", () => {
  it.each([
    ["400", 400],
    ["401", 401],
    ["429", 429],
    ["503", 503],
  ])("keeps a secret in a %s body out of the error and the call events", async (_label, status) => {
    const harness = await start(
      Array.from({ length: ATTEMPTS_WHEN_EXHAUSTED }, () => failureBody(status)),
    );

    const failure = await failureOf(harness.provider.generate(PING));

    const exposed = `${dump(failure)}${dump(harness.events)}${JSON.stringify(harness.events)}`;
    expect(exposed).not.toContain(CANARY);
    expect(exposed).not.toContain(TEST_API_KEY);
    expect(harness.events.length).toBeGreaterThan(0);
  });
});

// --- streaming ----------------------------------------------------------------------------------

const SHORT_TIMEOUT_MS = 150;
const SSE_END = "\n\n";
const DONE_EVENT = `data: [DONE]${SSE_END}`;

const sseDelta = (text: string): string =>
  `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: null }] })}${SSE_END}`;
const sseFinish = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}${SSE_END}`;

const streamReply = (
  ...steps: Array<{ write: string } | { wait: number } | { stall: true } | { disconnect: true }>
): MockReply => ({
  kind: "stream",
  steps,
});

const pongStream: MockReply = wireReplyFor({
  kind: "text",
  text: "pong",
  usage: { inputTokens: 5, outputTokens: 1 },
});

async function collect(harness: Harness, signal?: AbortSignal): Promise<ModelStreamEvent[]> {
  const events: ModelStreamEvent[] = [];
  for await (const event of harness.provider.stream(PING, signal === undefined ? {} : { signal })) {
    events.push(event);
  }
  return events;
}

function textOf(events: readonly ModelStreamEvent[]): string {
  return events.flatMap((event) => (event.type === "text-delta" ? [event.text] : [])).join("");
}

function terminalCount(events: readonly ModelStreamEvent[]): number {
  return events.filter((event) => event.type === "done" || event.type === "error").length;
}

function terminalError(events: readonly ModelStreamEvent[]): ProviderError {
  const last = events.at(-1);
  if (last?.type !== "error") {
    throw new Error(`expected a terminal error event, got ${String(last?.type)}`);
  }
  return last.error;
}

describe("IbmGatewayProvider over HTTP: streaming", () => {
  it("streams the same text that generate returns for the same prompt", async () => {
    const harness = await start([pongStream, pongStream]);

    const generated = await harness.provider.generate(PING);
    const events = await collect(harness);

    expect(generated.message.content).toEqual([{ type: "text", text: "pong" }]);
    expect(textOf(events)).toBe("pong");
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(terminalCount(events)).toBe(1);
    expect(harness.gateway.requests[1]?.body).toMatchObject({ stream: true });
    expect(harness.gateway.requests[0]?.body).not.toHaveProperty("stream");
  });

  it("recovers from a 429 before the stream and then streams", async () => {
    const harness = await start([
      { kind: "respond", status: 429, headers: { "retry-after": "2" }, json: {} },
      pongStream,
    ]);

    const events = await collect(harness);

    expect(textOf(events)).toBe("pong");
    expect(harness.gateway.requests).toHaveLength(2);
    expect(harness.sleeps).toEqual([2_000]);
  });

  it("ends with an AuthError event on a 401, without retrying", async () => {
    const harness = await start([failureBody(401), pongStream]);

    const events = await collect(harness);

    expect(events).toHaveLength(1);
    expect(terminalError(events)).toBeInstanceOf(AuthError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("rejects a 200 JSON answer to a stream request as malformed", async () => {
    const harness = await start([{ kind: "respond", status: 200, json: { choices: [] } }]);

    const events = await collect(harness);

    expect(terminalError(events)).toBeInstanceOf(MalformedResponseError);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("reports a reset mid-stream as unavailable, without a retry", async () => {
    const harness = await start([
      streamReply({ write: sseDelta("par") }, { disconnect: true }),
      pongStream,
    ]);

    const events = await collect(harness);

    expect(textOf(events)).toBe("par");
    expect(terminalError(events)).toBeInstanceOf(UnavailableError);
    expect(terminalCount(events)).toBe(1);
    expect(harness.gateway.requests).toHaveLength(1);
  });

  it("reports a cut JSON chunk as malformed", async () => {
    const harness = await start([
      streamReply({ write: sseDelta("a") }, { write: 'data: {"choices":[{"del' + SSE_END }),
    ]);

    const events = await collect(harness);

    expect(terminalError(events)).toBeInstanceOf(MalformedResponseError);
    expect(terminalCount(events)).toBe(1);
  });

  it("reports an end of stream without [DONE] as malformed", async () => {
    const harness = await start([streamReply({ write: sseDelta("a") }, { write: sseFinish })]);

    const events = await collect(harness);

    expect(textOf(events)).toBe("a");
    expect(terminalError(events)).toBeInstanceOf(MalformedResponseError);
  });

  it("times out when the gateway never answers, and does not retry", async () => {
    const harness = await start([{ kind: "stall" }, pongStream], {
      config: { timeoutMs: SHORT_TIMEOUT_MS },
    });

    const events = await collect(harness);

    expect(events).toHaveLength(1);
    expect(terminalError(events)).toBeInstanceOf(TimeoutError);
    expect(harness.gateway.requests).toHaveLength(1);
    await harness.gateway.waitForClosedRequests(1);
  });

  it("times out when the stream goes quiet after the headers, and closes the socket", async () => {
    const harness = await start([streamReply({ write: sseDelta("par") }, { stall: true })], {
      config: { timeoutMs: SHORT_TIMEOUT_MS },
    });

    const events = await collect(harness);

    expect(textOf(events)).toBe("par");
    expect(terminalError(events)).toBeInstanceOf(TimeoutError);
    expect(terminalCount(events)).toBe(1);
    await harness.gateway.waitForClosedRequests(1);
  });

  it("stays alive while chunks keep arriving, even when the answer outlasts the timeout", async () => {
    const pace = SHORT_TIMEOUT_MS / 2;
    const harness = await start(
      [
        streamReply(
          { write: sseDelta("a") },
          { wait: pace },
          { write: sseDelta("b") },
          { wait: pace },
          { write: sseDelta("c") },
          { wait: pace },
          { write: sseDelta("d") },
          { write: sseFinish },
          { write: DONE_EVENT },
        ),
      ],
      { config: { timeoutMs: SHORT_TIMEOUT_MS } },
    );

    const events = await collect(harness);

    expect(textOf(events)).toBe("abcd");
    expect(events.at(-1)?.type).toBe("done");
  });

  it("ends with exactly one done when the caller aborts between the done pull and the next pull", async () => {
    const harness = await start([pongStream]);
    const controller = new AbortController();
    const iterator = harness.provider.stream(PING, { signal: controller.signal });

    const seen: ModelStreamEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
      seen.push(next.value);
      if (next.value.type === "done") {
        controller.abort();
      }
    }

    expect(seen.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(terminalCount(seen)).toBe(1);
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]?.errorKind).toBeUndefined();
  });

  it("ends with exactly one done when the consumer pauses longer than the timeout after done", async () => {
    const harness = await start([pongStream], { config: { timeoutMs: SHORT_TIMEOUT_MS } });
    const iterator = harness.provider.stream(PING);

    const seen: ModelStreamEvent[] = [];
    for (let next = await iterator.next(); next.done !== true; next = await iterator.next()) {
      seen.push(next.value);
      // A pause after every event, longer than the idle limit.
      await new Promise((resolve) => setTimeout(resolve, SHORT_TIMEOUT_MS * 2));
    }

    expect(textOf(seen)).toBe("pong");
    expect(seen.at(-1)).toEqual({ type: "done", finishReason: "stop" });
    expect(terminalCount(seen)).toBe(1);
    expect(harness.events[0]?.errorKind).toBeUndefined();
  });

  it("sends nothing when the signal is already aborted", async () => {
    const harness = await start([pongStream]);

    const events = await collect(harness, AbortSignal.abort());

    expect(events).toHaveLength(1);
    expect(terminalError(events)).toBeInstanceOf(CancelledError);
    expect(harness.gateway.requests).toHaveLength(0);
  });

  it("aborts mid-stream: last event is a CancelledError, nothing follows, the socket closes", async () => {
    const harness = await start([
      streamReply({ write: sseDelta("one") }, { write: sseDelta("two") }, { stall: true }),
    ]);
    const controller = new AbortController();

    const seen: ModelStreamEvent[] = [];
    for await (const event of harness.provider.stream(PING, { signal: controller.signal })) {
      seen.push(event);
      if (event.type === "text-delta") {
        controller.abort();
      }
    }

    expect(terminalError(seen)).toBeInstanceOf(CancelledError);
    expect(terminalCount(seen)).toBe(1);
    expect(textOf(seen)).toBe("one");
    await harness.gateway.waitForClosedRequests(1);
    expect(harness.gateway.closedRequestCount()).toBe(1);
  });

  it("aborts while waiting for the headers", async () => {
    const harness = await start([{ kind: "stall" }]);
    const controller = new AbortController();

    const pending = collect(harness, controller.signal);
    await vi.waitFor(() => {
      expect(harness.gateway.requests).toHaveLength(1);
    });
    controller.abort();

    const events = await pending;
    expect(terminalError(events)).toBeInstanceOf(CancelledError);
    await harness.gateway.waitForClosedRequests(1);
  });

  it("keeps secrets planted in an error body and in a stream chunk out of everything", async () => {
    const leakyChunk = `data: {"choices":[{"delta":{"content":"${CANARY} ${TEST_API_KEY}"${SSE_END}`;
    const failing = await start([failureBody(401)]);
    const leaking = await start([streamReply({ write: leakyChunk })]);

    const failedEvents = await collect(failing);
    const leakedEvents = await collect(leaking);

    for (const [events, harness] of [
      [failedEvents, failing],
      [leakedEvents, leaking],
    ] as const) {
      const exposed = `${dump(events)}${JSON.stringify(events)}${dump(harness.events)}${JSON.stringify(harness.events)}`;
      expect(exposed).not.toContain(CANARY);
      expect(exposed).not.toContain(TEST_API_KEY);
      expect(harness.events.length).toBeGreaterThan(0);
    }
    expect(terminalError(leakedEvents)).toBeInstanceOf(MalformedResponseError);
  });
});

// --- tool calls ---------------------------------------------------------------------------------

const SEARCH_TOOL = {
  name: "obsidian.search",
  description: "Search the vault",
  inputSchema: { type: "object" },
};
const CLOCK_TOOL = { name: "clock.now", description: "Current time", inputSchema: {} };
const TOOL_REQUEST: ModelRequest = { ...PING, tools: [SEARCH_TOOL, CLOCK_TOOL] };
const SEARCH_CALL: ToolCall = { id: "call_1", name: "obsidian.search", arguments: { query: "a" } };
const CLOCK_CALL: ToolCall = { id: "call_2", name: "clock.now", arguments: {} };
/** `by-mode`: the mock answers generate with JSON and stream with a SYNTHETIC SSE (see its docs). */
const toolCallsReply: MockReply = wireReplyFor({
  kind: "tool-calls",
  toolCalls: [SEARCH_CALL, CLOCK_CALL],
  usage: { inputTokens: 30, outputTokens: 9 },
});

describe("IbmGatewayProvider over HTTP: tool calls", () => {
  it("returns parallel tool calls with decoded names from a real response", async () => {
    const harness = await start([toolCallsReply]);

    const response = await harness.provider.generate(TOOL_REQUEST);

    expect(response.finishReason).toBe("tool_calls");
    expect(response.message).toEqual(assistantMessage("", [SEARCH_CALL, CLOCK_CALL]));
    const sent = harness.gateway.requests[0]?.body as {
      tools: Array<{ function: { name: string } }>;
    };
    expect(sent.tools.map((tool) => tool.function.name)).toEqual([
      "obsidian__search",
      "clock__now",
    ]);
  });

  it("continues the round trip with the tool result on the next request", async () => {
    const harness = await start([toolCallsReply, okReply]);
    const first = await harness.provider.generate(TOOL_REQUEST);

    await harness.provider.generate({
      ...TOOL_REQUEST,
      messages: [
        ...TOOL_REQUEST.messages,
        first.message,
        toolResultMessage("call_1", "3 notes"),
        toolResultMessage("call_2", "clock unavailable", true),
      ],
    });

    const continuation = harness.gateway.requests[1]?.body as { messages: unknown[] };
    expect(continuation.messages.slice(-2)).toEqual([
      { role: "tool", tool_call_id: "call_1", content: "3 notes" },
      { role: "tool", tool_call_id: "call_2", content: "Error: clock unavailable" },
    ]);
  });

  it("streams parallel tool calls: deltas, completes, then one done with tool_calls", async () => {
    const harness = await start([toolCallsReply]);
    const events: ModelStreamEvent[] = [];

    for await (const event of harness.provider.stream(TOOL_REQUEST)) {
      events.push(event);
    }

    const completed = events.flatMap((event) =>
      event.type === "tool-call-complete" ? [event.toolCall] : [],
    );
    expect(completed).toEqual([SEARCH_CALL, CLOCK_CALL]);
    expect(events.some((event) => event.type === "tool-call-delta")).toBe(true);
    expect(events.at(-1)).toEqual({ type: "done", finishReason: "tool_calls" });
    expect(terminalCount(events)).toBe(1);
  });

  it("ends a stream with invalid tool arguments in a MalformedResponseError event", async () => {
    // Inline and SYNTHETIC: the standard OpenAI streamed tool-call shape, never captured live.
    const chunk = (fragment: Record<string, unknown>): string =>
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [fragment] }, finish_reason: null }] })}${SSE_END}`;
    const finishToolCalls = `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}${SSE_END}`;
    const harness = await start([
      streamReply(
        {
          write: chunk({
            index: 0,
            id: "call_1",
            type: "function",
            function: { name: "clock__now", arguments: "{broken" },
          }),
        },
        { write: finishToolCalls },
        { write: DONE_EVENT },
      ),
    ]);
    const events: ModelStreamEvent[] = [];

    for await (const event of harness.provider.stream(TOOL_REQUEST)) {
      events.push(event);
    }

    expect(terminalError(events)).toBeInstanceOf(MalformedResponseError);
    expect(terminalCount(events)).toBe(1);
  });
});
