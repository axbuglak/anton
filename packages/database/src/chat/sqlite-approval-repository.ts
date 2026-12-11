import {
  APPROVAL_CHANNELS,
  APPROVAL_DECISION_STATUS,
  RepositoryError,
  assertApprovalId,
  assertValidConsumeInput,
  assertValidDecision,
  assertValidLookup,
  assertValidRunId,
  assertValidNewApproval,
  isApprovalStatus,
  type Approval,
  type ApprovalActor,
  type ApprovalChannel,
  type ApprovalChangeResult,
  type ApprovalConsumeRefusal,
  type ApprovalConsumeResult,
  type ApprovalDecision,
  type ApprovalRepository,
  type ChatRepositoryDeps,
  type ConsumeApprovalInput,
  type NewApproval,
  type ToolExecutionRepository,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction, withinTransaction } from "../with-transaction.js";
import { APPROVAL_COLUMNS, mapApprovalRow, serializePermissions } from "./approval-mapper.js";
import { readColumn, type SqlRow } from "./row-columns.js";

// Extended result codes of node:sqlite errors.
const SQLITE_CONSTRAINT_CHECK = 275;
const SQLITE_CONSTRAINT_PRIMARYKEY = 1555;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const SQLITE_CONSTRAINT_FOREIGNKEY = 787;

// Spelled out like the partial indexes in migration 0008, so SQLite can use them.
const OPEN_STATUSES_SQL = "('pending', 'approved')";
// The run-state rule (P5-03, ADR-0039): a decision is only taken while the run is paused for it,
// and an approval is consumed only by the run that was resumed from that pause.
const DECIDE_RUN_STATUS = "awaiting_approval";
const CONSUME_RUN_STATUS = "tool_running";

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
    case SQLITE_CONSTRAINT_PRIMARYKEY:
      return new RepositoryError("duplicate_approval");
    case SQLITE_CONSTRAINT_CHECK:
    case SQLITE_CONSTRAINT_FOREIGNKEY:
      return new RepositoryError("invalid_approval");
    default:
      return error;
  }
}

