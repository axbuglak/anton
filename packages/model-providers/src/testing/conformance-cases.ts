import { toolResultMessage, userMessage } from "@anton/domain";
import type { ToolCall, Usage } from "@anton/domain";
import { inspect } from "node:util";
import { expect } from "vitest";
import {
  AuthError,
  CancelledError,
  MalformedResponseError,
  RateLimitError,
  TimeoutError,
  UnsupportedCapabilityError,
} from "../contracts/index.js";
import type {
  BooleanCapability,
  ModelCapabilities,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
  ToolDefinition,
} from "../contracts/index.js";
import { LEAK_CANARY } from "./scenarios.js";
import type { ConformanceScenario, RequestFacts, StreamUsagePolicy } from "./scenarios.js";

/** Reports the requests that reached the upstream. Throws when the provider cannot observe them. */
export type SentRequests = () => RequestFacts[];

/** Records that part of a case did not apply, so the report shows it instead of passing silently. */
export type SkipHalf = (reason: string) => void;

/** What the provider under test declares about itself, beyond its capabilities. */
export interface CaseOptions {
  readonly streamUsage: StreamUsagePolicy;
}

export interface ConformanceCase {
  readonly name: string;
  /** The capability the provider must declare, or the case is skipped with a printed reason. */
  readonly requires?: BooleanCapability;
  /** For a case that applies only to some capability sets. Returns the reason to skip, if any. */
  readonly skipWhen?: (capabilities: ModelCapabilities) => string | undefined;
  readonly scenario: ConformanceScenario;
  readonly verify: (
    provider: ModelProvider,
    capabilities: ModelCapabilities,
    sentRequests: SentRequests,
    skipHalf: SkipHalf,
    options: CaseOptions,
  ) => Promise<void>;
}

const STALL_TIMEOUT_MS = 50;
const CANCEL_AFTER_MS = 20;
const HANG_LIMIT_MS = 500;
const STREAM_HALF_SKIPPED =
  "streaming half skipped: provider does not declare the streaming capability";
// A whole number of seconds, because the standard Retry-After header cannot express less.
const RETRY_AFTER_MS = 2000;

const ANSWER_TEXT = "The answer is 42.";
const ANSWER_USAGE: Usage = { inputTokens: 11, outputTokens: 7 };
const STRUCTURED_TEXT = JSON.stringify({ city: "Berlin", population: 3_700_000 });

const SEARCH_TOOL: ToolDefinition = {
  name: "obsidian.search",
  description: "Search notes",
  inputSchema: { type: "object", properties: { query: { type: "string" } } },
};
const CLOCK_TOOL: ToolDefinition = {
  name: "clock.now",
  description: "Current time",
  inputSchema: { type: "object", properties: {} },
};

const SEARCH_CALL: ToolCall = {
  id: "call_search_1",
  name: SEARCH_TOOL.name,
  arguments: { query: "project plan" },
};
const CLOCK_CALL: ToolCall = { id: "call_clock_1", name: CLOCK_TOOL.name, arguments: {} };

const PLAIN_QUESTION = "What is the answer?";
const TOOL_QUESTION = "Find the project plan";
const IMAGE_QUESTION = "What is in this picture?";

const plainRequest: ModelRequest = { messages: [userMessage(PLAIN_QUESTION)] };

function abortSoon(controller: AbortController): NodeJS.Timeout {
  return setTimeout(() => {
    controller.abort();
  }, CANCEL_AFTER_MS);
}

/** Fails with `hangMessage` instead of hanging when a provider ignores cancellation or its timeout. */
async function stopsWithinLimit<T>(operation: Promise<T>, hangMessage: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const hung = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(hangMessage));
    }, HANG_LIMIT_MS);
  });
  try {
    return await Promise.race([operation, hung]);
  } finally {
    clearTimeout(timer);
  }
}

function hangedAfterCancellation(label: string): string {
  return `${label} did not stop after cancellation`;
}

/** The error a promise rejects with, or `undefined` if it resolved. */
function rejectionOf(operation: Promise<unknown>): Promise<unknown> {
  return operation.then(
    () => undefined,
    (error: unknown) => error,
  );
}

