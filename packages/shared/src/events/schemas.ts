import type { AntonEvent, AntonEventInput } from "@anton/domain";
import { z } from "zod";
import {
  MAX_ASSISTANT_TEXT_LENGTH,
  MAX_DELTA_TEXT_LENGTH,
  MAX_RUN_ERROR_MESSAGE_LENGTH,
} from "./limits.js";
import { RUN_ERROR_CODES } from "./run-error.js";
import type { Assert, MutuallyAssignable } from "./type-assertions.js";

// Without the m flag `$` matches only at the very end, so a trailing newline fails these.
const RUN_ID_PATTERN = /^run_[A-Za-z0-9]{1,64}$/;
const CONVERSATION_ID_PATTERN = /^conv_[A-Za-z0-9]{1,64}$/;
const MESSAGE_ID_PATTERN = /^msg_[A-Za-z0-9]{1,64}$/;

// C0 and C1 controls, the Unicode line and paragraph separators, and zero-width and bidi
// controls. A message with one could forge extra lines or reorder text in logs and in a UI.
const FORBIDDEN_MESSAGE_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1F\x7F-\x9F\u{200B}-\u{200F}\u{2028}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}]/u;

function isUtcIsoTimestamp(value: string): boolean {
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

const runId = z.string().regex(RUN_ID_PATTERN);
const conversationId = z.string().regex(CONVERSATION_ID_PATTERN);
const messageId = z.string().regex(MESSAGE_ID_PATTERN);
const nullableMessageId = messageId.nullable();
const seq = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().refine(isUtcIsoTimestamp);
const tokenCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const usage = z.strictObject({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  costUsd: z.number().min(0).optional(),
});

const runError = z.strictObject({
  code: z.enum(RUN_ERROR_CODES),
  message: z
    .string()
    .min(1)
    .max(MAX_RUN_ERROR_MESSAGE_LENGTH)
    .refine((text) => !FORBIDDEN_MESSAGE_CHARACTERS.test(text)),
  retryable: z.boolean(),
});

// Envelope fields without the ones the bus assigns. The input schema is the base, and
// the stored-event schema adds `seq` and `timestamp`, so a field is declared once.
function inputVariant<TType extends string, TPayload extends z.ZodType>(
  type: TType,
  payload: TPayload,
) {
  return z.strictObject({
    type: z.literal(type),
    version: z.literal(1),
    runId,
    conversationId,
    payload,
  });
}

const runStarted = inputVariant("run.started", z.strictObject({ userMessageId: messageId }));
const assistantDelta = inputVariant(
  "assistant.delta",
  z.strictObject({ messageId, text: z.string().min(1).max(MAX_DELTA_TEXT_LENGTH) }),
);
const assistantMessage = inputVariant(
  "assistant.message",
  z.strictObject({ messageId, text: z.string().max(MAX_ASSISTANT_TEXT_LENGTH) }),
);
const runCompleted = inputVariant(
  "run.completed",
  z.strictObject({ messageId, finishReason: z.enum(["stop", "length"]), usage }),
);
const runFailed = inputVariant(
  "run.failed",
  z.strictObject({ messageId: nullableMessageId, error: runError }),
);
const runCancelled = inputVariant(
  "run.cancelled",
  z.strictObject({ messageId: nullableMessageId }),
);

export const antonEventInputSchema = z.discriminatedUnion("type", [
  runStarted,
  assistantDelta,
  assistantMessage,
  runCompleted,
  runFailed,
  runCancelled,
]);

const assigned = { seq, timestamp };

export const antonEventSchema = z.discriminatedUnion("type", [
  runStarted.extend(assigned),
  assistantDelta.extend(assigned),
  assistantMessage.extend(assigned),
  runCompleted.extend(assigned),
  runFailed.extend(assigned),
  runCancelled.extend(assigned),
]);

// Schema drift fails typecheck in both directions: the schema output must fit the domain
// type, and every domain event must fit the schema output.
export type EventSchemaMatchesDomain = Assert<
  MutuallyAssignable<z.infer<typeof antonEventSchema>, AntonEvent>
>;
export type EventInputSchemaMatchesDomain = Assert<
  MutuallyAssignable<z.infer<typeof antonEventInputSchema>, AntonEventInput>
>;
