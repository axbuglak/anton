import { z } from "zod";
import { tokenCountSchema } from "./wire-schema.js";

/**
 * Stream side of the gateway wire format: one `chat.completion.chunk` (ADR-0007). Only the fields
 * the mapper reads are declared, and unknown keys are ignored on purpose.
 *
 * `finish_reason` stays a plain string so the mapper can reject an unknown value with a specific
 * error. `choices` may be empty because a usage-only chunk carries none.
 */
const streamChoiceSchema = z.object({
  finish_reason: z.string().nullish(),
  delta: z.object({
    content: z.string().nullish(),
    // Tool calls arrive in P1-06. Until then any non-empty list is an error, so its shape is not parsed.
    tool_calls: z.array(z.unknown()).nullish(),
  }),
});

const streamUsageSchema = z.object({
  prompt_tokens: tokenCountSchema,
  completion_tokens: tokenCountSchema,
});

export const chatCompletionChunkSchema = z.object({
  choices: z.array(streamChoiceSchema),
  usage: streamUsageSchema.nullish(),
});

export type ChatCompletionChunk = z.infer<typeof chatCompletionChunkSchema>;
