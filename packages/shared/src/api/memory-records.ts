import type {
  MemoryCategory,
  MemoryConfidence,
  MemoryOrigin,
  MemoryReviewStatus,
  MemorySourceType,
} from "@anton/domain";
import { z } from "zod";
import type { Assert, MutuallyAssignable } from "../events/type-assertions.js";

// Memory records (P4-07, ADR-0034). The lists repeat the domain lists so a client bundle does not
// pull the domain package in; the assertions below fail to compile when they drift apart.
export const MEMORY_CATEGORY_VALUES = ["semantic", "episodic"] as const;
export const MEMORY_ORIGIN_VALUES = [
  "direct_user_statement",
  "imported",
  "model_inference",
] as const;
export const MEMORY_REVIEW_STATUS_VALUES = ["pending_review", "confirmed", "rejected"] as const;
export const MEMORY_CONFIDENCE_VALUES = ["high", "medium", "low"] as const;
export const MEMORY_SOURCE_TYPE_VALUES = ["message", "conversation", "note"] as const;

export type MemoryCategoriesMatchDomain = Assert<
  MutuallyAssignable<(typeof MEMORY_CATEGORY_VALUES)[number], MemoryCategory>
>;
export type MemoryOriginsMatchDomain = Assert<
  MutuallyAssignable<(typeof MEMORY_ORIGIN_VALUES)[number], MemoryOrigin>
>;
export type MemoryStatusesMatchDomain = Assert<
  MutuallyAssignable<(typeof MEMORY_REVIEW_STATUS_VALUES)[number], MemoryReviewStatus>
>;
export type MemoryConfidencesMatchDomain = Assert<
  MutuallyAssignable<(typeof MEMORY_CONFIDENCE_VALUES)[number], MemoryConfidence>
>;
export type MemorySourceTypesMatchDomain = Assert<
  MutuallyAssignable<(typeof MEMORY_SOURCE_TYPE_VALUES)[number], MemorySourceType>
>;

/** Mirrors `MAX_MEMORY_CONTENT_CHARS` and `MIN_MEMORY_CONTENT_CHARS` in the domain (pinned by a test in apps/server). */
export const MAX_MEMORY_RECORD_CONTENT_CHARS = 1000;
export const MIN_MEMORY_RECORD_CONTENT_CHARS = 3;
export const MAX_MEMORY_LIST_LIMIT = 200;

const categorySchema = z.enum(MEMORY_CATEGORY_VALUES);
const statusSchema = z.enum(MEMORY_REVIEW_STATUS_VALUES);
const MEMORY_ID_PATTERN = /^mem_[A-Za-z0-9]{1,64}$/;

export const memoryIdSchema = z.string().regex(MEMORY_ID_PATTERN);

/** Exactly the stored fields. `content` is the user's or the model's text: show it as plain text only. */
export const memoryRecordDtoSchema = z.strictObject({
  id: z.string(),
  content: z.string(),
  category: categorySchema,
  origin: z.enum(MEMORY_ORIGIN_VALUES),
  confidence: z.enum(MEMORY_CONFIDENCE_VALUES),
  reviewStatus: statusSchema,
  source: z.strictObject({
    type: z.enum(MEMORY_SOURCE_TYPE_VALUES),
    ref: z.string(),
    conversationId: z.string().nullable(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryRecordDto = z.infer<typeof memoryRecordDtoSchema>;

export const memoryRecordPageSchema = z.strictObject({
  items: z.array(memoryRecordDtoSchema),
  nextCursor: z.string().nullable(),
});
export type MemoryRecordPage = z.infer<typeof memoryRecordPageSchema>;

export const memoryRecordCountsSchema = z.strictObject({
  pending_review: z.number().int().min(0),
  confirmed: z.number().int().min(0),
  rejected: z.number().int().min(0),
});
export type MemoryRecordCounts = z.infer<typeof memoryRecordCountsSchema>;

// --- Requests ---------------------------------------------------------------------------------

// Only a coarse bound here (so a huge body is refused early). The text rules (collapse spaces,
// 3 to 1000 code points, no control characters) live in ONE place, `normalizeMemoryContent`, which
// the service applies before validating, so a text with many inner spaces is not refused early.
const contentSchema = z.string().max(8000);

export const memoryRecordListQuerySchema = z.strictObject({
  status: statusSchema.optional(),
  category: categorySchema.optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_MEMORY_LIST_LIMIT))
    .optional(),
  cursor: z.string().max(512).optional(),
});
export type MemoryRecordListQuery = z.infer<typeof memoryRecordListQuerySchema>;

/**
 * An edit changes the text and/or the category. There is no field for status, origin or
 * confidence: review status changes only through confirm and reject.
 */
export const memoryRecordEditRequestSchema = z
  .strictObject({
    content: contentSchema.optional(),
    category: categorySchema.optional(),
  })
  .refine((patch) => patch.content !== undefined || patch.category !== undefined);
export type MemoryRecordEditRequest = z.infer<typeof memoryRecordEditRequestSchema>;

export const memoryRecordParamsSchema = z.strictObject({ id: memoryIdSchema });

export const deleteMemoryRecordResponseSchema = z.strictObject({ outcome: z.literal("deleted") });
export type DeleteMemoryRecordResponse = z.infer<typeof deleteMemoryRecordResponseSchema>;
