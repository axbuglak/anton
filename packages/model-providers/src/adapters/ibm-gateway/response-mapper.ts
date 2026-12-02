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
export const TEXT_FINISH_REASONS: ReadonlyMap<string, FinishReason> = new Map([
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

export const ISSUE_DESCRIPTION_MAX_PATHS = 5;
export const ISSUE_DESCRIPTION_MAX_CHARS = 200;
export const ISSUE_DESCRIPTION_TRUNCATION_MARKER = ", ...";

/**
 * Paths only, because Zod messages can quote received values, which are untrusted and may be
 * secret. The text is capped (a few unique paths, array indices collapsed, fixed length) because a
 * hostile body can break the schema in hundreds of thousands of places, and the message ends up in
 * errors and logs.
 */
export function describeIssuePaths(error: Pick<ZodError, "issues">): string {
  const paths = new Set<string>();
  let hasMore = false;
  for (const issue of error.issues) {
    paths.add(formatIssuePath(issue.path));
    if (paths.size > ISSUE_DESCRIPTION_MAX_PATHS) {
      hasMore = true;
      paths.delete([...paths].at(-1) ?? "");
      break;
    }
  }
  return capDescription([...paths].join(", "), hasMore);
}

/** `choices[].message.content`: an index says where in a list, which is noise and unbounded. */
function formatIssuePath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "(root)";
  }
  return path.reduce<string>((text, segment, position) => {
    if (typeof segment === "number") {
      return `${text}[]`;
    }
    return position === 0 ? String(segment) : `${text}.${String(segment)}`;
  }, "");
}

function capDescription(description: string, hasMore: boolean): string {
  const marker = ISSUE_DESCRIPTION_TRUNCATION_MARKER;
  if (description.length > ISSUE_DESCRIPTION_MAX_CHARS) {
    return description.slice(0, ISSUE_DESCRIPTION_MAX_CHARS - marker.length) + marker;
  }
  return hasMore ? description + marker : description;
}
