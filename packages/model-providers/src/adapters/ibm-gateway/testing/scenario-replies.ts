import type { ToolCall, Usage } from "@anton/domain";
import type { ScenarioReply } from "../../../testing/scenarios.js";
import { COST_HEADER_NAME } from "../response-mapper.js";
import { loadFixture, loadSseFixtureChunks } from "./load-fixture.js";
import type { MockReply, StreamStep } from "./mock-gateway-server.js";
import { encodeToolName } from "./wire-tool-names.js";

const STATUS_UNAUTHORIZED = 401;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_OK = 200;
const MS_PER_SECOND = 1000;

/** How many `delta` chunks a streamed text is cut into, to exercise reassembly. */
const STREAM_TEXT_CHUNKS = 3;
/** How many fragments the JSON arguments of one streamed tool call are cut into. */
const STREAM_ARGUMENT_FRAGMENTS = 3;
const TRUNCATED_LINE_CHARS = 40;
const SSE_EVENT_END = "\n\n";
const TOOL_CALLS_FINISH_REASON = "tool_calls";
const SSE_DONE_EVENT = `data: [DONE]${SSE_EVENT_END}`;

const textFixture = loadFixture("openai-text");
const parallelToolsFixture = loadFixture("openai-parallel-tools");
const { startChunk, finishChunk } = streamFixtureChunks();
const invalidKeyFixture = loadFixture("error-invalid-key");

/** The first (text) and last (finish) chunk of the captured stream, the shapes every reply reuses. */
function streamFixtureChunks(): {
  startChunk: Record<string, unknown>;
  finishChunk: Record<string, unknown>;
} {
  const chunks = loadSseFixtureChunks("openai-stream");
  const startChunk = chunks[0];
  const finishChunk = chunks[chunks.length - 1];
  if (startChunk === undefined || finishChunk === undefined) {
    throw new Error("Fixture openai-stream has no data chunks");
  }
  return { startChunk, finishChunk };
}

/** An object body of a fixture. Fixtures are sanitized copies of real gateway answers (P1-03). */
function bodyOf(fixture: ReturnType<typeof loadFixture>): Record<string, unknown> {
  return fixture.response.body as Record<string, unknown>;
}

type TextReply = Extract<ScenarioReply, { kind: "text" }>;
type ToolCallsReply = Extract<ScenarioReply, { kind: "tool-calls" }>;

/**
 * Translates what a conformance scenario says the upstream answers into the IBM gateway's wire
 * reply (OpenAI chat-completions, ADR-0007). A reply that a case runs in both modes is `by-mode`:
 * the same scenario then answers a generate request with JSON and a stream request with SSE.
 *
 * Structured output needs no reply of its own: the gateway answers it with JSON text, which is a
 * `text` reply. The image case sends a `text` reply too, but the adapter does not declare image
 * input, so the suite skips that case.
 */
export function wireReplyFor(reply: ScenarioReply): MockReply {
  switch (reply.kind) {
    case "text":
      return textReply(reply);
    case "auth-failure":
      return authFailureReply(reply.upstreamBody);
    case "rate-limit":
      return rateLimitReply(reply.retryAfterMs, reply.upstreamBody);
    case "stall":
      // Generate never sees headers. A stream gets its headers and then goes quiet.
      return { kind: "by-mode", complete: { kind: "stall" }, stream: streamOf([{ stall: true }]) };
    case "malformed":
      return malformedReply();
    case "tool-calls":
      return toolCallsReply(reply);
  }
}

function textReply(reply: TextReply): MockReply {
  return {
    kind: "by-mode",
    complete: completionReply(reply),
    stream: streamOf(textStreamSteps(reply.text)),
  };
}

function completionReply(reply: TextReply): MockReply {
  const body = bodyOf(textFixture);
  const [choice] = body["choices"] as Array<{ message: Record<string, unknown> }>;

  return {
    kind: "respond",
    status: textFixture.response.status,
    // The cost header is dropped: a scenario that expects no cost must get none, so the
    // gateway's own header (present in the fixture) would otherwise add a costUsd.
    headers: withoutCostHeader(textFixture.response.headers ?? {}),
    json: {
      ...body,
      choices: [{ ...choice, message: { ...choice?.message, content: reply.text } }],
      usage: wireUsage(body, reply.usage),
    },
  };
}

/** The fixture's usage object with the scenario's token counts, so the extra keys stay realistic. */
function wireUsage(body: Record<string, unknown>, usage: Usage): Record<string, unknown> {
  return {
    ...(body["usage"] as Record<string, unknown>),
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
  };
}

/**
 * The shape of the captured parallel-tools answer (empty content, `tool_calls` with an extra
 * `index` key, JSON-string arguments, finish reason `tool_calls`), built from the scenario's calls.
 * Tool names are sent the way the gateway echoes them, encoded. The cost header is dropped like in
 * the text reply.
 */
function toolCallsReply(reply: ToolCallsReply): MockReply {
  return {
    kind: "by-mode",
    complete: toolCallsCompletionReply(reply),
    stream: streamOf(toolCallsStreamSteps(reply.toolCalls)),
  };
}

function toolCallsCompletionReply(reply: ToolCallsReply): MockReply {
  const body = bodyOf(parallelToolsFixture);
  const [choice] = body["choices"] as Array<{ message: Record<string, unknown> }>;

  return {
    kind: "respond",
    status: parallelToolsFixture.response.status,
    headers: withoutCostHeader(parallelToolsFixture.response.headers ?? {}),
    json: {
      ...body,
      choices: [
        {
          ...choice,
          finish_reason: TOOL_CALLS_FINISH_REASON,
          message: {
            ...choice?.message,
            content: "",
            tool_calls: reply.toolCalls.map((call, index) => ({
              index,
              function: {
                arguments: JSON.stringify(call.arguments),
                name: encodeToolName(call.name),
              },
              id: call.id,
              type: "function",
            })),
          },
        },
      ],
      usage: wireUsage(body, reply.usage),
    },
  };
}

