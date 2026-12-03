import { z } from "zod";
import { RUN_ERROR_CODES, SAFE_RUN_ERROR_MESSAGES } from "../events/run-error.js";
import { RUN_STATUSES } from "../events/run-status.js";

const MAX_ERROR_FIELDS = 10;

const timestampSchema = z.string();

export const conversationDtoSchema = z.strictObject({
  id: z.string(),
  title: z.string(),
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  archivedAt: timestampSchema.nullable(),
  activeRunId: z.string().nullable(),
});
export type ConversationDto = z.infer<typeof conversationDtoSchema>;

export const MESSAGE_ROLES = ["user", "assistant", "system", "tool"] as const;
export const MESSAGE_STATUSES = ["streaming", "complete", "failed", "cancelled"] as const;

export const messageDtoSchema = z.strictObject({
  id: z.string(),
  conversationId: z.string(),
  sequence: z.number().int().min(1),
  role: z.enum(MESSAGE_ROLES),
  status: z.enum(MESSAGE_STATUSES),
  text: z.string(),
  createdAt: timestampSchema,
});
export type MessageDto = z.infer<typeof messageDtoSchema>;

export const runStatusSchema = z.enum(RUN_STATUSES);

const tokenCountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

/**
 * No provider or model ids: clients do not need them. `error.message` is the fixed text of its
 * code. The refinement keeps status and the nullable fields coherent: a terminal status has a
 * completion time, only `failed` has an error, only `completed` has a finish reason. Usage may
 * appear on any terminal status.
 */
export const runDtoSchema = z
  .strictObject({
    id: z.string(),
    conversationId: z.string(),
    status: runStatusSchema,
    startedAt: timestampSchema,
    updatedAt: timestampSchema,
    completedAt: timestampSchema.nullable(),
    error: z
      .strictObject({
        code: z.enum(RUN_ERROR_CODES),
        message: z.string(),
        retryable: z.boolean(),
      })
      .nullable(),
    finishReason: z.enum(["stop", "length"]).nullable(),
    usage: z
      .strictObject({
        inputTokens: tokenCountSchema,
        outputTokens: tokenCountSchema,
        costUsd: z.number().min(0).optional(),
      })
      .nullable(),
    userMessageId: z.string().nullable(),
    assistantMessageId: z.string().nullable(),
  })
  .superRefine((run, context) => {
    const isTerminal = TERMINAL_RUN_STATUSES.has(run.status);
    if (isTerminal !== (run.completedAt !== null)) {
      context.addIssue({
        code: "custom",
        path: ["completedAt"],
        message: "completedAt must be set exactly for terminal statuses",
      });
    }
    if (run.usage !== null && !isTerminal) {
      context.addIssue({
        code: "custom",
        path: ["usage"],
        message: "usage is only allowed on a terminal status",
      });
    }
    if ((run.error !== null) !== (run.status === "failed")) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "error must be set exactly for failed runs",
      });
    }
    if (run.finishReason !== null && run.status !== "completed") {
      context.addIssue({
        code: "custom",
        path: ["finishReason"],
        message: "finishReason is only allowed on completed runs",
      });
    }
    if (run.error !== null && run.error.message !== SAFE_RUN_ERROR_MESSAGES[run.error.code]) {
      context.addIssue({
        code: "custom",
        path: ["error", "message"],
        message: "error.message must be the fixed text of its code",
      });
    }
  });
export type RunDto = z.infer<typeof runDtoSchema>;

export function pageSchema<Item extends z.ZodType>(item: Item) {
  return z.strictObject({
    items: z.array(item),
    nextCursor: z.string().nullable(),
  });
}
export interface Page<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

export const sendMessageResponseSchema = z.strictObject({ runId: z.string() });
export type SendMessageResponse = z.infer<typeof sendMessageResponseSchema>;

export const cancelRunResponseSchema = z.strictObject({
  outcome: z.enum(["cancel_requested", "not_active"]),
});
export type CancelRunResponse = z.infer<typeof cancelRunResponseSchema>;

/** Includes the codes of the generic error handler, so every error body parses. */
export const API_ERROR_CODES = [
  "validation_failed",
  "invalid_text",
  "conversation_not_found",
  "run_not_found",
  "message_not_found",
  "conversation_archived",
  "conversation_busy",
  "capacity_exceeded",
  "shutting_down",
  "model_unavailable",
  "invalid_cursor",
  "invalid_page_limit",
  "invalid_title",
  "bad_request",
  "replay_gap",
  "sse_capacity",
  "forbidden",
  "internal_error",
  "payload_too_large",
  "unsupported_media_type",
  "not_found",
  "unauthorized",
  "method_not_allowed",
  "too_many_requests",
  "uri_too_long",
  "request_error",
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

export const apiErrorFieldSchema = z.strictObject({ path: z.string(), code: z.string() });
export type ApiErrorField = z.infer<typeof apiErrorFieldSchema>;

export const apiErrorBodySchema = z.strictObject({
  error: z.strictObject({
    code: z.enum(API_ERROR_CODES),
    message: z.string(),
    requestId: z.string(),
    fields: z.array(apiErrorFieldSchema).max(MAX_ERROR_FIELDS).optional(),
  }),
});
export type ApiErrorBody = z.infer<typeof apiErrorBodySchema>;

export const healthResponseSchema = z.strictObject({
  status: z.literal("ok"),
  version: z.string(),
  uptimeSeconds: z.number().int().min(0),
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;
