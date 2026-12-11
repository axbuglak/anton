import {
  APPROVAL_ACTORS,
  APPROVAL_CHANNELS,
  APPROVAL_STATUSES,
  CorruptRowError,
  MAX_APPROVAL_SUMMARY_CHARS,
  PERMISSIONS,
  isSafeApprovalText,
  type Approval,
  type Permission,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, rowIdOf, type SqlRow } from "./row-columns.js";

const idSchema = z.string().regex(/^apr_[A-Za-z0-9]{1,64}$/);
const runIdSchema = z.string().regex(/^run_[A-Za-z0-9]{1,64}$/);
const executionIdSchema = z.string().regex(/^exec_[A-Za-z0-9]{1,64}$/);
const toolIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_.]*$/)
  .max(64);
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const statusSchema = z.enum(APPROVAL_STATUSES);
const actorSchema = z.enum(APPROVAL_ACTORS);
const channelSchema = z.enum(APPROVAL_CHANNELS);

export const APPROVAL_COLUMNS =
  "id, run_id, tool_execution_id, tool_id, tool_permissions, arguments_hash, summary, status, " +
  "created_at, expires_at, decided_at, decided_by, decided_channel, consumed_at";

export function serializePermissions(permissions: readonly Permission[]): string {
  return permissions.join(",");
}

function readPermissions(row: SqlRow): readonly Permission[] {
  const text = readColumn(row, "tool_permissions", z.string());
  if (text === "") return [];
  const names = text.split(",");
  const known = names.every(
    (name, index) =>
      (PERMISSIONS as readonly string[]).includes(name) &&
      (index === 0 || (names[index - 1] ?? "") < name),
  );
  if (!known) throw new CorruptRowError(rowIdOf(row), "tool_permissions");
  return names as Permission[];
}

/**
 * Reads one row. The table's CHECKs keep the fields of one status together, so a row that
 * breaks them was damaged outside the repository: it is corruption, named by id and column.
 */
export function mapApprovalRow(row: SqlRow): Approval {
  const approval: Approval = {
    id: readColumn(row, "id", idSchema),
    runId: readColumn(row, "run_id", runIdSchema),
    toolExecutionId: readColumn(row, "tool_execution_id", executionIdSchema.nullable()),
    toolId: readColumn(row, "tool_id", toolIdSchema),
    toolPermissions: readPermissions(row),
    argumentsHash: readColumn(row, "arguments_hash", hashSchema),
    summary: readColumn(row, "summary", z.string()),
    status: readColumn(row, "status", statusSchema),
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
    expiresAt: readColumn(row, "expires_at", isoUtcTimestampSchema),
    decidedAt: readColumn(row, "decided_at", isoUtcTimestampSchema.nullable()),
    decidedBy: readColumn(row, "decided_by", actorSchema.nullable()),
    decidedChannel: readColumn(row, "decided_channel", channelSchema.nullable()),
    consumedAt: readColumn(row, "consumed_at", isoUtcTimestampSchema.nullable()),
  };
  assertCoherent(row, approval);
  return approval;
}

function assertCoherent(row: SqlRow, approval: Approval): void {
  const { status } = approval;
  const coherence: readonly (readonly [string, boolean])[] = [
    ["summary", isSafeApprovalText(approval.summary, MAX_APPROVAL_SUMMARY_CHARS)],
    ["expires_at", approval.expiresAt > approval.createdAt],
    ["decided_by", (approval.decidedAt === null) === (approval.decidedBy === null)],
    ["consumed_at", (status === "consumed") === (approval.consumedAt !== null)],
    ["tool_execution_id", (approval.consumedAt === null) === (approval.toolExecutionId === null)],
    ["decided_at", status !== "pending" || approval.decidedAt === null],
    [
      "decided_at",
      !["approved", "rejected", "consumed"].includes(status) || approval.decidedAt !== null,
    ],
  ];
  const broken = coherence.find(([, holds]) => !holds);
  if (broken !== undefined) throw new CorruptRowError(rowIdOf(row), broken[0]);
}