async function collect(events: AsyncIterable<ModelStreamEvent>): Promise<ModelStreamEvent[]> {
  const collected: ModelStreamEvent[] = [];
  for await (const event of events) {
    collected.push(event);
  }
  return collected;
}

/** The rule every stream must follow: exactly one terminal event, and it is the last one. */
function expectSingleTerminalEventLast(events: readonly ModelStreamEvent[]): ModelStreamEvent {
  const terminalIndexes = events.flatMap((event, index) =>
    event.type === "done" || event.type === "error" ? [index] : [],
  );
  expect(terminalIndexes, "a stream ends with exactly one done or error event").toEqual([
    events.length - 1,
  ]);
  return events[events.length - 1] as ModelStreamEvent;
}

function expectStreamFailure(events: readonly ModelStreamEvent[]) {
  const last = expectSingleTerminalEventLast(events);
  expect(last.type, "a failed stream must end with an error event, not stop silently").toBe(
    "error",
  );
  return last.type === "error" ? last.error : undefined;
}

/**
 * Whether a case's streaming half applies. A provider without streaming skips it with a reason
 * that reaches the report, because the half is not covered.
 */
function runsStreamHalf(capabilities: ModelCapabilities, skipHalf: SkipHalf): boolean {
  if (capabilities.streaming) {
    return true;
  }
  skipHalf(STREAM_HALF_SKIPPED);
  return false;
}

function textOf(events: readonly ModelStreamEvent[]): string {
  return events.map((event) => (event.type === "text-delta" ? event.text : "")).join("");
}

function expectNoLeak(error: Error): void {
  expect(error.message, "error messages must not repeat the upstream body").not.toContain(
    LEAK_CANARY,
  );
  // A log serializer prints `cause`, so the body must stay out of it too.
  expect(inspect(error.cause), "error causes must not repeat the upstream body").not.toContain(
    LEAK_CANARY,
  );
}

const basicText: ConformanceCase = {
  name: "basic text request",
  scenario: {
    replies: [{ kind: "text", text: ANSWER_TEXT, usage: ANSWER_USAGE }],
    expectRequest: (facts) => {
      expect(facts.userTexts, "the user's text must reach the upstream").toContain(PLAIN_QUESTION);
    },
  },
  async verify(provider) {
    const response = await provider.generate(plainRequest);

    expect(response.finishReason).toBe("stop");
    expect(response.message.role).toBe("assistant");
    expect(response.message.toolCalls).toEqual([]);
    expect(response.message.content).toEqual([{ type: "text", text: ANSWER_TEXT }]);
  },
};

const streamingText: ConformanceCase = {
  name: "streaming text",
  requires: "streaming",
  scenario: { replies: [{ kind: "text", text: ANSWER_TEXT, usage: ANSWER_USAGE }] },
  async verify(provider) {
    const events = await collect(provider.stream(plainRequest));

    expect(textOf(events)).toBe(ANSWER_TEXT);
    expect(expectSingleTerminalEventLast(events)).toEqual({ type: "done", finishReason: "stop" });
  },
};

const toolCallRoundTrip: ConformanceCase = {
  name: "tool call and tool result continuation",
  requires: "toolCalling",
  scenario: {
    replies: [
      { kind: "tool-calls", toolCalls: [SEARCH_CALL], usage: ANSWER_USAGE },
      { kind: "text", text: ANSWER_TEXT, usage: ANSWER_USAGE },
    ],
    expectRequest: (facts, index) => {
      expect(facts.toolNames, "tool definitions must be sent on every request").toEqual([
        SEARCH_TOOL.name,
      ]);
      expect(
        facts.toolResultIds,
        index === 0 ? "the first request has no tool result" : "the tool result must be sent back",
      ).toEqual(index === 0 ? [] : [SEARCH_CALL.id]);
    },
  },
  async verify(provider) {
    const firstRequest: ModelRequest = {
      messages: [userMessage(TOOL_QUESTION)],
      tools: [SEARCH_TOOL],
    };
    const first = await provider.generate(firstRequest);

    expect(first.finishReason).toBe("tool_calls");
    expect(first.message.toolCalls).toEqual([SEARCH_CALL]);

    const second = await provider.generate({
      ...firstRequest,
      messages: [
        ...firstRequest.messages,
        first.message,
        toolResultMessage(SEARCH_CALL.id, "Plan found in notes/plan.md"),
      ],
    });

    expect(second.finishReason).toBe("stop");
    expect(second.message.toolCalls).toEqual([]);
    expect(second.message.content).toEqual([{ type: "text", text: ANSWER_TEXT }]);
  },
};

