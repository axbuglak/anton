import {
  RepositoryError,
  assertValidNewTerminalToolExecution,
  assertValidNewToolExecution,
  assertValidToolExecutionFinish,
  type ChatRepositoryDeps,
  type NewTerminalToolExecution,
  type NewToolExecution,
  type PolicyOutcome,
  type ToolExecution,
  type ToolExecutionCompletion,
  type ToolExecutionFinish,
  type ToolExecutionRepository,
  type ToolExecutionStatus,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { readColumn, type SqlRow } from "./row-columns.js";
import { TOOL_EXECUTION_COLUMNS, mapToolExecutionRow } from "./tool-execution-mapper.js";

// Extended result codes of node:sqlite errors.
const SQLITE_CONSTRAINT_CHECK = 275;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

// Spelled out exactly like the partial index in migration 0003, so SQLite can use the index.
const RUNNING: ToolExecutionStatus = "running";

/** Startup recovery in one statement. Exported so a test can prove the partial index serves it. */
export const INTERRUPT_RUNNING_SQL = `UPDATE tool_executions SET status = 'interrupted', completed_at = ? WHERE status = '${RUNNING}' RETURNING id`;

function errorCodeOf(error: unknown): number | undefined {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number"
    ? error.errcode
    : undefined;
}

// A constraint the repository's own checks should have caught. It surfaces as a fixed
// repository error: the raw SQLite message names columns and could quote values.
function toRepositoryError(error: unknown): unknown {
  switch (errorCodeOf(error)) {
    case SQLITE_CONSTRAINT_UNIQUE:
      return new RepositoryError("duplicate_tool_execution");
    case SQLITE_CONSTRAINT_PRIMARYKEY:
    case SQLITE_CONSTRAINT_CHECK:
      return new RepositoryError("invalid_tool_execution");
    default:
      return error;
  }
}

interface NewRow {
  readonly id: string;
  readonly runId: string;
  readonly idempotencyKey: string;
  readonly toolId: string | null;
  readonly status: ToolExecutionStatus;
  readonly rejectionReason: string | null;
  readonly argumentsHash: string | null;
  readonly policy: PolicyOutcome | null;
  readonly startedAt: string;
  readonly completedAt: string | null;
}

export function createSqliteToolExecutionRepository(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): ToolExecutionRepository {
  const nowIso = (): string => deps.clock.now().toISOString();

  const runExists = db.prepare("SELECT 1 AS present FROM runs WHERE id = ?");
  const keyExists = db.prepare(
    "SELECT 1 AS present FROM tool_executions WHERE idempotency_key = ?",
  );
  const idExists = db.prepare("SELECT 1 AS present FROM tool_executions WHERE id = ?");
  const insertRow = db.prepare(
    `INSERT INTO tool_executions (
       id, run_id, idempotency_key, tool_id, status, rejection_reason,
       arguments_hash, policy_decision, policy_reason, started_at, completed_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectById = db.prepare(
    `SELECT ${TOOL_EXECUTION_COLUMNS} FROM tool_executions WHERE id = ?`,
  );
  const selectByRun = db.prepare(
    `SELECT ${TOOL_EXECUTION_COLUMNS} FROM tool_executions WHERE run_id = ? ORDER BY started_at ASC, id ASC`,
  );
  // The `AND status = 'running'` guard is the compare-and-set. Fields that belong to one
  // target status are written as given, NULL otherwise.
  const completeIfRunning = db.prepare(
    `UPDATE tool_executions SET
       status = ?, completed_at = ?, failure_code = ?, result_chars = ?, truncated = ?
     WHERE id = ? AND status = '${RUNNING}'`,
  );
  const interruptRunning = db.prepare(INTERRUPT_RUNNING_SQL);

  // Telemetry: the call already ran, so a failed audit write must not change its outcome.
  function auditRequested(execution: ToolExecution): void {
    const ordinal = Number(execution.idempotencyKey.split(":").at(-1));
    deps.audit?.recordTelemetry({
      type: "tool.requested",
      actor: "model",
      resourceType: "tool_execution",
      resourceId: execution.id,
      runId: execution.runId,
      metadata: { callOrdinal: Number.isSafeInteger(ordinal) && ordinal >= 0 ? ordinal : 0 },
    });
  }

  function auditExecuted(execution: ToolExecution): void {
    if (execution.status === "running") return;
    const started = Date.parse(execution.startedAt);
    const completed =
      execution.completedAt === null ? Number.NaN : Date.parse(execution.completedAt);
    deps.audit?.recordTelemetry({
      type: "tool.executed",
      actor: "system",
      resourceType: "tool_execution",
      resourceId: execution.id,
      runId: execution.runId,
      metadata: {
        ...(execution.toolId === null ? {} : { toolId: execution.toolId }),
        ...(execution.argumentsHash === null ? {} : { argumentsHash: execution.argumentsHash }),
        status: execution.status,
        ...(execution.rejectionReason === null
          ? {}
          : { rejectionReason: execution.rejectionReason }),
        ...(execution.failureCode === null ? {} : { failureCode: execution.failureCode }),
        ...(Number.isNaN(completed - started)
          ? {}
          : { durationMs: Math.max(0, completed - started) }),
        ...(execution.resultChars === null ? {} : { resultChars: execution.resultChars }),
        ...(execution.status === "succeeded" ? { truncated: execution.truncated } : {}),
      },
    });
  }

  function readExecution(id: string): ToolExecution {
    const row = selectById.get(id);
    if (row === undefined) {
      throw new RepositoryError("tool_execution_not_found", id);
    }
    return mapToolExecutionRow(row);
  }

  // Check order, shared with the in-memory fake: invalid_tool_execution, run_not_found, then
  // duplicate_tool_execution for the key, and invalid_tool_execution for a reused id. The UNIQUE
  // constraint is the backstop for a second writer on another connection.
  function insert(row: NewRow): ToolExecution {
    if (runExists.get(row.runId) === undefined) {
      throw new RepositoryError("run_not_found", row.runId);
    }
    if (keyExists.get(row.idempotencyKey) !== undefined) {
      throw new RepositoryError("duplicate_tool_execution");
    }
    if (idExists.get(row.id) !== undefined) {
      throw new RepositoryError("invalid_tool_execution");
    }
    try {
      insertRow.run(
        row.id,
        row.runId,
        row.idempotencyKey,
        row.toolId,
        row.status,
        row.rejectionReason,
        row.argumentsHash,
        row.policy?.decision ?? null,
        row.policy?.reason ?? null,
        row.startedAt,
        row.completedAt,
      );
    } catch (error) {
      throw toRepositoryError(error);
    }
    const inserted = readExecution(row.id);
    auditRequested(inserted);
    return inserted;
  }

  function begin(input: NewToolExecution): ToolExecution {
    assertValidNewToolExecution(input);
    return insert({
      id: input.id,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      toolId: input.toolId,
      status: "running",
      rejectionReason: null,
      argumentsHash: input.argumentsHash,
      policy: input.policy ?? null,
      startedAt: nowIso(),
      completedAt: null,
    });
  }

  function recordTerminal(input: NewTerminalToolExecution): ToolExecution {
    assertValidNewTerminalToolExecution(input);
    const now = nowIso();
    const { outcome } = input;
    const recorded = insert({
      id: input.id,
      runId: input.runId,
      idempotencyKey: input.idempotencyKey,
      toolId: input.toolId,
      status: outcome.status,
      rejectionReason: outcome.status === "rejected" ? outcome.reason : null,
      argumentsHash: input.argumentsHash,
      policy: input.policy ?? null,
      startedAt: now,
      completedAt: now,
    });
    auditExecuted(recorded);
    return recorded;
  }

  // Check order, shared with the in-memory fake: invalid_tool_execution, tool_execution_not_found,
  // then `stale` (a value) when the row is no longer running.
  function complete(id: string, finish: ToolExecutionFinish): ToolExecutionCompletion {
    assertValidToolExecutionFinish(finish);
    let changes;
    try {
      changes = completeIfRunning.run(
        finish.status,
        nowIso(),
        finish.status === "failed" ? finish.code : null,
        finish.status === "succeeded" ? finish.resultChars : null,
        finish.status === "succeeded" ? Number(finish.truncated) : 0,
        id,
      ).changes;
    } catch (error) {
      throw toRepositoryError(error);
    }
    const current = readExecution(id);
    if (Number(changes) !== 1) return { outcome: "stale", actualStatus: current.status };
    auditExecuted(current);
    return { outcome: "updated", execution: current };
  }

  function listByRun(runId: string): readonly ToolExecution[] {
    if (runExists.get(runId) === undefined) {
      throw new RepositoryError("run_not_found", runId);
    }
    return selectByRun.all(runId).map(mapToolExecutionRow);
  }

  return {
    begin,
    recordTerminal,
    complete,
    get: (id) => {
      const row: SqlRow | undefined = selectById.get(id);
      return row === undefined ? null : mapToolExecutionRow(row);
    },
    listByRun,
    // One statement: SQLite applies it all or not at all, so no row is left half recovered.
    interruptRunning: () => {
      const ids = interruptRunning
        .all(nowIso())
        .map((row) => readColumn(row, "id", z.string()))
        .sort();
      for (const id of ids) auditExecuted(readExecution(id));
      return ids;
    },
  };
}