export function createSqliteApprovalRepository(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
  toolExecutions: ToolExecutionRepository,
): ApprovalRepository {
  const nowIso = (): string => deps.clock.now().toISOString();

  const runExists = db.prepare("SELECT 1 AS present FROM runs WHERE id = ?");
  const selectById = db.prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ?`);
  const selectOpen = db.prepare(
    `SELECT ${APPROVAL_COLUMNS} FROM approvals
     WHERE run_id = ? AND tool_id = ? AND arguments_hash = ? AND status IN ${OPEN_STATUSES_SQL}`,
  );
  const selectByRun = db.prepare(
    `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE run_id = ? ORDER BY created_at ASC, id ASC`,
  );
  const selectByStatus = db.prepare(
    `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE status = ?
     ORDER BY created_at ASC, id ASC LIMIT ?`,
  );
  const selectOpenByTool = db.prepare(
    `SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE tool_id = ? AND status IN ('pending', 'approved')
     ORDER BY created_at ASC, id ASC`,
  );
  const insertRow = db.prepare(
    `INSERT INTO approvals (
       id, run_id, tool_id, tool_permissions, arguments_hash, summary, status, created_at, expires_at
     ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  );
  // Each UPDATE below is a compare-and-swap: the WHERE clause names the status it expects, so
  // SQLite applies it to at most one of two racing callers and `changes` says who won.
  // RETURNING gives the row exactly as this statement left it, so the result cannot be a later
  // state written by someone else between the UPDATE and a separate read.
  const decideIfPending = db.prepare(
    `UPDATE approvals SET status = ?, decided_at = ?, decided_by = ?, decided_channel = ?
     WHERE id = ? AND status = 'pending' AND expires_at > ?
       AND EXISTS (SELECT 1 FROM runs WHERE runs.id = approvals.run_id
                   AND runs.status = '${DECIDE_RUN_STATUS}')
     RETURNING ${APPROVAL_COLUMNS}`,
  );
  const revokeIfOpen = db.prepare(
    `UPDATE approvals SET status = 'revoked' WHERE id = ? AND status IN ${OPEN_STATUSES_SQL}
     RETURNING ${APPROVAL_COLUMNS}`,
  );
  const expireIfOverdue = db.prepare(
    `UPDATE approvals SET status = 'expired'
     WHERE id = ? AND status IN ${OPEN_STATUSES_SQL} AND expires_at <= ?
     RETURNING ${APPROVAL_COLUMNS}`,
  );
  const runStatus = db.prepare("SELECT status FROM runs WHERE id = ?");
  const expireAllOverdue = db.prepare(
    `UPDATE approvals SET status = 'expired'
     WHERE status IN ${OPEN_STATUSES_SQL} AND expires_at <= ? RETURNING ${APPROVAL_COLUMNS}`,
  );
  const consumeIfApproved = db.prepare(
    `UPDATE approvals SET status = 'consumed', consumed_at = ?, tool_execution_id = ?
     WHERE id = ? AND status = 'approved' AND expires_at > ?`,
  );

  function isRunActive(runId: string): boolean {
    const row = runStatus.get(runId);
    const status = row === undefined ? undefined : readColumn(row, "status", z.string());
    return status === CONSUME_RUN_STATUS;
  }

  function readApproval(id: string): Approval {
    const row = selectById.get(id);
    if (row === undefined) throw new RepositoryError("approval_not_found", id);
    return mapApprovalRow(row);
  }

  function create(input: NewApproval): Approval {
    assertValidNewApproval(input, deps.clock.now().getTime());
    if (runExists.get(input.runId) === undefined) {
      throw new RepositoryError("run_not_found", input.runId);
    }
    // The audit row commits with the approval, or neither does (ADR-0041).
    return withinTransaction(db, () => {
      try {
        insertRow.run(
          input.id,
          input.runId,
          input.toolId,
          serializePermissions(input.toolPermissions),
          input.argumentsHash,
          input.summary,
          nowIso(),
          input.expiresAt,
        );
      } catch (error) {
        throw toRepositoryError(error);
      }
      const created = readApproval(input.id);
      audit(created, "approval.created", "system", {
        // The summary can quote user text: only its length is kept.
        summaryLength: created.summary.length,
        expiresAt: created.expiresAt,
      });
      return created;
    });
  }

  // Fail closed: a failed audit write throws inside the caller's transaction, so the status
  // change rolls back with it.
  function audit(
    approval: Approval,
    type:
      | "approval.created"
      | "approval.decided"
      | "approval.consumed"
      | "approval.expired"
      | "approval.revoked",
    actor: "user" | "system",
    extra: Readonly<Record<string, string | number | boolean>> = {},
  ): void {
    deps.audit?.record({
      type,
      actor,
      resourceType: "approval",
      resourceId: approval.id,
      runId: approval.runId,
      metadata: { toolId: approval.toolId, argumentsHash: approval.argumentsHash, ...extra },
    });
  }

  function auditChange(
    changed: ApprovalChangeResult,
    type: "approval.decided" | "approval.expired" | "approval.revoked",
    actor: "user" | "system",
    extra: Readonly<Record<string, string | number | boolean>> = {},
  ): ApprovalChangeResult {
    if (changed.outcome === "updated") audit(changed.approval, type, actor, extra);
    return changed;
  }

  // `returned` is the row the CAS statement itself produced, or undefined when it lost.
  function result(id: string, returned: unknown): ApprovalChangeResult {
    if (returned !== undefined) {
      return { outcome: "updated", approval: mapApprovalRow(returned as SqlRow) };
    }
    return { outcome: "stale", actualStatus: readApproval(id).status };
  }

  function decide(
    id: string,
    decision: ApprovalDecision,
    actor: ApprovalActor,
    channel?: ApprovalChannel,
  ): ApprovalChangeResult {
    assertApprovalId(id);
    assertValidDecision(decision, actor);
    if (channel !== undefined && !APPROVAL_CHANNELS.includes(channel)) {
      throw new RepositoryError("invalid_approval", id);
    }
    const now = nowIso();
    const status = APPROVAL_DECISION_STATUS[decision];
    return withinTransaction(db, () =>
      auditChange(
        result(id, decideIfPending.get(status, now, actor, channel ?? null, id, now)),
        "approval.decided",
        actor,
        { status, ...(channel === undefined ? {} : { channel }) },
      ),
    );
  }

  function revoke(id: string): ApprovalChangeResult {
    assertApprovalId(id);
    return withinTransaction(db, () =>
      auditChange(result(id, revokeIfOpen.get(id)), "approval.revoked", "system"),
    );
  }

  function expire(id: string): ApprovalChangeResult {
    assertApprovalId(id);
    return withinTransaction(db, () =>
      auditChange(result(id, expireIfOverdue.get(id, nowIso())), "approval.expired", "system"),
    );
  }

  function expireDue(): readonly string[] {
    // One transaction: the rows and their audit events are applied all or not at all.
    return withinTransaction(db, () => {
      const rows = expireAllOverdue.all(nowIso()).map(mapApprovalRow);
      for (const row of rows) audit(row, "approval.expired", "system");
      return rows.map((row) => row.id).sort();
    });
  }

  function consumeAndBeginExecution(input: ConsumeApprovalInput): ApprovalConsumeResult {
    assertValidConsumeInput(input);
    // BEGIN IMMEDIATE takes the write lock first, so the reads below cannot go stale before the
    // writes: another connection waits (busy timeout) and then sees `consumed`.
    // One clock read for the whole operation: a tick between the check and the write cannot turn
    // a refusal into a constraint error.
    const now = nowIso();
    return withTransaction<ApprovalConsumeResult>(db, () => {
      const row = selectById.get(input.approvalId);
      if (row === undefined) return { outcome: "refused", reason: "not_found" };
      const current = mapApprovalRow(row);
      const refusal = refusalFor(current, input, now, isRunActive(current.runId));
      if (refusal !== undefined) {
        return { outcome: "refused", reason: refusal, actualStatus: current.status };
      }
      // The execution row first: the approval's foreign key points at it. Any error here
      // (duplicate key, invalid row, missing run) rolls the whole transaction back.
      const execution = toolExecutions.begin(input.execution);
      const { changes } = consumeIfApproved.run(now, execution.id, current.id, now);
      if (Number(changes) !== 1) {
        // Cannot happen under the write lock; if it ever does, undo the execution row too.
        throw new RepositoryError("invalid_approval", current.id);
      }
      const consumed = readApproval(current.id);
      audit(consumed, "approval.consumed", "system", {
        executionId: execution.id,
        ...(consumed.decidedChannel === null ? {} : { channel: consumed.decidedChannel }),
      });
      return { outcome: "consumed", approval: consumed, execution };
    });
  }

  return {
    create,
    get: (id) => {
      assertApprovalId(id);
      const row = selectById.get(id);
      return row === undefined ? null : mapApprovalRow(row);
    },
    findOpen: (runId, toolId, argumentsHash) => {
      assertValidLookup(runId, toolId, argumentsHash);
      const row = selectOpen.get(runId, toolId, argumentsHash);
      return row === undefined ? null : mapApprovalRow(row);
    },
    listByRun: (runId) => {
      assertValidRunId(runId);
      if (runExists.get(runId) === undefined) throw new RepositoryError("run_not_found", runId);
      return selectByRun.all(runId).map(mapApprovalRow);
    },
    listByStatus: (status, limit) => {
      if (!isApprovalStatus(status) || !Number.isInteger(limit) || limit < 1 || limit > 200) {
        throw new RepositoryError("invalid_approval");
      }
      return selectByStatus.all(status, limit).map(mapApprovalRow);
    },
    listOpenByTool: (toolId) => {
      if (typeof toolId !== "string" || !/^[a-z][a-z0-9_.]{0,63}$/.test(toolId)) {
        throw new RepositoryError("invalid_approval");
      }
      return selectOpenByTool.all(toolId).map(mapApprovalRow);
    },
    decide,
    revoke,
    expire,
    expireDue,
    consumeAndBeginExecution,
  };
}

function refusalFor(
  current: Approval,
  input: ConsumeApprovalInput,
  now: string,
  runActive: boolean,
): ApprovalConsumeRefusal | undefined {
  if (current.status !== "approved") return "not_approved";
  if (current.expiresAt <= now) return "expired";
  if (current.toolId !== input.toolId || input.execution.toolId !== input.toolId) {
    return "tool_mismatch";
  }
  if (
    current.argumentsHash !== input.argumentsHash ||
    input.execution.argumentsHash !== input.argumentsHash
  ) {
    return "arguments_mismatch";
  }
  if (current.runId !== input.execution.runId) return "run_mismatch";
  if (!runActive) return "run_not_active";
  return undefined;
}
