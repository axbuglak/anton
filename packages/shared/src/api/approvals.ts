import { z } from "zod";

// Approvals over HTTP (P5-04, ADR-0040). The list holds ids, a server summary and times. Only the
// detail of a pending approval may carry the exact arguments, read at request time from the paused
// call and re-verified against the stored hash. `summary` and `arguments.text` are untrusted
// display text (derived from model output): show them as plain text, never HTML or Markdown.

export const APPROVAL_STATUS_VALUES = [
  "pending",
  "approved",
  "rejected",
  "expired",
  "revoked",
  "consumed",
] as const;

const APPROVAL_ID_PATTERN = /^apr_[A-Za-z0-9]{1,64}$/;
const ARGUMENTS_HASH_PATTERN = /^[0-9a-f]{64}$/;

export const approvalIdSchema = z.string().regex(APPROVAL_ID_PATTERN);
export const approvalHashSchema = z.string().regex(ARGUMENTS_HASH_PATTERN);

/** The most characters of formatted arguments the detail response carries. */
// Covers the tool maximum (a 50,000 character note body) with room for JSON escapes, so a legitimate
// call is shown in full. Beyond it the call is shown shortened and cannot be approved.
export const MAX_APPROVAL_ARGUMENT_CHARS = 200_000;
export const MAX_APPROVAL_LIST_LIMIT = 100;

export const approvalDtoSchema = z.strictObject({
  id: approvalIdSchema,
  runId: z.string(),
  /** Null when the run is gone. */
  conversationId: z.string().nullable(),
  toolId: z.string(),
  /** The tool's display name from its metadata, never model text. */
  toolName: z.string(),
  risk: z.enum(["low", "medium", "high"]),
  summary: z.string(),
  status: z.enum(APPROVAL_STATUS_VALUES),
  createdAt: z.string(),
  expiresAt: z.string(),
  decidedAt: z.string().nullable(),
  /** Pending but past its expiry by the server clock: it can no longer be decided. */
  overdue: z.boolean(),
});
export type ApprovalDto = z.infer<typeof approvalDtoSchema>;

export const approvalListSchema = z.strictObject({
  items: z.array(approvalDtoSchema),
  /** True when more rows exist than the list shows. */
  hasMore: z.boolean(),
});
export type ApprovalList = z.infer<typeof approvalListSchema>;

export const approvalArgumentsSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("shown"),
    /** Canonical JSON of the parsed arguments, indented. Plain text. */
    text: z.string().max(MAX_APPROVAL_ARGUMENT_CHARS),
    truncated: z.boolean(),
  }),
  /** The approval is no longer pending, so the arguments are not served again. */
  z.strictObject({ state: z.literal("not_shown") }),
  /** The call cannot be found, or its hash differs from the approval's: nothing is shown. */
  z.strictObject({ state: z.literal("unavailable") }),
  z.strictObject({ state: z.literal("mismatch") }),
]);
export type ApprovalArguments = z.infer<typeof approvalArgumentsSchema>;

export const approvalDetailSchema = approvalDtoSchema.extend({
  argumentsHash: approvalHashSchema,
  arguments: approvalArgumentsSchema,
});
export type ApprovalDetail = z.infer<typeof approvalDetailSchema>;

export const approvalParamsSchema = z.strictObject({ id: approvalIdSchema });

export const approvalListQuerySchema = z.strictObject({
  status: z.enum(APPROVAL_STATUS_VALUES).optional(),
});

/** No actor, no status, no tool: the only field is the required echo of the hash the user saw. */
export const approveRequestSchema = z.strictObject({ argumentsHash: approvalHashSchema });
export type ApproveRequest = z.infer<typeof approveRequestSchema>;

export const rejectRequestSchema = z.strictObject({});

export const decideApprovalResponseSchema = z.strictObject({
  outcome: z.literal("decided"),
  status: z.enum(["approved", "rejected"]),
  resumed: z.boolean(),
});
export type DecideApprovalResponse = z.infer<typeof decideApprovalResponseSchema>;
