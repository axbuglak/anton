import {
  MEMORY_ACTORS,
  MEMORY_CATEGORIES,
  MEMORY_CONFIDENCES,
  MEMORY_EVENT_KINDS,
  MEMORY_ORIGINS,
  MEMORY_REVIEW_STATUSES,
  MEMORY_SOURCE_TYPES,
  normalizeMemoryContent,
  MemoryRecordError,
  RepositoryError,
  isAllowedReviewTransition,
  memoryMatchKey,
  provenanceDefaults,
  resolvePageLimit,
  statusAfterEdit,
  type MemoryActor,
  type MemoryEvent,
  type MemoryEventKind,
  type MemoryListFilter,
  type MemoryRecord,
  type MemoryRepository,
  type MemoryRepositoryDeps,
  type MemoryReviewStatus,
  type MemorySearchHit,
  type MemoryStatusCounts,
  type NewMemory,
  type Page,
  type PageRequest,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "../chat/row-columns.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";

// Extended result codes of node:sqlite errors.
const SQLITE_CONSTRAINT_CHECK = 275;
const SQLITE_CONSTRAINT_UNIQUE = 2067;

const COLUMNS =
  "id, content, category, origin, confidence, review_status, source_type, source_ref, source_conversation_id, created_at, updated_at";
const MEMORY_ID_PATTERN = /^mem_[A-Za-z0-9]{1,64}$/;
const MAX_CURSOR_LENGTH = 512;
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/;

const hashSchema = z.string().length(64);
const cursorSchema = z.strictObject({
  createdAt: isoUtcTimestampSchema,
  id: z.string().regex(MEMORY_ID_PATTERN),
});

function mapMemoryRow(row: SqlRow): MemoryRecord {
  const sourceType = readColumn(row, "source_type", z.enum(MEMORY_SOURCE_TYPES));
  const ref = readColumn(row, "source_ref", z.string().min(1).max(1024));
  return {
    id: readColumn(row, "id", z.string().regex(MEMORY_ID_PATTERN)),
    content: readColumn(
      row,
      "content",
      z.string().refine((value) => normalizeMemoryContent(value) === value),
    ),
    category: readColumn(row, "category", z.enum(MEMORY_CATEGORIES)),
    origin: readColumn(row, "origin", z.enum(MEMORY_ORIGINS)),
    confidence: readColumn(row, "confidence", z.enum(MEMORY_CONFIDENCES)),
    reviewStatus: readColumn(row, "review_status", z.enum(MEMORY_REVIEW_STATUSES)),
    source: {
      type: sourceType,
      ref,
      conversationId:
        sourceType === "message"
          ? readColumn(row, "source_conversation_id", z.string().min(1).max(128))
          : null,
    },
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
    updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
  };
}

function mapEventRow(row: SqlRow): MemoryEvent {
  const status = z.enum(MEMORY_REVIEW_STATUSES).nullable();
  return {
    memoryId: readColumn(row, "memory_id", z.string()),
    kind: readColumn(row, "kind", z.enum(MEMORY_EVENT_KINDS)),
    actor: readColumn(row, "actor", z.enum(MEMORY_ACTORS)),
    fromStatus: readColumn(row, "from_status", status),
    toStatus: readColumn(row, "to_status", status),
    contentHash: readColumn(row, "content_hash", hashSchema.nullable()),
    previousContentHash: readColumn(row, "previous_content_hash", hashSchema.nullable()),
    at: readColumn(row, "at", isoUtcTimestampSchema),
  };
}

function encodeCursor(createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ createdAt, id }), "utf8").toString("base64url");
}

function decodeCursor(raw: string): { createdAt: string; id: string } {
  if (typeof raw !== "string" || raw.length > MAX_CURSOR_LENGTH || !BASE64URL_PATTERN.test(raw)) {
    throw new RepositoryError("invalid_cursor");
  }
  try {
    const parsed = cursorSchema.safeParse(
      JSON.parse(Buffer.from(raw, "base64url").toString("utf8")),
    );
    if (parsed.success) return parsed.data;
  } catch {
    // Falls through to the error below.
  }
  throw new RepositoryError("invalid_cursor");
}

