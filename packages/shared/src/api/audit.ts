import { z } from "zod";
import {
  AUDIT_ACTORS,
  AUDIT_EVENT_TYPES,
  AUDIT_RESOURCE_TYPES,
  MAX_AUDIT_LIST_LIMIT,
} from "@anton/domain";

// The audit trail over HTTP (P5-05, ADR-0041). Read-only. Metadata holds ids, hashes, sizes,
// statuses and reason codes only, so nothing here is free text from the user or the model.
// Still, clients show every value as plain text.

export const AUDIT_EVENT_TYPE_VALUES = AUDIT_EVENT_TYPES;
export const AUDIT_LIST_LIMIT_MAX = MAX_AUDIT_LIST_LIMIT;

export const auditEventDtoSchema = z.strictObject({
  id: z.string(),
  occurredAt: z.string(),
  type: z.enum(AUDIT_EVENT_TYPES),
  actor: z.enum(AUDIT_ACTORS),
  resourceType: z.enum(AUDIT_RESOURCE_TYPES),
  resourceId: z.string(),
  runId: z.string().nullable(),
  metadata: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});
export type AuditEventDto = z.infer<typeof auditEventDtoSchema>;

export const auditPageSchema = z.strictObject({
  items: z.array(auditEventDtoSchema),
  /** `seq` of stored rows that could not be read and were skipped (never their content). */
  unreadable: z.array(z.number().int()).optional(),
  hasMore: z.boolean(),
  nextCursor: z.string().nullable(),
});
export type AuditPageDto = z.infer<typeof auditPageSchema>;

const ISO = z.string().max(40);

export const auditQuerySchema = z.strictObject({
  runId: z
    .string()
    .regex(/^run_[A-Za-z0-9]{1,64}$/)
    .optional(),
  type: z.enum(AUDIT_EVENT_TYPES).optional(),
  from: ISO.optional(),
  to: ISO.optional(),
  // Query values arrive as strings, so the limit is parsed from at most three digits.
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_AUDIT_LIST_LIMIT))
    .optional(),
  order: z.enum(["asc", "desc"]).optional(),
  cursor: z.string().max(300).optional(),
});
export type AuditQueryParams = z.input<typeof auditQuerySchema>;
