/**
 * Facts about one tool call, kept for audit and recovery (spec 12.2). The record holds IDs,
 * hashes, counts and statuses only: never arguments, results or error text (CLAUDE.md).
 */

import type { PolicyOutcome } from "./tool-policy.js";

export const TOOL_EXECUTION_STATUSES = [
  "running",
  "succeeded",
  "rejected",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
] as const;

export type ToolExecutionStatus = (typeof TOOL_EXECUTION_STATUSES)[number];

/** Why the pipeline refused to run a call. The model sees a safe summary of it, never more. */
export const TOOL_REJECTION_REASONS = [
  "unknown_tool",
  "invalid_arguments",
  "disabled",
  "permission_denied",
  "policy_denied",
  "duplicate_call",
] as const;

export type ToolRejectionReason = (typeof TOOL_REJECTION_REASONS)[number];

/** Why a call that started did not produce a usable result. */
export const TOOL_FAILURE_CODES = [
  "tool_threw",
  "output_schema_mismatch",
  "output_not_json",
  "output_too_large",
] as const;

export type ToolFailureCode = (typeof TOOL_FAILURE_CODES)[number];

export interface ToolExecution {
  readonly id: string;
  readonly runId: string;
  /** Unique per tool call, so a replayed call cannot run twice. Derived from the run and call ordinal. */
  readonly idempotencyKey: string;
  /** Null when the model named a tool that does not exist (the name is not stored). */
  readonly toolId: string | null;
  readonly status: ToolExecutionStatus;
  /** Set exactly when the status is `rejected`. */
  readonly rejectionReason: ToolRejectionReason | null;
  /** Set exactly when the status is `failed`. */
  readonly failureCode: ToolFailureCode | null;
  /** Hash of the tool ID and canonical arguments. Null when no arguments were validated. */
  readonly argumentsHash: string | null;
  /** Length of the result text the model got. Set on `succeeded`. */
  readonly resultChars: number | null;
  /** True when the result was cut to fit the size cap. */
  readonly truncated: boolean;
  /**
   * What the policy engine decided and why (reason code only, never arguments). Null for a call
   * refused before policy ran, and for rows written before migration 0007. Only a row with
   * decision `allow` ever ran: `require_approval` and `deny` are always `rejected` rows.
   */
  readonly policy: PolicyOutcome | null;
  /** UTC ISO string. */
  readonly startedAt: string;
  /** UTC ISO string. Set exactly when the status is not `running`. */
  readonly completedAt: string | null;
}

/** Final: no transition leaves these, and `completedAt` is set. */
export const TERMINAL_TOOL_EXECUTION_STATUSES = [
  "succeeded",
  "rejected",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
] as const satisfies readonly ToolExecutionStatus[];

export function isToolExecutionStatus(value: unknown): value is ToolExecutionStatus {
  return TOOL_EXECUTION_STATUSES.includes(value as ToolExecutionStatus);
}

export function isTerminalToolExecutionStatus(status: ToolExecutionStatus): boolean {
  return (TERMINAL_TOOL_EXECUTION_STATUSES as readonly ToolExecutionStatus[]).includes(status);
}

/** What one call came to. `interrupted` is not here: only startup recovery sets it. */
export type ToolExecutionOutcome =
  | { readonly status: "succeeded"; readonly resultChars: number; readonly truncated: boolean }
  | { readonly status: "rejected"; readonly reason: ToolRejectionReason }
  | { readonly status: "failed"; readonly code: ToolFailureCode }
  | { readonly status: "timed_out" }
  | { readonly status: "cancelled" };
