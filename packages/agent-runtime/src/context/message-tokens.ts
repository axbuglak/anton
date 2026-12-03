import type { ContentPart, Message, ToolCall } from "@anton/domain";
import type { ToolDefinition } from "@anton/model-providers";
import {
  IMAGE_PART_TOKENS,
  MESSAGE_OVERHEAD_TOKENS,
  TOOL_CALL_OVERHEAD_TOKENS,
  type TokenEstimator,
} from "./types.js";

function estimatePartTokens(part: ContentPart, estimate: TokenEstimator): number {
  switch (part.type) {
    case "text":
      return estimate(part.text);
    case "image":
      // A reference, not bytes: the model is billed for the image, not for the reference string.
      return IMAGE_PART_TOKENS;
    default:
      return assertNever(part);
  }
}

function estimateToolCallTokens(call: ToolCall, estimate: TokenEstimator): number {
  return estimate(call.name) + estimate(JSON.stringify(call.arguments)) + TOOL_CALL_OVERHEAD_TOKENS;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function estimateContentTokens(message: Message, estimate: TokenEstimator): number {
  switch (message.role) {
    case "system":
    case "tool":
      return estimate(message.content);
    case "user":
      return sum(message.content.map((part) => estimatePartTokens(part, estimate)));
    case "assistant":
      return (
        sum(message.content.map((part) => estimatePartTokens(part, estimate))) +
        sum(message.toolCalls.map((call) => estimateToolCallTokens(call, estimate)))
      );
    default:
      return assertNever(message);
  }
}

function assertNever(value: never): never {
  throw new Error(`Unhandled message variant: ${JSON.stringify(value)}`);
}

/**
 * Text, tool-call names and JSON arguments, tool result content, plus the fixed per-message and
 * per-call overheads. A sum of parts never undercounts the concatenation of the same parts.
 */
export function estimateMessageTokens(message: Message, estimate: TokenEstimator): number {
  return MESSAGE_OVERHEAD_TOKENS + estimateContentTokens(message, estimate);
}

/** Name, description and the JSON of the input schema: what the model is sent per offered tool. */
export function estimateToolDefinitionTokens(
  definition: ToolDefinition,
  estimate: TokenEstimator,
): number {
  return (
    estimate(definition.name) +
    estimate(definition.description) +
    estimate(JSON.stringify(definition.inputSchema)) +
    TOOL_CALL_OVERHEAD_TOKENS
  );
}
