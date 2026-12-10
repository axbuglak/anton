import {
  RepositoryError,
  RECONCILED_RUN_STATUSES,
  RUN_STATUSES,
  TRANSIENT_RUN_STATUSES,
  assertRunTransition,
  assertValidNewRun,
  assertValidRunChange,
  assertValidRunSources,
  isTerminalRunStatus,
  type ChatRepositoryDeps,
  type NewRun,
  type NewRunSource,
  type Run,
  type RunChange,
  type RunRepository,
  type RunSource,
  type RunStatus,
  type RunTransitionReason,
  type RunTransitionRecord,
  type RunTransitionResult,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";
import {
  RUN_COLUMNS,
  TRANSITION_COLUMNS,
  mapRunRow,
  mapSourceRow,
  mapTransitionRow,
} from "./run-mapper.js";
import { readColumn, type SqlRow } from "./row-columns.js";

const FIRST_SEQUENCE = 1;
const SQLITE_CONSTRAINT_UNIQUE = 2067;
const statusSchema = z.enum(RUN_STATUSES);

// Spelled out exactly like the partial index in migration 0002, so SQLite can use the index.
const RECONCILED_LIST = RECONCILED_RUN_STATUSES.map((status) => `'${status}'`).join(", ");
const TRANSIENT_LIST = TRANSIENT_RUN_STATUSES.map((status) => `'${status}'`).join(", ");

/** The lookup behind `findActiveByConversation`. Exported so a test can prove the partial index serves it. */
export const SELECT_ACTIVE_RUN_SQL = `SELECT ${RUN_COLUMNS} FROM runs WHERE conversation_id = ? AND status IN (${TRANSIENT_LIST})`;

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && "errcode" in error && error.errcode === SQLITE_CONSTRAINT_UNIQUE;
}