const multipleToolCalls: ConformanceCase = {
  name: "multiple tool calls in one answer",
  requires: "parallelToolCalls",
  scenario: {
    replies: [{ kind: "tool-calls", toolCalls: [SEARCH_CALL, CLOCK_CALL], usage: ANSWER_USAGE }],
  },
  async verify(provider) {
    const request: ModelRequest = {
      messages: [userMessage("Search and tell me the time")],
      tools: [SEARCH_TOOL, CLOCK_TOOL],
    };

    const response = await provider.generate(request);

    expect(response.finishReason).toBe("tool_calls");
    expect(response.message.toolCalls).toEqual([SEARCH_CALL, CLOCK_CALL]);
    const ids = response.message.toolCalls.map((call) => call.id);
    expect(new Set(ids).size, "tool call IDs must be unique").toBe(ids.length);
  },
};

const structuredOutput: ConformanceCase = {
  name: "structured output",
  requires: "structuredOutput",
  scenario: {
    replies: [{ kind: "text", text: STRUCTURED_TEXT, usage: ANSWER_USAGE }],
    expectRequest: (facts) => {
      expect(facts.hasResponseSchema, "the response schema must reach the upstream").toBe(true);
    },
  },
  async verify(provider) {
    const response = await provider.generate({
      messages: [userMessage("Describe Berlin")],
      responseSchema: {
        type: "object",
        properties: { city: { type: "string" }, population: { type: "number" } },
        required: ["city", "population"],
      },
    });

    const text = response.message.content.map((part) => part.text).join("");
    expect(JSON.parse(text)).toEqual({ city: "Berlin", population: 3_700_000 });
  },
};

const imageInput: ConformanceCase = {
  name: "image input",
  requires: "imageInput",
  scenario: {
    replies: [{ kind: "text", text: "A cat on a sofa.", usage: ANSWER_USAGE }],
    expectRequest: (facts) => {
      expect(facts.imageCount, "the image must reach the upstream").toBe(1);
    },
  },
  async verify(provider) {
    const response = await provider.generate({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: IMAGE_QUESTION },
            { type: "image", reference: "img_01", mediaType: "image/png" },
          ],
        },
      ],
    });

    expect(response.message.content).toEqual([{ type: "text", text: "A cat on a sofa." }]);
  },
};

/** Offers the tools a scenario's calls need, so the request itself is valid for the capability. */
function toolRequest(question: string, tools: readonly ToolDefinition[]): ModelRequest {
  return { messages: [userMessage(question)], tools };
}

/** The tool-call events of a stream, in order, for the call with this ID. */
function eventsOfToolCall(events: readonly ModelStreamEvent[], toolCallId: string) {
  return events.filter(
    (event) =>
      (event.type === "tool-call-delta" && event.toolCallId === toolCallId) ||
      (event.type === "tool-call-complete" && event.toolCall.id === toolCallId),
  );
}

/** The fragments of one call joined in arrival order, parsed as the JSON object they must form. */
function reassembledArguments(events: readonly ModelStreamEvent[], toolCall: ToolCall): unknown {
  const joined = eventsOfToolCall(events, toolCall.id)
    .map((event) => (event.type === "tool-call-delta" ? event.argumentsDelta : ""))
    .join("");
  try {
    return JSON.parse(joined);
  } catch (cause) {
    throw new Error(
      `the argument fragments of ${toolCall.id} do not form JSON: ${JSON.stringify(joined)}`,
      { cause },
    );
  }
}

