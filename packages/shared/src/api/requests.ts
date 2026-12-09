import { z } from "zod";

export const MAX_SEND_TEXT_LENGTH = 32_000;
export const MAX_REQUEST_TITLE_LENGTH = 200;
export const MIN_PAGE_LIMIT = 1;
export const MAX_PAGE_LIMIT = 200;
export const MAX_CURSOR_LENGTH = 512;

// Zod's `.max()` counts code points, but the domain counts UTF-16 units after trimming. Using
// the domain's rule here means an oversized value is always `validation_failed`, whatever its
// characters, and never reaches the domain as `invalid_title` or `invalid_text`.
const boundedText = (maxLength: number) =>
  z.string().refine((value) => value.trim().length <= maxLength);

const titleSchema = boundedText(MAX_REQUEST_TITLE_LENGTH);

export const createConversationRequestSchema = z.strictObject({
  title: titleSchema.optional(),
});
export type CreateConversationRequest = z.infer<typeof createConversationRequestSchema>;

export const updateConversationRequestSchema = z
  .strictObject({
    title: titleSchema.optional(),
    archived: z.boolean().optional(),
    /** null resets to the server default. */
    retrievalEnabled: z.boolean().nullable().optional(),
  })
  .refine(
    (patch) =>
      patch.title !== undefined ||
      patch.archived !== undefined ||
      patch.retrievalEnabled !== undefined,
  );
export type UpdateConversationRequest = z.infer<typeof updateConversationRequestSchema>;

export const sendMessageRequestSchema = z.strictObject({
  text: boundedText(MAX_SEND_TEXT_LENGTH),
});
export type SendMessageRequest = z.infer<typeof sendMessageRequestSchema>;

// Query values arrive as strings, so the limit is parsed from at most three digits.
export const listQuerySchema = z.strictObject({
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(MIN_PAGE_LIMIT).max(MAX_PAGE_LIMIT))
    .optional(),
  cursor: z.string().max(MAX_CURSOR_LENGTH).optional(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

export const MAX_MEMORY_QUERY_LENGTH = 500;
export const DEFAULT_MEMORY_SEARCH_LIMIT = 10;
export const MAX_MEMORY_SEARCH_LIMIT = 50;

// `q` is free text. The server turns it into plain words and never puts it into search syntax, so
// the only rules here are a size bound and a limit range.
export const memorySearchQuerySchema = z.strictObject({
  q: z.string().max(MAX_MEMORY_QUERY_LENGTH),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_MEMORY_SEARCH_LIMIT))
    .optional(),
});
export const memoryReindexQuerySchema = z.strictObject({
  force: z.enum(["true", "false"]).optional(),
});
export const memoryStatusQuerySchema = z.strictObject({});
export type MemoryReindexQuery = z.infer<typeof memoryReindexQuerySchema>;

export type MemorySearchQuery = z.infer<typeof memorySearchQuerySchema>;
