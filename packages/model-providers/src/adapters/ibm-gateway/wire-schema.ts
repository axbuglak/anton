import { z } from "zod";

/** Request side: what the adapter sends to `POST /v1/chat/completions` (ADR-0007). */
export type WireRole = "system" | "user" | "assistant";

export interface WireMessage {
  readonly role: WireRole;
  readonly content: string;
}

export interface ChatCompletionRequest {
  readonly model: string;
  readonly messages: readonly WireMessage[];
  readonly max_tokens?: number;
  /** Asks for a server-sent-events answer. Omitted, never `false`, for a plain completion. */
  readonly stream?: true;
}

/**
 * Response side: only the fields P1-04 needs (text, finish reason, usage). The gateway adds many
 * more (cache and detail objects, `index`), and unknown keys are ignored on purpose.
 *
 * `finish_reason` stays a plain string here so the mapper can reject an unknown value with a
 * specific error instead of a generic validation failure.
 */
const chatCompletionChoiceSchema = z.object({
  finish_reason: z.string().nullable(),
  message: z.object({
    content: z.string().nullish(),
    // Tool calls arrive in P1-06. Until then any non-empty list is an error, so its shape is not parsed.
    tool_calls: z.array(z.unknown()).nullish(),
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
