import { describe, expect, it } from "vitest";
import type { ToolCall, Usage } from "@anton/domain";
import { IbmGatewayProvider, createFetchHttpClient } from "@anton/model-providers";
import type { ModelProvider } from "@anton/model-providers";
import {
  createExecutorHarness,
  defineEchoTool,
} from "../tool-execution/testing/executor-harness.js";
import { createLoopHarness } from "../testing/loop-harness.js";
import type { ModelTurn, ModelTurnResult } from "./ports.js";

/**
 * The loop against the real gateway and the `test.echo` tool, billed to the key in the
 * environment. Run it with `pnpm test:live` and `ANTON_LIVE_TESTS=1` (docs/live-checks.md). It is
 * excluded from the default run and skips itself unless the flag is exactly "1". Never run in CI.
 *
 * The turn here uses `generate`, not `stream`: the streaming turn adapter lives in apps/server,
 * which this package may not import. The loop does not care how a turn gets its result.
 */
const LIVE_REQUESTED = process.env["ANTON_LIVE_TESTS"] === "1";
const ECHO_TOKEN = "anton-echo-7f3a9c";
const NO_RETRY = { maxRetries: 0, baseDelayMs: 0, maxDelayMs: 0, maxRetryAfterMs: 0 } as const;
const MAX_ROUNDS = 4;

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (value === undefined || value === "") {
    // Names the variable only, never a value.
    throw new Error(`ANTON_LIVE_TESTS=1 needs ${name} in the environment.`);
  }
  return value;
}

function createGatewayProvider(): ModelProvider {
  return new IbmGatewayProvider(
    {
      baseUrl: requiredEnv("IBM_GATEWAY_BASE_URL"),
      apiKey: requiredEnv("IBM_GATEWAY_API_KEY"),
      model: requiredEnv("IBM_GATEWAY_MODEL"),
      timeoutMs: 60_000,
      retry: NO_RETRY,
    },
    { http: createFetchHttpClient() },
  );
}

/** A non-streaming turn: one `generate` call mapped to the loop's result. */
function createGenerateTurn(provider: ModelProvider): ModelTurn {
  return {
    async run({ request, signal }): Promise<ModelTurnResult> {
      try {
        const response = await provider.generate(request, { signal });
        const text = response.message.content.map((part) => part.text).join("");
        const usage: Usage = response.usage;
        if (response.finishReason === "tool_calls") {
          const toolCalls: readonly ToolCall[] = response.message.toolCalls;
          return { kind: "tool_calls", text, toolCalls, usage };
        }
        return { kind: "answer", text, finishReason: response.finishReason, usage };
      } catch {
        return {
          kind: "failed",
          text: "",
          error: { code: "unavailable", message: "The live call failed.", retryable: false },
          producedOutput: false,
          usage: null,
        };
      }
    },
  };
}

describe.skipIf(!LIVE_REQUESTED)("runAgent against the real gateway", () => {
  it("calls test.echo and answers with the echoed token", async () => {
    const pipeline = createExecutorHarness({ tools: [defineEchoTool()] });
    const loop = createLoopHarness({
      turns: [],
      limits: { maxToolRounds: MAX_ROUNDS, maxWallClockMs: 120_000 },
      deps: {
        turn: createGenerateTurn(createGatewayProvider()),
        catalog: pipeline.registry,
        executor: pipeline.executor,
      },
      input: {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Call the test.echo tool with the text "${ECHO_TOKEN}", then tell me exactly what it returned.`,
              },
            ],
          },
        ],
      },
    });

    const outcome = await loop.run();

    expect(outcome.kind).toBe("completed");
    expect(pipeline.repository.rows.some((row) => row.status === "succeeded")).toBe(true);
    if (outcome.kind === "completed") {
      expect(outcome.text).toContain(ECHO_TOKEN);
    }
  });
});