export function createSqliteRunRepository(
  db: SqliteDatabase,
  deps: ChatRepositoryDeps,
): RunRepository {
  const nowIso = (): string => deps.clock.now().toISOString();

  const conversationExists = db.prepare("SELECT 1 AS present FROM conversations WHERE id = ?");
  const runExists = db.prepare("SELECT 1 AS present FROM runs WHERE id = ?");
  const messageRole = db.prepare("SELECT role FROM messages WHERE id = ? AND conversation_id = ?");
  const insertRun = db.prepare(
    `INSERT INTO runs (id, conversation_id, status, provider_id, model_id, started_at, updated_at)
     VALUES (?, ?, 'received', ?, ?, ?, ?)`,
  );
  const selectById = db.prepare(`SELECT ${RUN_COLUMNS} FROM runs WHERE id = ?`);
  const selectActive = db.prepare(SELECT_ACTIVE_RUN_SQL);
  // `awaiting_approval` is not here: that run waits for a person and survives a restart (ADR-0039).
  const selectAwaiting = db.prepare(
    `SELECT ${RUN_COLUMNS} FROM runs WHERE status = 'awaiting_approval' ORDER BY started_at, id`,
  );
  const selectAllActive = db.prepare(
    `SELECT id, status FROM runs WHERE status IN (${RECONCILED_LIST}) ORDER BY id`,
  );
  // The `AND status = ?` guard is the compare-and-set. COALESCE links a message once.
  // Fields that belong to one target status are written as given, NULL otherwise.
  const updateIfStatus = db.prepare(
    `UPDATE runs SET
       status = ?, updated_at = ?, completed_at = ?,
       error_code = ?, error_retryable = ?, finish_reason = ?,
       input_tokens = ?, output_tokens = ?, cost_usd = ?,
       user_message_id = COALESCE(user_message_id, ?),
       assistant_message_id = COALESCE(assistant_message_id, ?)
     WHERE id = ? AND status = ?`,
  );
  const interruptIfStatus = db.prepare(
    `UPDATE runs SET status = 'interrupted', updated_at = ?, completed_at = ?
     WHERE id = ? AND status = ?`,
  );
  const lastSequence = db.prepare(
    "SELECT COALESCE(MAX(sequence), 0) AS last FROM run_transitions WHERE run_id = ?",
  );
  const insertTransition = db.prepare(
    `INSERT INTO run_transitions (run_id, sequence, from_status, to_status, at, reason)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const selectTransitions = db.prepare(
    `SELECT ${TRANSITION_COLUMNS} FROM run_transitions WHERE run_id = ? ORDER BY sequence ASC`,
  );

  const insertSource = db.prepare(
    `INSERT INTO run_sources (run_id, ordinal, source_type, source_ref, chunk_id, content_hash)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const selectSources = db.prepare(
    `SELECT run_id, ordinal, source_type, source_ref, chunk_id, content_hash
     FROM run_sources WHERE run_id = ? ORDER BY ordinal ASC`,
  );
  const countSources = db.prepare("SELECT count(*) AS n FROM run_sources WHERE run_id = ?");

  function appendTransition(
    runId: string,
    from: RunStatus | null,
    to: RunStatus,
    at: string,
    reason: RunTransitionReason,
  ): void {
    const previous = readColumn(lastSequence.get(runId) ?? {}, "last", z.number().int());
    insertTransition.run(runId, previous + FIRST_SEQUENCE, from, to, at, reason);
  }

  function auditFinished(run: Run, reason: RunTransitionReason): void {
    if (!isTerminalRunStatus(run.status)) return;
    deps.audit?.recordTelemetry({
      type: "run.finished",
      actor: "system",
      resourceType: "run",
      resourceId: run.id,
      runId: run.id,
      metadata: { status: run.status, reason },
    });
  }

  function readRun(id: string): Run {
    const row = selectById.get(id);
    if (row === undefined) {
      throw new RepositoryError("run_not_found", id);
    }
    return mapRunRow(row);
  }

  // Check order, shared with the in-memory fake: invalid_run, conversation_not_found,
  // then the id check (`invalid_run`) and `run_already_active`. The partial unique index
  // is the backstop for a second writer on another connection.
  function create(input: NewRun): Run {
    assertValidNewRun(input);
    return withTransaction(db, () => {
      if (conversationExists.get(input.conversationId) === undefined) {
        throw new RepositoryError("conversation_not_found", input.conversationId);
      }
      if (runExists.get(input.id) !== undefined) {
        throw new RepositoryError("invalid_run");
      }
      if (selectActive.get(input.conversationId) !== undefined) {
        throw new RepositoryError("run_already_active");
      }
      const now = nowIso();
      try {
        insertRun.run(input.id, input.conversationId, input.providerId, input.modelId, now, now);
      } catch (error) {
        throw isUniqueViolation(error) ? new RepositoryError("run_already_active") : error;
      }
      appendTransition(input.id, null, "received", now, "accepted");
      const created = readRun(input.id);
      // Telemetry: a failed audit write must not stop a run from starting (ADR-0041).
      deps.audit?.recordTelemetry({
        type: "run.started",
        actor: "user",
        resourceType: "run",
        resourceId: created.id,
        runId: created.id,
        metadata: { conversationId: created.conversationId },
      });
      deps.audit?.recordTelemetry({
        type: "model.used",
        actor: "system",
        resourceType: "run",
        resourceId: created.id,
        runId: created.id,
        metadata: {
          providerId: created.providerId,
          ...(created.modelId === null ? {} : { modelId: created.modelId }),
        },
      });
      return created;
    });
  }

  // The role is checked too: a run's user link must be a user message, its answer an assistant one.
  function assertLinkable(conversationId: string, change: RunChange): void {
    const links = [
      { messageId: change.userMessageId, role: "user" },
      { messageId: change.assistantMessageId, role: "assistant" },
    ] as const;
    for (const { messageId, role } of links) {
      if (
        messageId !== undefined &&
        messageRole.get(messageId, conversationId)?.["role"] !== role
      ) {
        throw new RepositoryError("invalid_run");
      }
    }
  }

  // Check order, shared with the in-memory fake: invalid_run, run_not_found,
  // illegal_run_transition, stale (a value), then invalid_run for a message link
  // that is not a message of this conversation with the right role. One transaction: the run row and its
  // history row commit or roll back together.
  function transition(runId: string, change: RunChange): RunTransitionResult {
    assertValidRunChange(change);
    return withTransaction(db, () => {
      const row = selectById.get(runId);
      if (row === undefined) {
        throw new RepositoryError("run_not_found", runId);
      }
      const current = mapRunRow(row);
      assertRunTransition(change.expected, change.next);
      if (current.status !== change.expected) {
        return { outcome: "stale", actualStatus: current.status };
      }
      assertLinkable(current.conversationId, change);
      const now = nowIso();
      const changes = updateIfStatus.run(
        change.next,
        now,
        isTerminalRunStatus(change.next) ? now : null,
        change.error?.code ?? null,
        change.error === undefined ? null : Number(change.error.retryable),
        change.finishReason ?? null,
        change.usage?.inputTokens ?? null,
        change.usage?.outputTokens ?? null,
        change.usage?.costUsd ?? null,
        change.userMessageId ?? null,
        change.assistantMessageId ?? null,
        runId,
        change.expected,
      ).changes;
      if (Number(changes) !== 1) {
        // Unreachable under the write lock; a loud failure beats a silent lost update.
        throw new RepositoryError("invalid_run");
      }
      appendTransition(runId, change.expected, change.next, now, change.reason);
      const updated = readRun(runId);
      auditFinished(updated, change.reason);
      if (change.error !== undefined) {
        deps.audit?.recordTelemetry({
          type: "error.recorded",
          actor: "system",
          resourceType: "run",
          resourceId: runId,
          runId,
          metadata: { code: change.error.code, retryable: change.error.retryable },
        });
      }
      return { outcome: "updated", run: updated };
    });
  }

  function listTransitions(runId: string): readonly RunTransitionRecord[] {
    if (runExists.get(runId) === undefined) {
      throw new RepositoryError("run_not_found", runId);
    }
    return selectTransitions.all(runId).map(mapTransitionRow);
  }

  function interruptUnfinished(): readonly string[] {
    return withTransaction(db, () => {
      const now = nowIso();
      const interrupted: string[] = [];
      for (const row of selectAllActive.all()) {
        const id = readColumn(row, "id", z.string());
        const status = readColumn(row, "status", statusSchema);
        interruptIfStatus.run(now, now, id, status);
        appendTransition(id, status, "interrupted", now, "server_restart");
        auditFinished(readRun(id), "server_restart");
        interrupted.push(id);
      }
      return interrupted;
    });
  }

  function recordSources(runId: string, entries: readonly NewRunSource[]): void {
    assertValidRunSources(entries);
    withTransaction(db, () => {
      if (runExists.get(runId) === undefined) {
        throw new RepositoryError("run_not_found", runId);
      }
      // Recorded once, at the start of a run: a second call is a caller bug, not an append.
      if (readColumn(countSources.get(runId) ?? {}, "n", z.number().int()) > 0) {
        throw new RepositoryError("invalid_run");
      }
      entries.forEach((entry, index) => {
        insertSource.run(
          runId,
          index + FIRST_SEQUENCE,
          entry.sourceType,
          entry.sourceRef,
          entry.chunkId,
          entry.contentHash,
        );
      });
    });
  }

  function listSources(runId: string): readonly RunSource[] {
    if (runExists.get(runId) === undefined) {
      throw new RepositoryError("run_not_found", runId);
    }
    return selectSources.all(runId).map(mapSourceRow);
  }

  return {
    create,
    get: (id) => {
      const row: SqlRow | undefined = selectById.get(id);
      return row === undefined ? null : mapRunRow(row);
    },
    transition,
    listTransitions,
    findActiveByConversation: (conversationId) => {
      const row = selectActive.get(conversationId);
      return row === undefined ? null : mapRunRow(row);
    },
    interruptUnfinished,
    listAwaitingApproval: () => selectAwaiting.all().map(mapRunRow),
    recordSources,
    listSources,
  };
}
