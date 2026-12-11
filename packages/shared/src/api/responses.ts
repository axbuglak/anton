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
  /** null follows the server default. Only the user changes it (PATCH), never the model. */
  retrievalEnabled: z.boolean().nullable(),
});
export type ConversationDto = z.infer<typeof conversationDtoSchema>;

export const MESSAGE_ROLES = ["user", "assistant", "system", "tool"] as const;
export const MESSAGE_STATUSES = ["streaming", "complete", "failed", "cancelled"] as const;

/** Cap, in characters, of an arguments or result preview. The server cuts to it after redaction. */
export const MAX_TOOL_PREVIEW_CHARS = 2000;
const MAX_TOOL_CALLS_PER_MESSAGE = 1000;

export const TOOL_RESULT_STATUSES = [
  "succeeded",
  "rejected",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
] as const;

/**
 * One tool call as the model requested it. `toolName` is null unless it looks like a tool ID (the
 * same rule as the events: a name the model made up is not echoed). `argumentsPreview` is redacted
 * and cut: plain text for display, never markup.
 */
export const toolCallDtoSchema = z.strictObject({
  id: z.string(),
  toolName: z.string().max(64).nullable(),
  argumentsPreview: z.string().max(MAX_TOOL_PREVIEW_CHARS),
});
export type ToolCallDto = z.infer<typeof toolCallDtoSchema>;

/** The stored result of one call. `preview` is untrusted tool output, redacted and cut. */
export const toolResultDtoSchema = z.strictObject({
  toolCallId: z.string(),
  status: z.enum(TOOL_RESULT_STATUSES),
  durationMs: z.number().int().min(0).nullable(),
  preview: z.string().max(MAX_TOOL_PREVIEW_CHARS),
});
export type ToolResultDto = z.infer<typeof toolResultDtoSchema>;

export const messageDtoSchema = z.strictObject({
  id: z.string(),
  conversationId: z.string(),
  sequence: z.number().int().min(1),
  role: z.enum(MESSAGE_ROLES),
  status: z.enum(MESSAGE_STATUSES),
  text: z.string(),
  /** Only an assistant message that requested tools has any. */
  toolCalls: z.array(toolCallDtoSchema).max(MAX_TOOL_CALLS_PER_MESSAGE),
  /** Only a tool message has one. */
  toolResult: toolResultDtoSchema.nullable(),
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
/**
 * One source that was put into a run's context (P4-08). Ids and hashes only: never note or memory
 * text. `ref` is a vault-relative note path or a memory id, and is still data from a vault: show it
 * as plain text.
 */
export const runSourceDtoSchema = z.strictObject({
  type: z.enum(["note", "memory"]),
  ref: z.string().min(1).max(1024),
  chunkId: z.string().nullable(),
  contentHash: z.string().length(64).nullable(),
});
export type RunSourceDto = z.infer<typeof runSourceDtoSchema>;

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
    /** What retrieval injected, in order. Empty when retrieval was off or found nothing. */
    sources: z.array(runSourceDtoSchema).max(50),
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
  "memory_disabled",
  "memory_unavailable",
  "memory_record_not_found",
  "memory_invalid_transition",
  "memory_duplicate",
  "memory_content_refused",
  "approval_stale",
  "approval_expired",
  "approval_hash_mismatch",
  "approval_not_reviewable",
  "integration_stale_review",
  "integration_config_disabled",
  "integration_disabled",
  "job_not_found",
  "job_not_failed",
  "job_not_retryable",
  "job_retry_limit",
  "job_already_final",
  "job_not_cancellable",
  "schedule_not_found",
  "schedule_limit_reached",
  "schedule_nothing_to_resume",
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
  "push_disabled",
  "push_endpoint_refused",
  "push_limit_reached",
  "push_endpoint_in_use",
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

/** One matching chunk. `snippet` and `title` come from a note: untrusted text, to be shown as plain text only. */
export const memorySearchHitDtoSchema = z.strictObject({
  chunkId: z.string(),
  path: z.string(),
  title: z.string().nullable(),
  headingPath: z.string(),
  snippet: z.string(),
  score: z.number(),
});
export type MemorySearchHitDto = z.infer<typeof memorySearchHitDtoSchema>;

export const memorySearchResponseSchema = z.strictObject({
  hits: z.array(memorySearchHitDtoSchema),
});
export type MemorySearchResponse = z.infer<typeof memorySearchResponseSchema>;

const countSchema = z.number().int().min(0);

/** Counts only, never a path or any note content. */
export const memoryReindexResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("completed"),
    indexed: countSchema,
    unchanged: countSchema,
    removed: countSchema,
    failed: countSchema,
    skippedDeletion: z.boolean(),
  }),
  z.strictObject({ outcome: z.literal("already_running") }),
]);
export type MemoryReindexResponse = z.infer<typeof memoryReindexResponseSchema>;

// Shared cannot import `memory`, so the list is repeated here and pinned by a test in apps/server.
export const MEMORY_STATUS_ERROR_CODES = [
  "vault_unavailable",
  "too_many_notes",
  "too_deep",
  "listing_failed",
  "vault_empty_refused",
  "watch_failed",
  "watch_limit",
  "scan_failed",
  "index_failed",
] as const;
export const memoryStatusErrorCodeSchema = z.enum(MEMORY_STATUS_ERROR_CODES);
export type MemoryStatusErrorCodeDto = z.infer<typeof memoryStatusErrorCodeSchema>;

const statusTimeSchema = z.string().min(1).max(40);

/**
 * Counts, times and fixed codes only: never a path, a title or note text (ADR-0031).
 * `watcher` is `disabled` (switched off, or no vault events yet), `running`, or `degraded` (the
 * watch failed and is being retried; the periodic scan keeps the index close to the vault).
 */
export const memoryStatusResponseSchema = z.strictObject({
  watcher: z.enum(["disabled", "running", "degraded"]),
  notes: z.strictObject({ indexed: countSchema, failed: countSchema }),
  chunks: countSchema,
  lastRun: z
    .strictObject({
      finishedAt: statusTimeSchema,
      trigger: z.enum(["startup", "watcher", "manual"]),
      outcome: z.enum(["completed", "failed"]),
      indexed: countSchema.optional(),
      unchanged: countSchema.optional(),
      removed: countSchema.optional(),
      failed: countSchema.optional(),
      skippedDeletion: z.boolean().optional(),
      errorCode: memoryStatusErrorCodeSchema.optional(),
    })
    .nullable(),
  recentErrors: z.array(
    z.strictObject({ code: memoryStatusErrorCodeSchema, at: statusTimeSchema }),
  ),
});
export type MemoryStatusResponse = z.infer<typeof memoryStatusResponseSchema>;
