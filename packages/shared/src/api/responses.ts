import { z } from "zod";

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
