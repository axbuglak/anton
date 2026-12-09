import {
  CorruptRowError,
  TOOL_EXECUTION_STATUSES,
  TOOL_FAILURE_CODES,
  POLICY_DECISIONS,
  POLICY_REASON_CODES,
  isConsistentPolicyOutcome,
  TOOL_REJECTION_REASONS,
  type PolicyOutcome,
  type ToolExecution,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, rowIdOf, type SqlRow } from "./row-columns.js";

const idSchema = z.string().regex(/^exec_[A-Za-z0-9]{1,64}$/);
const runIdSchema = z.string().startsWith("run_");
const idempotencyKeySchema = z.string().min(1).max(100);
const toolIdSchema = z.string().min(1).max(64);
const statusSchema = z.enum(TOOL_EXECUTION_STATUSES);
const rejectionReasonSchema = z.enum(TOOL_REJECTION_REASONS);
const failureCodeSchema = z.enum(TOOL_FAILURE_CODES);
const argumentsHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const resultCharsSchema = z.number().int().nonnegative();
const policyDecisionSchema = z.enum(POLICY_DECISIONS);
const policyReasonSchema = z.enum(POLICY_REASON_CODES);
const truncatedSchema = z.union([z.literal(0), z.literal(1)]);

export const TOOL_EXECUTION_COLUMNS =
  "id, run_id, idempotency_key, tool_id, status, rejection_reason, failure_code, " +
  "arguments_hash, result_chars, truncated, policy_decision, policy_reason, started_at, completed_at";

/**
 * Reads one row. The table's CHECKs keep the fields of one status together, so a row that
 * breaks them was damaged outside the repository: it is corruption, named by id and column.
 */
export function mapToolExecutionRow(row: SqlRow): ToolExecution {
  const status = readColumn(row, "status", statusSchema);
  const execution: ToolExecution = {
    id: readColumn(row, "id", idSchema),
    runId: readColumn(row, "run_id", runIdSchema),
    idempotencyKey: readColumn(row, "idempotency_key", idempotencyKeySchema),
    toolId: readColumn(row, "tool_id", toolIdSchema.nullable()),
    status,
    rejectionReason: readColumn(row, "rejection_reason", rejectionReasonSchema.nullable()),
    failureCode: readColumn(row, "failure_code", failureCodeSchema.nullable()),
    argumentsHash: readColumn(row, "arguments_hash", argumentsHashSchema.nullable()),
    resultChars: readColumn(row, "result_chars", resultCharsSchema.nullable()),
    truncated: readColumn(row, "truncated", truncatedSchema) === 1,
    policy: readPolicy(row),
    startedAt: readColumn(row, "started_at", isoUtcTimestampSchema),
    completedAt: readColumn(row, "completed_at", isoUtcTimestampSchema.nullable()),
  };
  assertCoherent(row, execution);
  return execution;
}

function readPolicy(row: SqlRow): PolicyOutcome | null {
  const decision = readColumn(row, "policy_decision", policyDecisionSchema.nullable());
  const reason = readColumn(row, "policy_reason", policyReasonSchema.nullable());
  if (decision === null && reason === null) return null;
  if (decision === null || reason === null)
    throw new CorruptRowError(rowIdOf(row), "policy_reason");
  // A pair the engine can never produce means the row was damaged outside the repository.
  if (!isConsistentPolicyOutcome(decision, reason)) {
    throw new CorruptRowError(rowIdOf(row), "policy_reason");
  }
  return { decision, reason };
}

function assertCoherent(row: SqlRow, execution: ToolExecution): void {
  const { status } = execution;
  const coherence: readonly (readonly [string, boolean])[] = [
    ["completed_at", (status === "running") === (execution.completedAt === null)],
    ["rejection_reason", (status === "rejected") === (execution.rejectionReason !== null)],
    ["failure_code", (status === "failed") === (execution.failureCode !== null)],
    ["result_chars", (status === "succeeded") === (execution.resultChars !== null)],
    ["truncated", !execution.truncated || status === "succeeded"],
    ["arguments_hash", status === "rejected" || execution.argumentsHash !== null],
    ["tool_id", execution.toolId !== null || execution.rejectionReason === "unknown_tool"],
    // A call that policy did not allow never ran, so its row is a rejection.
    [
      "policy_decision",
      execution.policy?.decision === "allow" || execution.policy === null || status === "rejected",
    ],
  ];
  const broken = coherence.find(([, holds]) => !holds);
  if (broken !== undefined) {
    throw new CorruptRowError(rowIdOf(row), broken[0]);
  }
}