function errorCodeOf(error: unknown): number | undefined {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number"
    ? error.errcode
    : undefined;
}

// A constraint the repository's own checks should have caught. The raw SQLite message names
// columns and could quote values, so it never leaves this file.
function toMemoryError(error: unknown): unknown {
  switch (errorCodeOf(error)) {
    case SQLITE_CONSTRAINT_UNIQUE:
      return new MemoryRecordError("duplicate_memory");
    case SQLITE_CONSTRAINT_CHECK:
      return new MemoryRecordError("invalid_memory");
    default:
      return error;
  }
}

/** One FTS5 phrase per term. A double quote inside a term is doubled, so it cannot end the phrase. */
function toMatchExpression(terms: readonly string[], joiner = " "): string {
  return terms.map((term) => `"${term.replaceAll("\0", "").replaceAll('"', '""')}"`).join(joiner);
}

function mapSearchRow(row: SqlRow): MemorySearchHit {
  return {
    id: readColumn(row, "id", z.string().regex(MEMORY_ID_PATTERN)),
    content: readColumn(row, "content", z.string()),
    category: readColumn(row, "category", z.enum(MEMORY_CATEGORIES)),
    origin: readColumn(row, "origin", z.enum(MEMORY_ORIGINS)),
    createdAt: readColumn(row, "created_at", isoUtcTimestampSchema),
    updatedAt: readColumn(row, "updated_at", isoUtcTimestampSchema),
    // bm25 is lower for a better match (negative); the API reports higher as better.
    score: -readColumn(row, "rank", z.number()),
  };
}

