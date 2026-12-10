import { MAX_APPROVAL_SUMMARY_CHARS } from "@anton/domain";
import type { AntonEvent, AntonEventInput } from "@anton/domain";
import { z } from "zod";
import { conversationIdSchema, execIdSchema, messageIdSchema, runIdSchema } from "../api/ids.js";
import {
  MAX_ASSISTANT_TEXT_LENGTH,
  MAX_DELTA_TEXT_LENGTH,
  MAX_RUN_ERROR_MESSAGE_LENGTH,
  MAX_TOOL_ID_LENGTH,
} from "./limits.js";
import { RUN_ERROR_CODES } from "./run-error.js";
import { TOOL_FAILURE_CODES, TOOL_REJECTION_REASONS } from "./tool-outcome.js";
import type { Assert, MutuallyAssignable } from "./type-assertions.js";

// C0 and C1 controls, the Unicode line and paragraph separators, and zero-width and bidi
// controls. A message with one could forge extra lines or reorder text in logs and in a UI.
const FORBIDDEN_MESSAGE_CHARACTERS =
  // eslint-disable-next-line no-control-regex
  /[\x00-\x1F\x7F-\x9F\u{200B}-\u{200F}\u{2028}-\u{202E}\u{2060}-\u{2064}\u{2066}-\u{2069}\u{FEFF}]/u;

function isUtcIsoTimestamp(value: string): boolean {
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === value;
}

const runId = runIdSchema;
const conversationId = conversationIdSchema;
const messageId = messageIdSchema;
const nullableMessageId = messageId.nullable();
const seq = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const timestamp = z.string().refine(isUtcIsoTimestamp);
const tokenCount = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const usage = z.strictObject({
  inputTokens: tokenCount,
  outputTokens: tokenCount,
  costUsd: z.number().min(0).optional(),
});

// The registry's rule (dot-separated segments of lowercase words joined by single underscores),
// so an ID that cannot exist in the catalog never passes as an event.
const TOOL_ID_SEGMENT = "[a-z][a-z0-9]*(?:_[a-z0-9]+)*";
const TOOL_ID_PATTERN = new RegExp(`^${TOOL_ID_SEGMENT}(?:\\.${TOOL_ID_SEGMENT})*$`);
/** True for a string shaped like a registry tool ID. Display code uses it before showing a name. */
export function isToolId(value: string): boolean {
  return value.length <= MAX_TOOL_ID_LENGTH && TOOL_ID_PATTERN.test(value);
}
const callOrdinal = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
// Null when the model named a tool that does not exist: the name is never echoed.
const toolId = z.string().max(MAX_TOOL_ID_LENGTH).regex(TOOL_ID_PATTERN).nullable();
const durationMs = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

// Mirrors the domain `ToolExecutionOutcome`; the compile-time assertions below catch drift.
const toolOutcome = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("succeeded"),
    resultChars: tokenCount,
    truncated: z.boolean(),
  }),
  z.strictObject({ status: z.literal("rejected"), reason: z.enum(TOOL_REJECTION_REASONS) }),
  z.strictObject({ status: z.literal("failed"), code: z.enum(TOOL_FAILURE_CODES) }),
  z.strictObject({ status: z.literal("timed_out") }),
  z.strictObject({ status: z.literal("cancelled") }),
]);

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
const toolRequested = inputVariant(
  "tool.requested",
  z.strictObject({ messageId, callOrdinal, toolId }),
);
const toolStarted = inputVariant("tool.started", z.strictObject({ callOrdinal, toolId }));
const toolCompleted = inputVariant(
  "tool.completed",
  z.strictObject({
    callOrdinal,
    toolId,
    executionId: execIdSchema,
    durationMs,
    outcome: toolOutcome,
  }),
);
// Same shape as the stored approval id (`apr_` plus an alphanumeric ULID).
const approvalId = z.string().regex(/^apr_[A-Za-z0-9]{1,64}$/);
// The summary is untrusted display text (derived from model arguments): no controls, no bidi.
const approvalSummary = z
  .string()
  .min(1)
  .max(MAX_APPROVAL_SUMMARY_CHARS)
  .refine((text) => !FORBIDDEN_MESSAGE_CHARACTERS.test(text));
const approvalRequired = inputVariant(
  "approval.required",
  z.strictObject({
    approvalId,
    callOrdinal,
    toolId: z.string().max(MAX_TOOL_ID_LENGTH).regex(TOOL_ID_PATTERN),
    risk: z.enum(["low", "medium", "high"]),
    summary: approvalSummary,
    expiresAt: timestamp,
  }),
);
const approvalDecided = inputVariant(
  "approval.decided",
  z.strictObject({
    approvalId,
    status: z.enum(["approved", "rejected", "expired", "revoked"]),
  }),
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
  toolRequested,
  toolStarted,
  toolCompleted,
  approvalRequired,
  approvalDecided,
  runCompleted,
  runFailed,
  runCancelled,
]);

const assigned = { seq, timestamp };

export const antonEventSchema = z.discriminatedUnion("type", [
  runStarted.extend(assigned),
  assistantDelta.extend(assigned),
  assistantMessage.extend(assigned),
  toolRequested.extend(assigned),
  toolStarted.extend(assigned),
  toolCompleted.extend(assigned),
  approvalRequired.extend(assigned),
  approvalDecided.extend(assigned),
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