/** Checks one streamed tool-call answer against the calls its scenario scripted. */
function expectStreamedToolCalls(
  events: readonly ModelStreamEvent[],
  expectedCalls: readonly ToolCall[],
): void {
  for (const expected of expectedCalls) {
    expect(
      reassembledArguments(events, expected),
      `the fragments of ${expected.id} must add up to its arguments`,
    ).toEqual(expected.arguments);

    const completions = eventsOfToolCall(events, expected.id).filter(
      (event) => event.type === "tool-call-complete",
    );
    expect(completions, `${expected.id} must complete exactly once`).toEqual([
      { type: "tool-call-complete", toolCall: expected },
    ]);

    // A call is complete only after its last fragment, or a consumer would act on partial input.
    const callEvents = eventsOfToolCall(events, expected.id);
    expect(callEvents.at(-1)?.type, `${expected.id} must complete after its last fragment`).toBe(
      "tool-call-complete",
    );
  }
  const completed = events.filter((event) => event.type === "tool-call-complete");
  expect(completed, "no tool call may complete that the upstream did not send").toHaveLength(
    expectedCalls.length,
  );
  expect(expectSingleTerminalEventLast(events)).toEqual({
    type: "done",
    finishReason: "tool_calls",
  });
}

const STREAMED_SINGLE_CALL_REQUEST = toolRequest(TOOL_QUESTION, [SEARCH_TOOL]);
const STREAMED_PARALLEL_CALLS_REQUEST = toolRequest("Search and tell me the time", [
  SEARCH_TOOL,
  CLOCK_TOOL,
]);
const PARALLEL_HALF_SKIPPED =
  "parallel half skipped: provider does not declare the parallelToolCalls capability";

/**
 * Beyond the twelve cases of spec 5.8 (ADR-0006): the spec has no case for tool calls that arrive
 * as a stream, and that is where an adapter reassembles partial JSON. One request per half, so the
 * scenario holds two replies.
 */
const streamedToolCalls: ConformanceCase = {
  name: "streamed tool calls",
  requires: "toolCalling",
  skipWhen: (capabilities) =>
    capabilities.streaming ? undefined : "provider does not declare the streaming capability",
  scenario: {
    replies: [
      { kind: "tool-calls", toolCalls: [SEARCH_CALL], usage: ANSWER_USAGE },
      { kind: "tool-calls", toolCalls: [SEARCH_CALL, CLOCK_CALL], usage: ANSWER_USAGE },
    ],
    expectRequest: (facts, index) => {
      expect(facts.toolNames, "tool definitions must be sent on every request").toEqual(
        (index === 0 ? STREAMED_SINGLE_CALL_REQUEST : STREAMED_PARALLEL_CALLS_REQUEST).tools?.map(
          (tool) => tool.name,
        ),
      );
    },
  },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    expectStreamedToolCalls(await collect(provider.stream(STREAMED_SINGLE_CALL_REQUEST)), [
      SEARCH_CALL,
    ]);

    if (!capabilities.parallelToolCalls) {
      skipHalf(PARALLEL_HALF_SKIPPED);
      return;
    }
    expectStreamedToolCalls(await collect(provider.stream(STREAMED_PARALLEL_CALLS_REQUEST)), [
      SEARCH_CALL,
      CLOCK_CALL,
    ]);
  },
};

const timeoutHandling: ConformanceCase = {
  name: "timeout handling",
  // One stalled reply per half: the generate half and the stream half each send a request.
  scenario: {
    replies: [{ kind: "stall" }, { kind: "stall" }],
    requestTimeoutMs: STALL_TIMEOUT_MS,
  },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    const failure = await rejectionOf(provider.generate(plainRequest));

    expect(failure).toBeInstanceOf(TimeoutError);
    expect((failure as TimeoutError).retryable).toBe(true);

    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    // Bounded, so a stream that never gives up fails with a message instead of hanging the run.
    const events = await stopsWithinLimit(
      collect(provider.stream(plainRequest)),
      "a stalled stream did not end after the request timeout",
    );
    const streamError = expectStreamFailure(events);
    expect(streamError).toBeInstanceOf(TimeoutError);
    expect((streamError as TimeoutError).retryable).toBe(true);
  },
};