/** `db` must already be migrated (0005). */
export function createSqliteMemoryRepository(
  db: SqliteDatabase,
  deps: MemoryRepositoryDeps,
): MemoryRepository {
  const nowIso = (): string => deps.clock.now().toISOString();

  const insert = db.prepare(
    `INSERT INTO memories
       (id, content, match_key, category, origin, confidence, review_status, source_type,
        source_ref, source_conversation_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectById = db.prepare(`SELECT ${COLUMNS} FROM memories WHERE id = ?`);
  // Two statements so the first repeats the partial index predicate and uses that index.
  const selectActiveKeyed = db.prepare(
    `SELECT ${COLUMNS} FROM memories WHERE match_key = ? AND review_status != 'rejected' LIMIT 1`,
  );
  const selectRejectedKeyed = db.prepare(
    `SELECT ${COLUMNS} FROM memories WHERE match_key = ? AND review_status = 'rejected'
     ORDER BY created_at DESC, id DESC LIMIT 1`,
  );
  const selectActiveOther = db.prepare(
    "SELECT 1 AS present FROM memories WHERE match_key = ? AND review_status != 'rejected' AND id != ? LIMIT 1",
  );
  const updateEdit = db.prepare(
    `UPDATE memories SET content = ?, match_key = ?, category = ?, review_status = ?, updated_at = ?
     WHERE id = ?`,
  );
  const updateStatus = db.prepare(
    "UPDATE memories SET review_status = ?, updated_at = ? WHERE id = ? AND review_status = ?",
  );
  const deleteById = db.prepare("DELETE FROM memories WHERE id = ?");
  const insertEvent = db.prepare(
    `INSERT INTO memory_events
       (memory_id, kind, actor, from_status, to_status, content_hash, previous_content_hash, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const selectEvents = db.prepare(
    `SELECT memory_id, kind, actor, from_status, to_status, content_hash, previous_content_hash, at
     FROM memory_events WHERE memory_id = ? ORDER BY seq`,
  );
  const countStatus = db.prepare(
    "SELECT review_status, count(*) AS n FROM memories GROUP BY review_status",
  );
  // One statement per filter shape keeps every query on a static string.
  const listSql = (statusClause: string, categoryClause: string, afterClause: string): string =>
    `SELECT ${COLUMNS} FROM memories WHERE ${statusClause} AND ${categoryClause} AND ${afterClause}
     ORDER BY created_at DESC, id DESC LIMIT ?`;
  const searchMemories = db.prepare(
    `SELECT m.id, m.content, m.category, m.origin, m.created_at, m.updated_at, bm25(memories_fts) AS rank
     FROM memories_fts
     JOIN memories AS m ON m.seq = memories_fts.rowid
     WHERE memories_fts MATCH ?
     ORDER BY rank, m.created_at DESC, m.id DESC
     LIMIT ?`,
  );

  const selectAnyConfirmed = db.prepare(
    "SELECT 1 AS present FROM memories WHERE review_status = 'confirmed' LIMIT 1",
  );

  function readExisting(id: string): MemoryRecord {
    const row = selectById.get(id);
    if (row === undefined) throw new MemoryRecordError("memory_not_found");
    return mapMemoryRow(row);
  }

  function audit(
    memoryId: string,
    kind: MemoryEventKind,
    actor: MemoryActor,
    change: {
      from: MemoryReviewStatus | null;
      to: MemoryReviewStatus | null;
      hash: string | null;
      previousHash: string | null;
    },
  ): void {
    insertEvent.run(
      memoryId,
      kind,
      actor,
      change.from,
      change.to,
      change.hash,
      change.previousHash,
      nowIso(),
    );
  }

  function assertContent(content: string): void {
    // Repositories take text that `normalizeMemoryContent` already produced; anything else is a bug.
    if (normalizeMemoryContent(content) !== content) throw new MemoryRecordError("invalid_memory");
  }

  function keyOf(content: string): string {
    const key = memoryMatchKey(content);
    if (key === "") throw new MemoryRecordError("invalid_memory");
    return key;
  }

  return {
    create(input: NewMemory) {
      assertContent(input.content);
      if (
        !MEMORY_CATEGORIES.includes(input.category) ||
        !MEMORY_ORIGINS.includes(input.origin) ||
        !MEMORY_ACTORS.includes(input.actor)
      ) {
        throw new MemoryRecordError("invalid_memory");
      }
      const key = keyOf(input.content);
      const defaults = provenanceDefaults(input.origin);
      const id = deps.ids.next("mem");
      const now = nowIso();
      try {
        return withTransaction(db, () => {
          insert.run(
            id,
            input.content,
            key,
            input.category,
            input.origin,
            defaults.confidence,
            defaults.reviewStatus,
            input.source.type,
            input.source.ref,
            input.source.conversationId,
            now,
            now,
          );
          audit(id, "created", input.actor, {
            from: null,
            to: defaults.reviewStatus,
            hash: deps.hashContent(input.content),
            previousHash: null,
          });
          return readExisting(id);
        });
      } catch (error) {
        throw toMemoryError(error);
      }
    },

    get(id) {
      const row = selectById.get(id);
      return row === undefined ? null : mapMemoryRow(row);
    },

    list(filter: MemoryListFilter, request: PageRequest): Page<MemoryRecord> {
      const limit = resolvePageLimit(request.limit);
      const after = request.cursor === undefined ? undefined : decodeCursor(request.cursor);
      const statusClause =
        filter.status === undefined ? "review_status != 'rejected'" : "review_status = ?";
      const categoryClause = filter.category === undefined ? "1 = 1" : "category = ?";
      const afterClause = after === undefined ? "1 = 1" : "(created_at, id) < (?, ?)";
      const params: (string | number)[] = [];
      if (filter.status !== undefined) params.push(filter.status);
      if (filter.category !== undefined) params.push(filter.category);
      if (after !== undefined) params.push(after.createdAt, after.id);
      params.push(limit + 1);
      const rows = db.prepare(listSql(statusClause, categoryClause, afterClause)).all(...params);
      const items = rows.slice(0, limit).map(mapMemoryRow);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > limit && last !== undefined ? encodeCursor(last.createdAt, last.id) : null,
      };
    },

    findIdentical(content) {
      const key = memoryMatchKey(content);
      const row = selectActiveKeyed.get(key) ?? selectRejectedKeyed.get(key);
      return row === undefined ? null : mapMemoryRow(row);
    },

    edit(id, patch, actor) {
      if (patch.category !== undefined && !MEMORY_CATEGORIES.includes(patch.category)) {
        throw new MemoryRecordError("invalid_memory");
      }
      if (patch.content !== undefined) assertContent(patch.content);
      try {
        return withTransaction(db, () => {
          const current = readExisting(id);
          const contentChanged = patch.content !== undefined && patch.content !== current.content;
          const categoryChanged =
            patch.category !== undefined && patch.category !== current.category;
          if (!contentChanged && !categoryChanged) throw new MemoryRecordError("invalid_memory");
          const content = patch.content ?? current.content;
          // A rejected memory edited into a copy of an ACTIVE one fails too (the unique index
          // ignores rejected rows, so the rule is checked here, like the in-memory repository).
          if (contentChanged && selectActiveOther.get(keyOf(content), id) !== undefined) {
            throw new MemoryRecordError("duplicate_memory");
          }
          const status = contentChanged
            ? statusAfterEdit(current.reviewStatus, actor)
            : current.reviewStatus;
          updateEdit.run(
            content,
            keyOf(content),
            patch.category ?? current.category,
            status,
            nowIso(),
            id,
          );
          audit(id, "edited", actor, {
            from: current.reviewStatus,
            to: status,
            hash: deps.hashContent(content),
            previousHash: deps.hashContent(current.content),
          });
          return readExisting(id);
        });
      } catch (error) {
        throw toMemoryError(error);
      }
    },

    setReviewStatus(id, next, actor) {
      try {
        return withTransaction(db, () => {
          const current = readExisting(id);
          if (!isAllowedReviewTransition(current.reviewStatus, next)) {
            throw new MemoryRecordError("invalid_transition");
          }
          // Compare-and-set, though the IMMEDIATE transaction already holds the write lock.
          const changed = Number(
            updateStatus.run(next, nowIso(), id, current.reviewStatus).changes,
          );
          if (changed === 0) throw new MemoryRecordError("invalid_transition");
          audit(id, next === "confirmed" ? "confirmed" : "rejected", actor, {
            from: current.reviewStatus,
            to: next,
            hash: deps.hashContent(current.content),
            previousHash: null,
          });
          return readExisting(id);
        });
      } catch (error) {
        throw toMemoryError(error);
      }
    },

    delete(id, actor) {
      withTransaction(db, () => {
        const current = readExisting(id);
        deleteById.run(id);
        audit(id, "deleted", actor, {
          from: current.reviewStatus,
          to: null,
          hash: deps.hashContent(current.content),
          previousHash: null,
        });
      });
    },

    search(terms, limit): readonly MemorySearchHit[] {
      if (terms.length === 0 || limit < 1) return [];
      return searchMemories.all(toMatchExpression(terms), limit).map(mapSearchRow);
    },

    searchAny(terms, limit): readonly MemorySearchHit[] {
      if (terms.length === 0 || limit < 1) return [];
      return searchMemories.all(toMatchExpression(terms, " OR "), limit).map(mapSearchRow);
    },

    hasConfirmed(): boolean {
      return selectAnyConfirmed.get() !== undefined;
    },

    countByStatus(): MemoryStatusCounts {
      const counts: Record<MemoryReviewStatus, number> = {
        pending_review: 0,
        confirmed: 0,
        rejected: 0,
      };
      for (const row of countStatus.all()) {
        counts[readColumn(row, "review_status", z.enum(MEMORY_REVIEW_STATUSES))] = readColumn(
          row,
          "n",
          z.number(),
        );
      }
      return counts;
    },

    listEvents(memoryId) {
      return selectEvents.all(memoryId).map(mapEventRow);
    },
  };
}
