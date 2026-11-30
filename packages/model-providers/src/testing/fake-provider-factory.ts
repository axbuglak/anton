import { AuthError, RateLimitError } from "../contracts/index.js";
import { FakeProvider } from "../fake/fake-provider.js";
import type { FakeProviderOptions, FakeScript } from "../fake/fake-provider.js";
import type { ConformanceScenario, ProviderFactory, ScenarioReply } from "./scenarios.js";

const TEXT_CHUNK_COUNT = 2;

/** Translates what the simulated upstream says into the fake's own script format. */
export function scriptForReply(reply: ScenarioReply): FakeScript {
  switch (reply.kind) {
    case "text": {
      const chunkSize = Math.ceil(reply.text.length / TEXT_CHUNK_COUNT);
      const chunks = [reply.text.slice(0, chunkSize), reply.text.slice(chunkSize)].filter(
        (chunk) => chunk !== "",
      );
      return [
        ...chunks.map((text) => ({ type: "text-delta" as const, text })),
        { type: "usage", usage: reply.usage },
        { type: "done", finishReason: "stop" },
      ];
    }
    case "tool-calls":
      return [
        ...reply.toolCalls.flatMap((toolCall) => [
          {
            type: "tool-call-delta" as const,
            toolCallId: toolCall.id,
            name: toolCall.name,
            argumentsDelta: JSON.stringify(toolCall.arguments),
          },
          { type: "tool-call-complete" as const, toolCall },
        ]),
        { type: "usage", usage: reply.usage },
        { type: "done", finishReason: "tool_calls" },
      ];
    // The messages below are written here, not copied from the upstream body, so nothing leaks.
    case "auth-failure":
      return [{ type: "error", error: new AuthError("Authentication failed") }];
    case "rate-limit":
      return [
        {
          type: "error",
          error: new RateLimitError("The provider rate limit was reached", {
            retryAfterMs: reply.retryAfterMs,
          }),
        },
      ];
    case "stall":
      return [{ type: "stall" }];
    // No terminal event: the fake turns an unfinished script into a malformed-response error.
    case "malformed":
      return [{ type: "text-delta", text: "partial answ" }];
  }
}

/** Builds a `FakeProvider` scripted for a conformance scenario. */
export function createFakeProviderForScenario(
  scenario: ConformanceScenario,
  options: FakeProviderOptions = {},
): FakeProvider {
  const provider = new FakeProvider({
    ...options,
    ...(scenario.requestTimeoutMs === undefined
      ? {}
      : { requestTimeoutMs: scenario.requestTimeoutMs }),
  });
  for (const reply of scenario.replies) {
    provider.enqueue(scriptForReply(reply));
  }
  return provider;
}

/** A conformance factory for `FakeProvider`, with optional capability overrides. */
export function fakeProviderFactory(options: FakeProviderOptions = {}): ProviderFactory {
  return (scenario) => ({ provider: createFakeProviderForScenario(scenario, options) });
}
