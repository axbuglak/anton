import { assistantMessage } from "@anton/domain";
import type { Usage } from "@anton/domain";
import { MalformedResponseError } from "../../contracts/index.js";
import type { FinishReason, ModelResponse } from "../../contracts/index.js";
import { chatCompletionResponseSchema } from "./wire-schema.js";
import type { ZodError } from "zod";

/** The only response header that carries cost (ADR-0007). Cost is never estimated locally. */
export const COST_HEADER_NAME = "x-litellm-response-cost";

// `tool_calls` is a valid gateway value, but tool calling arrives in P1-06, so it is unexpected here.
// A Map, not an object: a reason such as "constructor" must not resolve through the prototype.
const TEXT_FINISH_REASONS: ReadonlyMap<string, FinishReason> = new Map([
  ["stop", "stop"],
  ["length", "length"],
]);
// Decimal, with an optional negative exponent because the gateway sends tiny costs as
// "7.999999999999999e-05" (ADR-0007). `Number()` alone would also accept "0x10" and "1e3".
const DECIMAL_COST_PATTERN = /^\d+(\.\d+)?(e-\d+)?$/i;

/**
 * Maps a gateway chat completion to the canonical response. Gateway bodies are untrusted input:
 * anything unexpected is a `MalformedResponseError` whose message never includes response content.
 */
export function fromChatCompletion(body: unknown, costHeader: string | null): ModelResponse {
  const parsed = chatCompletionResponseSchema.safeParse(body);
  if (!parsed.success) {
    throw new MalformedResponseError(
      `Gateway response failed validation at: ${describeIssuePaths(parsed.error)}`,
    );
  }

  const [choice] = parsed.data.choices;
  if (choice === undefined) {
    throw new MalformedResponseError("Gateway response has no choices");
  }
  if (choice.message.tool_calls !== undefined && choice.message.tool_calls !== null) {
    if (choice.message.tool_calls.length > 0) {
      throw new MalformedResponseError("Gateway response has tool calls that were not requested");
    }
  }

  const finishReason = TEXT_FINISH_REASONS.get(choice.finish_reason ?? "");
  if (finishReason === undefined) {
    throw new MalformedResponseError("Gateway response has an unsupported finish reason");
  }

  return {
    message: assistantMessage(choice.message.content ?? ""),
    finishReason,
    usage: buildUsage(
      parsed.data.usage.prompt_tokens,
      parsed.data.usage.completion_tokens,
      costHeader,
    ),
  };
}

function buildUsage(inputTokens: number, outputTokens: number, costHeader: string | null): Usage {
  const costUsd = parseCostUsd(costHeader);
  return costUsd === undefined
    ? { inputTokens, outputTokens }
    : { inputTokens, outputTokens, costUsd };
}

/** Keeps the gateway's own figure only when it is a plain finite, non-negative decimal. */
export function parseCostUsd(costHeader: string | null): number | undefined {
  const trimmed = costHeader?.trim();
  if (trimmed === undefined || !DECIMAL_COST_PATTERN.test(trimmed)) {
    return undefined;
  }
  const cost = Number(trimmed);
  return Number.isFinite(cost) ? cost : undefined;
}

/** Paths only. Zod messages can quote received values, which are untrusted and may be secret. */
function describeIssuePaths(error: ZodError): string {
  const paths = error.issues.map((issue) => issue.path.map(String).join(".") || "(root)");
  return [...new Set(paths)].join(", ");
}
