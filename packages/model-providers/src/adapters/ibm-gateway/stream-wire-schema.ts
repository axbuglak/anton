import { z } from "zod";
import { tokenCountSchema } from "./wire-schema.js";

/**
 * Stream side of the gateway wire format: one `chat.completion.chunk` (ADR-0007). Only the fields
 * the mapper reads are declared, and unknown keys are ignored on purpose.
 *
 * `finish_reason` stays a plain string so the mapper can reject an unknown value with a specific
 * error. `choices` may be empty because a usage-only chunk carries none.
 */
/**
 * One fragment of a streamed tool call. Only the first fragment of an index must carry the id and
 * the name, which the accumulator enforces, so every field is optional here. The shape is
 * UNOBSERVED live (ADR-0007) and follows the OpenAI chat-completions convention.
 */
const streamToolCallFragmentSchema = z.object({
  index: z.number().int().min(0),
  id: z.string().nullish(),
  type: z.string().nullish(),
  function: z
    .object({
      name: z.string().nullish(),
      arguments: z.string().nullish(),
    })
    .nullish(),
});

const streamChoiceSchema = z.object({
  finish_reason: z.string().nullish(),
  delta: z.object({
    content: z.string().nullish(),
    tool_calls: z.array(streamToolCallFragmentSchema).nullish(),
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

export type StreamToolCallFragment = z.infer<typeof streamToolCallFragmentSchema>;
export type ChatCompletionChunk = z.infer<typeof chatCompletionChunkSchema>;