const rateLimitHandling: ConformanceCase = {
  name: "rate-limit handling",
  scenario: {
    replies: [
      { kind: "rate-limit", retryAfterMs: RETRY_AFTER_MS, upstreamBody: LEAK_CANARY },
      { kind: "rate-limit", retryAfterMs: RETRY_AFTER_MS, upstreamBody: LEAK_CANARY },
    ],
  },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    const failure = await rejectionOf(provider.generate(plainRequest));

    expect(failure).toBeInstanceOf(RateLimitError);
    const error = failure as RateLimitError;
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs, "the retry-after hint must be kept").toBe(RETRY_AFTER_MS);
    expectNoLeak(error);

    // Streaming has its own HTTP error path in an adapter, so it is checked separately.
    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    const streamError = expectStreamFailure(await collect(provider.stream(plainRequest)));
    expect(streamError).toBeInstanceOf(RateLimitError);
    expect((streamError as RateLimitError).retryAfterMs).toBe(RETRY_AFTER_MS);
    expectNoLeak(streamError as RateLimitError);
  },
};

const authFailure: ConformanceCase = {
  name: "authentication failure",
  scenario: {
    replies: [
      { kind: "auth-failure", upstreamBody: LEAK_CANARY },
      { kind: "auth-failure", upstreamBody: LEAK_CANARY },
    ],
  },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    const failure = await rejectionOf(provider.generate(plainRequest));

    expect(failure).toBeInstanceOf(AuthError);
    const error = failure as AuthError;
    expect(error.retryable).toBe(false);
    expectNoLeak(error);

    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    const streamError = expectStreamFailure(await collect(provider.stream(plainRequest)));
    expect(streamError).toBeInstanceOf(AuthError);
    expectNoLeak(streamError as AuthError);
  },
};

const usageNormalization: ConformanceCase = {
  name: "usage normalization",
  scenario: {
    replies: [
      { kind: "text", text: ANSWER_TEXT, usage: ANSWER_USAGE },
      { kind: "text", text: ANSWER_TEXT, usage: ANSWER_USAGE },
    ],
  },
  async verify(provider, capabilities, _sentRequests, skipHalf, { streamUsage }) {
    const response = await provider.generate(plainRequest);

    expect(response.usage).toEqual(ANSWER_USAGE);
    expect(
      response.usage.costUsd,
      "cost is reported by the provider or absent, never guessed",
    ).toBe(undefined);

    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    // A stream carries its usage unless the provider opted out (`streamUsage: "optional"`). What it
    // does report must be right either way, and cost is never guessed from a stream.
    const events = await collect(provider.stream(plainRequest));
    const usageEvents = events.flatMap((event) => (event.type === "usage" ? [event] : []));
    expect(usageEvents.length, "a stream carries at most one usage event").toBeLessThanOrEqual(1);
    if (streamUsage === "required") {
      expect(
        usageEvents,
        "a stream must carry its usage unless the provider opts out",
      ).toHaveLength(1);
    }
    for (const { usage } of usageEvents) {
      expect(usage.inputTokens, "stream usage must match the upstream").toBe(
        ANSWER_USAGE.inputTokens,
      );
      expect(usage.outputTokens, "stream usage must match the upstream").toBe(
        ANSWER_USAGE.outputTokens,
      );
      expect(usage.costUsd, "a stream never reports a cost").toBe(undefined);
    }
    expect(expectSingleTerminalEventLast(events)).toEqual({ type: "done", finishReason: "stop" });
  },
};

const cancellation: ConformanceCase = {
  name: "cancellation",
  requires: "cancellation",
  scenario: { replies: [{ kind: "stall" }, { kind: "stall" }, { kind: "stall" }] },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    const generateController = new AbortController();
    const generateTimer = abortSoon(generateController);
    const failure = await stopsWithinLimit(
      rejectionOf(provider.generate(plainRequest, { signal: generateController.signal })),
      hangedAfterCancellation("generate"),
    );
    clearTimeout(generateTimer);
    expect(failure).toBeInstanceOf(CancelledError);
    expect((failure as CancelledError).retryable).toBe(false);

    const refused = await stopsWithinLimit(
      rejectionOf(provider.generate(plainRequest, { signal: AbortSignal.abort() })),
      hangedAfterCancellation("generate with a cancelled signal"),
    );
    expect(refused, "an already cancelled request must not be sent").toBeInstanceOf(CancelledError);

    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    const streamController = new AbortController();
    const streamTimer = abortSoon(streamController);
    const events = await stopsWithinLimit(
      collect(provider.stream(plainRequest, { signal: streamController.signal })),
      hangedAfterCancellation("stream"),
    );
    clearTimeout(streamTimer);
    expect(expectStreamFailure(events)).toBeInstanceOf(CancelledError);
    expect(events.length, "nothing may follow the cancellation").toBe(1);
  },
};

