import {
  AUDIT_EVENT_TYPES,
  AUDIT_ACTORS,
  AUDIT_RESOURCE_TYPES,
  AuditError,
  DEFAULT_AUDIT_LIST_LIMIT,
  MAX_AUDIT_METADATA_CHARS,
  validateAuditQuery,
  validateNewAuditEvent,
  type AuditEvent,
  type AuditFailureReporter,
  type AuditLog,
  type AuditMetadata,
  type AuditPage,
  type AuditQuery,
  type AuditRetention,
  type Clock,
  type IdGenerator,
  type NewAuditEvent,
} from "@anton/domain";
import { z } from "zod";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "../chat/row-columns.js";

export interface SqliteAuditLogDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  /** Told the error code and event type of a failed telemetry write. Never the content. */
  readonly onFailure?: AuditFailureReporter;
}

/** The newest cutoff a prune accepts, relative to the injected clock. */
export const MIN_PRUNE_AGE_MS = 24 * 60 * 60 * 1000;
const PRUNE_BATCH_ROWS = 2000;

const COLUMNS =
  "seq, id, occurred_at, actor, event_type, resource_type, resource_id, run_id, metadata";

const metadataSchema = z
  .string()
  .max(MAX_AUDIT_METADATA_CHARS)
  .transform((text, context): AuditMetadata => {
    try {
      const parsed: unknown = JSON.parse(text);
      return z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).parse(parsed);
    } catch {
      context.addIssue({ code: "custom", message: "metadata" });
      return z.NEVER;
    }
  });

// Ordered and paged by `seq` alone: it is monotonic, so a clock jump can never skip a row.
// A cursor is a position by value, so a pruned row's cursor still continues after it.
const cursorSchema = z.strictObject({ s: z.number().int().min(1) });

function decodeCursor(raw: string): z.infer<typeof cursorSchema> {
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Falls through to the fixed error.
  }
  throw new AuditError("invalid_query");
}

function mapRow(row: SqlRow): AuditEvent {
  try {
    const runId = row["run_id"];
    return {
      seq: readColumn(row, "seq", z.number().int()),
      id: readColumn(row, "id", z.string()),
      occurredAt: readColumn(row, "occurred_at", isoUtcTimestampSchema),
      actor: readColumn(row, "actor", z.enum(AUDIT_ACTORS)),
      type: readColumn(row, "event_type", z.enum(AUDIT_EVENT_TYPES)),
      resourceType: readColumn(row, "resource_type", z.enum(AUDIT_RESOURCE_TYPES)),
      resourceId: readColumn(row, "resource_id", z.string()),
      runId: runId === null ? null : readColumn(row, "run_id", z.string()),
      metadata: readColumn(row, "metadata", metadataSchema),
    };
  } catch {
    // The row's content is never quoted.
    throw new AuditError("corrupt_row");
  }
}

/**
 * The SQLite audit log (ADR-0041). `record` validates first (so an invalid event never reaches
 * the table), then inserts one row. Inside a caller's transaction it joins it: a failure throws
 * and the caller's rollback removes the row with the state change. Outside one, the single
 * INSERT is its own atomic write.
 */
export function createSqliteAuditLog(
  db: SqliteDatabase,
  deps: SqliteAuditLogDeps,
): AuditLog & AuditRetention {
  const insert = db.prepare(
    `INSERT INTO audit_events
       (id, occurred_at, actor, event_type, resource_type, resource_id, run_id, metadata)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const openGate = db.prepare("UPDATE audit_retention_gate SET cutoff = ? WHERE id = 1");
  const closeGate = db.prepare("UPDATE audit_retention_gate SET cutoff = NULL WHERE id = 1");
  const removeBatch = db.prepare(
    `DELETE FROM audit_events WHERE seq IN
       (SELECT seq FROM audit_events WHERE occurred_at < ? ORDER BY seq LIMIT ?)`,
  );

  function record(input: NewAuditEvent): void {
    const event = validateNewAuditEvent(input);
    try {
      insert.run(
        deps.ids.next("aud"),
        deps.clock.now().toISOString(),
        event.actor,
        event.type,
        event.resourceType,
        event.resourceId,
        event.runId,
        JSON.stringify(event.metadata),
      );
    } catch {
      // A storage error can quote values: only the fixed code leaves.
      throw new AuditError("write_failed");
    }
  }

  function recordTelemetry(input: NewAuditEvent): void {
    try {
      record(input);
    } catch (error) {
      const code = error instanceof AuditError ? error.code : "write_failed";
      try {
        deps.onFailure?.(code, input.type);
      } catch {
        // A reporter must not turn telemetry into a failure.
      }
    }
  }

  function list(query: AuditQuery): AuditPage {
    validateAuditQuery(query);
    const limit = query.limit ?? DEFAULT_AUDIT_LIST_LIMIT;
    const descending = query.order === "desc";
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (query.runId !== undefined) {
      where.push("run_id = ?");
      params.push(query.runId);
    }
    if (query.type !== undefined) {
      where.push("event_type = ?");
      params.push(query.type);
    }
    if (query.from !== undefined) {
      where.push("occurred_at >= ?");
      params.push(query.from);
    }
    if (query.to !== undefined) {
      where.push("occurred_at <= ?");
      params.push(query.to);
    }
    if (query.cursor !== undefined) {
      const position = decodeCursor(query.cursor);
      where.push(descending ? "seq < ?" : "seq > ?");
      params.push(position.s);
    }
    const direction = descending ? "DESC" : "ASC";
    const sql = `SELECT ${COLUMNS} FROM audit_events
      ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
      ORDER BY seq ${direction} LIMIT ?`;
    // One extra row says whether another page exists.
    const rows = db.prepare(sql).all(...params, limit + 1);
    const page = rows.slice(0, limit);
    const hasMore = rows.length > limit;
    // One corrupt row must not fail the page: it is skipped and reported by seq only.
    const items: AuditEvent[] = [];
    const unreadable: number[] = [];
    for (const row of page) {
      try {
        items.push(mapRow(row));
      } catch {
        const seq = row["seq"];
        unreadable.push(typeof seq === "number" ? seq : 0);
      }
    }
    const lastSeq = page.at(-1)?.["seq"];
    return {
      items,
      unreadable,
      hasMore,
      nextCursor:
        hasMore && typeof lastSeq === "number"
          ? Buffer.from(JSON.stringify({ s: lastSeq })).toString("base64url")
          : null,
    };
  }

  // The gate is opened and closed inside each batch's transaction, so it is NULL whenever no
  // prune is running. Batches bound how long one transaction holds the write lock.
  function prune(olderThan: string): number {
    if (Number.isNaN(Date.parse(olderThan)) || new Date(olderThan).toISOString() !== olderThan) {
      throw new AuditError("invalid_query");
    }
    // A backwards clock jump or a bug must not wipe recent rows.
    if (Date.parse(olderThan) > deps.clock.now().getTime() - MIN_PRUNE_AGE_MS) {
      throw new AuditError("invalid_query");
    }
    let total = 0;
    for (;;) {
      const removed = withTransaction(db, () => {
        openGate.run(olderThan);
        const count = Number(removeBatch.run(olderThan, PRUNE_BATCH_ROWS).changes);
        closeGate.run();
        return count;
      });
      total += removed;
      if (removed < PRUNE_BATCH_ROWS) return total;
    }
  }

  return { record, recordTelemetry, list, prune };
}