/**
 * SYNTHETIC: the probe never captured a streamed tool call, so this follows the standard OpenAI
 * shape, not an observed gateway answer. Per call, a first chunk with id, name and empty arguments,
 * then the arguments in fragments that carry only the call's `index`, interleaved across parallel
 * calls, then a finish chunk and `[DONE]`. No usage chunk, like every observed stream (ADR-0007).
 * Revisit when a real streamed tool call is captured.
 */
function toolCallsStreamSteps(toolCalls: readonly ToolCall[]): StreamStep[] {
  const openings = toolCalls.map((call, index) =>
    toolCallChunk(index === 0 ? { role: "assistant", content: "" } : {}, {
      index,
      id: call.id,
      type: "function",
      function: { name: encodeToolName(call.name), arguments: "" },
    }),
  );
  const fragmentsPerCall = toolCalls.map((call) =>
    splitIntoParts(JSON.stringify(call.arguments), STREAM_ARGUMENT_FRAGMENTS),
  );
  const rounds = Math.max(0, ...fragmentsPerCall.map((fragments) => fragments.length));
  const fragmentChunks = Array.from({ length: rounds }, (_unused, round) =>
    fragmentsPerCall.flatMap((fragments, index) => {
      const fragment = fragments[round];
      return fragment === undefined
        ? []
        : [toolCallChunk({}, { index, function: { arguments: fragment } })];
    }),
  ).flat();

  return [...openings, ...fragmentChunks, withFinishReason(finishChunk, TOOL_CALLS_FINISH_REASON)]
    .map(sseEvent)
    .concat([{ write: SSE_DONE_EVENT }]);
}

function toolCallChunk(delta: Record<string, unknown>, toolCall: Record<string, unknown>) {
  return withDelta(startChunk, { ...delta, tool_calls: [toolCall] });
}

function withFinishReason(chunk: Record<string, unknown>, finishReason: string) {
  const [choice] = chunk["choices"] as Array<Record<string, unknown>>;
  return { ...chunk, choices: [{ ...choice, finish_reason: finishReason }] };
}

function streamOf(steps: readonly StreamStep[]): MockReply {
  return { kind: "stream", steps };
}

/**
 * Delta chunks, a finish chunk and `[DONE]`, shaped like the captured stream. No usage chunk: the
 * real gateway sends none unless asked (ADR-0007).
 */
function textStreamSteps(text: string): StreamStep[] {
  const deltaChunks = splitIntoParts(text, STREAM_TEXT_CHUNKS).map((part, index) =>
    withDelta(startChunk, index === 0 ? { content: part, role: "assistant" } : { content: part }),
  );
  return [...deltaChunks, finishChunk].map(sseEvent).concat([{ write: SSE_DONE_EVENT }]);
}

/** One valid delta, then a data line that is cut off mid-JSON, then the end of the stream. */
function malformedReply(): MockReply {
  const cutLine = `data: ${JSON.stringify(finishChunk).slice(0, TRUNCATED_LINE_CHARS)}`;
  return {
    kind: "by-mode",
    complete: { kind: "respond", status: STATUS_OK, text: "{ this is not json" },
    stream: streamOf([
      sseEvent(withDelta(startChunk, { content: "partial", role: "assistant" })),
      { write: cutLine + SSE_EVENT_END },
    ]),
  };
}

function withDelta(chunk: Record<string, unknown>, delta: Record<string, unknown>) {
  const [choice] = chunk["choices"] as Array<Record<string, unknown>>;
  return { ...chunk, choices: [{ ...choice, delta }] };
}

function sseEvent(chunk: unknown): StreamStep {
  return { write: `data: ${JSON.stringify(chunk)}${SSE_EVENT_END}` };
}

/** Cuts on code points, so a surrogate pair is never split. Never returns more than `count` parts. */
function splitIntoParts(text: string, count: number): string[] {
  const characters = Array.from(text);
  const size = Math.max(1, Math.ceil(characters.length / count));
  const parts: string[] = [];
  for (let start = 0; start < characters.length; start += size) {
    parts.push(characters.slice(start, start + size).join(""));
  }
  return parts;
}

function withoutCostHeader(headers: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name !== COST_HEADER_NAME));
}

/** The real 401 shape, with the planted secret where LiteLLM echoes the masked key. */
function authFailureReply(upstreamBody: string): MockReply {
  const body = bodyOf(invalidKeyFixture) as { error: Record<string, unknown> };
  return {
    kind: "respond",
    status: STATUS_UNAUTHORIZED,
    headers: invalidKeyFixture.response.headers ?? {},
    json: { error: { ...body.error, message: `Invalid key. Received=${upstreamBody}` } },
  };
}

/**
 * UNOBSERVED: the real gateway never returned a 429 during the P1-03 probe, so this shape is the
 * standard LiteLLM/OpenAI one (an `error` object with a message) plus the standard `retry-after`
 * header in delta-seconds. Revisit when a real 429 is captured.
 */
function rateLimitReply(retryAfterMs: number, upstreamBody: string): MockReply {
  return {
    kind: "respond",
    status: STATUS_TOO_MANY_REQUESTS,
    headers: { "retry-after": String(retryAfterMs / MS_PER_SECOND) },
    json: { error: { message: `Rate limit reached. ${upstreamBody}`, type: "rate_limit_error" } },
  };
}
