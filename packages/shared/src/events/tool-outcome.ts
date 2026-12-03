import type { ToolFailureCode, ToolRejectionReason } from "@anton/domain";
import type { Assert, MutuallyAssignable } from "./type-assertions.js";

export const TOOL_REJECTION_REASONS = [
  "unknown_tool",
  "invalid_arguments",
  "disabled",
  "permission_denied",
  "policy_denied",
  "duplicate_call",
] as const;

export const TOOL_FAILURE_CODES = [
  "tool_threw",
  "output_schema_mismatch",
  "output_not_json",
  "output_too_large",
] as const;

// Fail to compile when a tuple and the domain union drift apart, in either direction.
export type ToolRejectionReasonsMatchDomain = Assert<
  MutuallyAssignable<(typeof TOOL_REJECTION_REASONS)[number], ToolRejectionReason>
>;
export type ToolFailureCodesMatchDomain = Assert<
  MutuallyAssignable<(typeof TOOL_FAILURE_CODES)[number], ToolFailureCode>
>;
