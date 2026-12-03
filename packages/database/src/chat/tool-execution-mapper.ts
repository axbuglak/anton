import {
  CorruptRowError,
  TOOL_EXECUTION_STATUSES,
  TOOL_FAILURE_CODES,
  TOOL_REJECTION_REASONS,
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
const truncatedSchema = z.union([z.literal(0), z.literal(1)]);

export const TOOL_EXECUTION_COLUMNS =
  "id, run_id, idempotency_key, tool_id, status, rejection_reason, failure_code, " +
  "arguments_hash, result_chars, truncated, started_at, completed_at";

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
    startedAt: readColumn(row, "started_at", isoUtcTimestampSchema),
    completedAt: readColumn(row, "completed_at", isoUtcTimestampSchema.nullable()),
  };
  assertCoherent(row, execution);
  return execution;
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
  ];
  const broken = coherence.find(([, holds]) => !holds);
  if (broken !== undefined) {
    throw new CorruptRowError(rowIdOf(row), broken[0]);
  }
}
