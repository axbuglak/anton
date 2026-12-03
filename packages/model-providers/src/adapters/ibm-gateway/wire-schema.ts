import type { JsonObject } from "@anton/domain";
import { z } from "zod";

/** Request side: what the adapter sends to `POST /v1/chat/completions` (ADR-0007). */
export interface WireTextMessage {
  readonly role: "system" | "user";
  readonly content: string;
}

export interface WireToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface WireAssistantMessage {
  readonly role: "assistant";
  /** Null only for a tool-call message without text: some Claude-backed gateways reject "". */
  readonly content: string | null;
  readonly tool_calls?: readonly WireToolCall[];
}

export interface WireToolMessage {
  readonly role: "tool";
  readonly tool_call_id: string;
  readonly content: string;
}

export type WireMessage = WireTextMessage | WireAssistantMessage | WireToolMessage;

export interface WireTool {
  readonly type: "function";
  readonly function: {
    readonly name: string;
    readonly description: string;
    readonly parameters: JsonObject;
  };
}

export interface WireResponseFormat {
  readonly type: "json_schema";
  readonly json_schema: {
    readonly name: string;
    readonly strict: true;
    readonly schema: JsonObject;
  };
}

/** `tool_choice`, `parallel_tool_calls` and `stream_options` are deliberately absent: never sent (ADR-0007). */
export interface ChatCompletionRequest {
  readonly model: string;
  readonly messages: readonly WireMessage[];
  readonly tools?: readonly WireTool[];
  readonly response_format?: WireResponseFormat;
  readonly max_tokens?: number;
  /** Asks for a server-sent-events answer. Omitted, never `false`, for a plain completion. */
  readonly stream?: true;
}

/**
 * Response side: text, tool calls, finish reason and usage. The gateway adds many more keys (cache
 * and detail objects, `index`), and unknown keys are ignored on purpose.
 *
 * `finish_reason` stays a plain string here so the mapper can reject an unknown value with a
 * specific error instead of a generic validation failure. Argument text stays a string here and is
 * parsed by `parseToolArguments`, which has its own size cap and fixed error messages.
 */
const wireToolCallSchema = z.object({
  id: z.string(),
  type: z.literal("function").optional(),
  function: z.object({ name: z.string(), arguments: z.string() }),
});

const chatCompletionChoiceSchema = z.object({
  finish_reason: z.string().nullable(),
  message: z.object({
    content: z.string().nullish(),
    tool_calls: z.array(wireToolCallSchema).nullish(),
  }),
});

/**
 * Far above any real context window (1M tokens, ADR-0007) and far below 2^53, so a hostile or faulty
 * gateway cannot push absurd counts into usage accounting and budgets.
 */
export const MAX_TOKEN_COUNT = 100_000_000;

export const tokenCountSchema = z.number().int().nonnegative().max(MAX_TOKEN_COUNT);

const chatCompletionUsageSchema = z.object({
  prompt_tokens: tokenCountSchema,
  completion_tokens: tokenCountSchema,
});

export const chatCompletionResponseSchema = z.object({
  choices: z.array(chatCompletionChoiceSchema).min(1),
  usage: chatCompletionUsageSchema,
});

export type ChatCompletionResponse = z.infer<typeof chatCompletionResponseSchema>;
