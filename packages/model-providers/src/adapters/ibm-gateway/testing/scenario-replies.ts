import type { ScenarioReply } from "../../../testing/scenarios.js";
import { COST_HEADER_NAME } from "../response-mapper.js";
import { loadFixture } from "./load-fixture.js";
import type { MockReply } from "./mock-gateway-server.js";

const STATUS_UNAUTHORIZED = 401;
const STATUS_TOO_MANY_REQUESTS = 429;
const STATUS_OK = 200;
const STATUS_NOT_IMPLEMENTED = 501;
const MS_PER_SECOND = 1000;

const textFixture = loadFixture("openai-text");
const invalidKeyFixture = loadFixture("error-invalid-key");

/** An object body of a fixture. Fixtures are sanitized copies of real gateway answers (P1-03). */
function bodyOf(fixture: ReturnType<typeof loadFixture>): Record<string, unknown> {
  return fixture.response.body as Record<string, unknown>;
}

/**
 * Translates what a conformance scenario says the upstream answers into the IBM gateway's wire
 * reply (OpenAI chat-completions, ADR-0007).
 *
 * Streaming, tool-call, structured-output and image replies are not served: the adapter reports
 * those capabilities as off until P1-05 (streaming) and P1-06 (tools, structured output, images),
 * so the suite skips their cases and never sends a request that needs these replies.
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
      return { kind: "stall" };
    case "malformed":
      return { kind: "respond", status: STATUS_OK, text: "{ this is not json" };
    // The factory builds every scenario before the suite decides to skip it, so this must not throw.
    case "tool-calls":
      return {
        kind: "respond",
        status: STATUS_NOT_IMPLEMENTED,
        text: "mock gateway: tool-call replies are not served before P1-06",
      };
  }
}

function textReply(reply: Extract<ScenarioReply, { kind: "text" }>): MockReply {
  const body = bodyOf(textFixture);
  const [choice] = body["choices"] as Array<{ message: Record<string, unknown> }>;
  const usage = body["usage"] as Record<string, unknown>;

  return {
    kind: "respond",
    status: textFixture.response.status,
    // The cost header is dropped: a scenario that expects no cost must get none, so the
    // gateway's own header (present in the fixture) would otherwise add a costUsd.
    headers: withoutCostHeader(textFixture.response.headers ?? {}),
    json: {
      ...body,
      choices: [{ ...choice, message: { ...choice?.message, content: reply.text } }],
      usage: {
        ...usage,
        prompt_tokens: reply.usage.inputTokens,
        completion_tokens: reply.usage.outputTokens,
        total_tokens: reply.usage.inputTokens + reply.usage.outputTokens,
      },
    },
  };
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
