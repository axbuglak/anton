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
  })
  .refine((patch) => patch.title !== undefined || patch.archived !== undefined);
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
