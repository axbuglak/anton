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

const chatCompletionUsageSchema = z.object({
  prompt_tokens: z.number().int().nonnegative(),
  completion_tokens: z.number().int().nonnegative(),
});

export const chatCompletionResponseSchema = z.object({
  choices: z.array(chatCompletionChoiceSchema).min(1),
  usage: chatCompletionUsageSchema,
});

export type ChatCompletionResponse = z.infer<typeof chatCompletionResponseSchema>;
