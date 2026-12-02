import { toolResultMessage, userMessage } from "@anton/domain";
import type { JsonObject, ToolCall } from "@anton/domain";
import { AuthError, CancelledError } from "../contracts/index.js";
import type {
  ModelProvider,
  ModelRequest,
  ModelResponse,
  ModelStreamEvent,
  ToolDefinition,
} from "../contracts/index.js";
import { collect, matchesJsonSchema, textOf, textOfMessage } from "./conformance-helpers.js";
import {
  requireErrorOfType,
  requireNoSecret,
  requireRejection,
  requireStreamError,
  requireTerminalEventLast,
  requireThat,
  requireWellFormedStreamedCall,
} from "./live-assertions.js";
import { CLOCK_TOOL, ECHO_TOOL } from "./conformance-tools.js";
import type { LiveContext, LiveVerify } from "./scenarios.js";

/**
 * Live versions of the conformance cases. A real model's wording cannot be scripted, so every check
 * asserts a property (finish reason, shape, uniqueness, tokens above zero), never an exact value.
 * Failures come from `live-assertions.ts`: fixed texts with lengths, counts and kinds, never model
 * output, because a failed run may be pasted into a ticket.
 */

export const PLAIN_PROMPT = "Reply with one short sentence about the sea.";
const COUNTING_PROMPT = "Count from 1 to 100, one number per line.";
export const ECHO_PROMPT =
  'Call the demo.echo tool with the text "ping". Do not answer before calling it.';
const TWO_TOOLS_PROMPT =
  'Call both tools in the same step: demo.echo with the text "a" and clock.now. Do not answer yet.';
const FLAT_PROMPT = "Give the city name Berlin and its approximate population.";

/** A key no gateway knows. It is plain ASCII, so the adapter accepts it and only the gateway refuses. */
export const FAKE_API_KEY = "sk-live-check-fake-key-0000";

export const STREAMED_FIXTURE_MAYBE_WRONG =
  "synthetic streamed fixture may be wrong: capture the raw stream with the probe extras (docs/live-checks.md)";

const FLAT_SCHEMA: JsonObject = {
  type: "object",
  properties: { city: { type: "string" }, population: { type: "number" } },
  required: ["city", "population"],
  additionalProperties: false,
};

export function askRequest(prompt: string, tools?: readonly ToolDefinition[]): ModelRequest {
  return { messages: [userMessage(prompt)], ...(tools === undefined ? {} : { tools }) };
}

export function expectNonEmptyText(text: string, label: string): void {
  requireThat(text.trim().length > 0, `${label} must not be empty`);
}

/** The model's calls are untrusted: each must name an offered tool and fit that tool's schema. */
function expectValidToolCalls(calls: readonly ToolCall[], tools: readonly ToolDefinition[]): void {
  const ids = calls.map((call) => call.id);
  requireThat(
    ids.every((id) => id !== ""),
    "every tool call needs an ID",
  );
  requireThat(new Set(ids).size === ids.length, "tool call IDs must be unique");
  for (const [position, call] of calls.entries()) {
    const tool = tools.find((candidate) => candidate.name === call.name);
    requireThat(
      tool !== undefined,
      `tool call #${String(position + 1)} must name an offered tool, in its internal dotted form`,
    );
    requireThat(
      matchesJsonSchema(tool.inputSchema, call.arguments),
      `the arguments of tool call #${String(position + 1)} must fit the tool's schema`,
    );
  }
}

/** A tool result the model can finish the turn with. The echo tool returns its own input. */
function resultFor(call: ToolCall) {
  return toolResultMessage(call.id, JSON.stringify(call.arguments));
}

function expectToolTurn(response: ModelResponse, tools: readonly ToolDefinition[]): void {
  requireThat(response.finishReason === "tool_calls", "the model was told to call a tool");
  requireThat(response.message.toolCalls.length > 0, "a tool_calls answer carries calls");
  expectValidToolCalls(response.message.toolCalls, tools);
}

export const liveBasicText: LiveVerify = async (provider) => {
  const response = await provider.generate(askRequest(PLAIN_PROMPT));

  requireThat(response.finishReason === "stop", "the answer must end with finish reason stop");
  requireThat(response.message.toolCalls.length === 0, "a plain answer must carry no tool call");
  expectNonEmptyText(textOfMessage(response.message), "the answer");
};

export const liveStreamingText: LiveVerify = async (provider) => {
  const events = await collect(provider.stream(askRequest(PLAIN_PROMPT)));

  expectNonEmptyText(textOf(events), "the streamed answer");
  const terminal = requireTerminalEventLast(events);
  requireThat(
    terminal.type === "done" && terminal.finishReason === "stop",
    "the stream must end with done and finish reason stop",
  );
};

export const liveToolRoundTrip: LiveVerify = async (provider) => {
  const tools = [ECHO_TOOL];
  const firstRequest = askRequest(ECHO_PROMPT, tools);
  const first = await provider.generate(firstRequest);

  expectToolTurn(first, tools);

  const second = await provider.generate({
    ...firstRequest,
    messages: [...firstRequest.messages, first.message, ...first.message.toolCalls.map(resultFor)],
  });

  requireThat(second.finishReason === "stop", "after the tool result the model must answer");
  expectNonEmptyText(textOfMessage(second.message), "the answer after the tool result");
};

/**
 * Soft on the count: whether a model calls two tools in one step is its choice. A single call is
 * reported as a warning, because the adapter still handled it correctly.
 */