const malformedResponse: ConformanceCase = {
  name: "malformed or truncated response",
  scenario: { replies: [{ kind: "malformed" }, { kind: "malformed" }] },
  async verify(provider, capabilities, _sentRequests, skipHalf) {
    const failure = await rejectionOf(provider.generate(plainRequest));
    expect(failure, "a broken response must fail, not return partial text").toBeInstanceOf(
      MalformedResponseError,
    );

    if (!runsStreamHalf(capabilities, skipHalf)) {
      return;
    }
    const events = await collect(provider.stream(plainRequest));
    expect(expectStreamFailure(events)).toBeInstanceOf(MalformedResponseError);
  },
};

/**
 * One request per capability, each needing only that capability. The provider must refuse it
 * before sending, so a flag set to false is never silently ignored or faked.
 */
const UNSUPPORTED_REQUESTS: ReadonlyArray<{
  readonly capability: BooleanCapability;
  readonly send: (provider: ModelProvider) => Promise<unknown>;
}> = [
  {
    capability: "streaming",
    send: (provider) => collect(provider.stream(plainRequest)),
  },
  {
    capability: "toolCalling",
    send: (provider) => provider.generate({ ...plainRequest, tools: [SEARCH_TOOL] }),
  },
  {
    capability: "structuredOutput",
    send: (provider) => provider.generate({ ...plainRequest, responseSchema: { type: "object" } }),
  },
  {
    capability: "imageInput",
    send: (provider) =>
      provider.generate({
        messages: [
          {
            role: "user",
            content: [{ type: "image", reference: "img_01", mediaType: "image/png" }],
          },
        ],
      }),
  },
];

const refusesUnsupportedRequests: ConformanceCase = {
  name: "refuses unsupported requests before sending",
  skipWhen(capabilities) {
    const allSupported = UNSUPPORTED_REQUESTS.every(({ capability }) => capabilities[capability]);
    return allSupported
      ? "provider declares every refusable capability, so nothing to refuse"
      : undefined;
  },
  // Replies exist only so a provider that wrongly sends gets an answer and fails on the checks below.
  scenario: {
    replies: UNSUPPORTED_REQUESTS.map(() => ({
      kind: "text" as const,
      text: ANSWER_TEXT,
      usage: ANSWER_USAGE,
    })),
  },
  async verify(provider, capabilities, sentRequests) {
    for (const { capability, send } of UNSUPPORTED_REQUESTS) {
      if (capabilities[capability]) {
        continue;
      }
      const sentBefore = sentRequests().length;
      const failure = await rejectionOf(Promise.resolve().then(() => send(provider)));

      expect(failure, `a request needing ${capability} must be refused`).toBeInstanceOf(
        UnsupportedCapabilityError,
      );
      expect((failure as UnsupportedCapabilityError).capability).toBe(capability);
      expect(sentRequests().length, `a ${capability} request must not be sent`).toBe(sentBefore);
    }
  },
};

/**
 * The twelve cases of spec §5.8 in the spec's order, then two extra cases (ADR-0006): the refusal
 * case and the streamed tool calls case.
 */
export const CONFORMANCE_CASES: readonly ConformanceCase[] = [
  basicText,
  streamingText,
  toolCallRoundTrip,
  multipleToolCalls,
  structuredOutput,
  imageInput,
  timeoutHandling,
  rateLimitHandling,
  authFailure,
  usageNormalization,
  cancellation,
  malformedResponse,
  refusesUnsupportedRequests,
  streamedToolCalls,
];