export const liveMultipleToolCalls: LiveVerify = async (provider, context) => {
  const tools = [ECHO_TOOL, CLOCK_TOOL];
  const response = await provider.generate(askRequest(TWO_TOOLS_PROMPT, tools));

  expectToolTurn(response, tools);
  if (response.message.toolCalls.length < tools.length) {
    await context.annotate(
      "the model called only one of the two tools: parallel calls were not exercised",
      "warning",
    );
  }
};

export const liveStreamedToolCalls: LiveVerify = async (provider) => {
  const tools = [ECHO_TOOL];
  const events = await collect(provider.stream(askRequest(ECHO_PROMPT, tools)));

  expectStreamedCallsParsed(events);
  const completed = events.flatMap((event) =>
    event.type === "tool-call-complete" ? [event.toolCall] : [],
  );
  requireThat(completed.length > 0, "a streamed tool_calls answer carries calls");
  expectValidToolCalls(completed, tools);
  for (const [position, call] of completed.entries()) {
    requireWellFormedStreamedCall(events, call, position + 1);
  }
  const terminal = requireTerminalEventLast(events);
  requireThat(
    terminal.type === "done" && terminal.finishReason === "tool_calls",
    "the stream must end with done and finish reason tool_calls",
  );
};

/**
 * Streamed tool calls were only ever tested against a synthetic fixture (ADR-0010), so a malformed
 * answer here more likely means the fixture is wrong than that the gateway is.
 */
function expectStreamedCallsParsed(events: readonly ModelStreamEvent[]): void {
  const last = events.at(-1);
  if (last?.type !== "error") {
    return;
  }
  if (last.error.kind === "malformed-response") {
    throw new Error(STREAMED_FIXTURE_MAYBE_WRONG);
  }
  throw new Error(`the streamed tool call answer ended with an error (kind: ${last.error.kind})`);
}

export const liveStructuredOutput: LiveVerify = async (provider) => {
  const response = await provider.generate({
    ...askRequest(FLAT_PROMPT),
    responseSchema: FLAT_SCHEMA,
  });

  expectAnswerFitsSchema(response, FLAT_SCHEMA);
};

export function expectAnswerFitsSchema(response: ModelResponse, schema: JsonObject): void {
  requireThat(response.finishReason === "stop", "a cut-off answer is not valid JSON");
  const text = textOfMessage(response.message);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // The message omits the text: the answer is model output and stays out of failure reports.
    throw new Error(`the structured answer is not JSON (${String(text.length)} characters)`);
  }
  requireThat(matchesJsonSchema(schema, parsed), "the answer must fit the requested schema");
}

export const liveUsage: LiveVerify = async (provider, context) => {
  const response = await provider.generate(askRequest(PLAIN_PROMPT));

  requireThat(response.usage.inputTokens > 0, "input tokens must be reported");
  requireThat(response.usage.outputTokens > 0, "output tokens must be reported");
  const { costUsd } = response.usage;
  if (costUsd !== undefined) {
    requireThat(
      Number.isFinite(costUsd) && costUsd >= 0,
      "a reported cost is a non-negative number",
    );
  }
  await context.annotate(`generate cost reported: ${costUsd === undefined ? "no" : "yes"}`);

  if (!context.capabilities.streaming) {
    return;
  }
  await verifyStreamUsage(provider, context);
};

/** Whether a stream carries usage is recorded, not asserted: ADR-0010 leaves `include_usage` open. */
async function verifyStreamUsage(provider: ModelProvider, context: LiveContext): Promise<void> {
  const events = await collect(provider.stream(askRequest(PLAIN_PROMPT)));
  const usages = events.flatMap((event) => (event.type === "usage" ? [event.usage] : []));

  requireThat(usages.length <= 1, "a stream carries at most one usage event");
  for (const usage of usages) {
    requireThat(usage.inputTokens > 0, "streamed input tokens must be reported");
    requireThat(usage.outputTokens > 0, "streamed output tokens must be reported");
  }
  requireThat(
    requireTerminalEventLast(events).type === "done",
    "the usage stream must end with done",
  );
  await context.annotate(`stream usage present: ${usages.length === 1 ? "yes" : "no"}`);
}

export const liveCancellation: LiveVerify = async (provider) => {
  const controller = new AbortController();
  const events: ModelStreamEvent[] = [];
  for await (const event of provider.stream(askRequest(COUNTING_PROMPT), {
    signal: controller.signal,
  })) {
    events.push(event);
    if (event.type === "text-delta") {
      controller.abort();
    }
  }

  requireThat(
    events.some((event) => event.type === "text-delta"),
    "the stream must produce text before it can be cancelled",
  );
  requireErrorOfType(
    requireStreamError(events),
    CancelledError,
    "a cancelled stream must end with a CancelledError",
  );
};

export const liveAuthFailure: LiveVerify = async (_provider, context) => {
  const provider = context.withApiKey(FAKE_API_KEY);
  const failure = await requireRejection(provider.generate(askRequest(PLAIN_PROMPT)));

  requireErrorOfType(failure, AuthError, "a refused key must fail generate with an AuthError");
  requireNoSecret(failure, FAKE_API_KEY);

  if (!context.capabilities.streaming) {
    return;
  }
  const streamError = requireStreamError(await collect(provider.stream(askRequest(PLAIN_PROMPT))));
  requireErrorOfType(
    streamError,
    AuthError,
    "a refused key must fail the stream with an AuthError",
  );
  requireNoSecret(streamError, FAKE_API_KEY);
};
