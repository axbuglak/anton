import {
  MAX_INDEXED_PATH_CHARS,
  MAX_INDEXED_TITLE_CHARS,
  NOTE_INDEX_ERROR_CODES,
  NOTE_INDEX_STATUSES,
  type ChunkSearchHit,
  type NoteIndexRecord,
  type NoteIndexStore,
  type NoteIndexStoreDeps,
  type PassageHit,
} from "@anton/domain";
import { z } from "zod";
import { isoUtcTimestampSchema, readColumn, type SqlRow } from "../chat/row-columns.js";
import type { SqliteDatabase } from "../sqlite-database.js";
import { withTransaction } from "../with-transaction.js";

/** Tokens around a match in a snippet. The service cuts the text again to a character bound. */
const SNIPPET_TOKENS = 24;
const SNIPPET_ELLIPSIS = "…";
// Column weights for bm25: a match in the title or the heading path counts for more than one in
// the body. The order is the column order of the FTS table (text, title, heading_path).
const BM25_WEIGHTS = "1.0, 3.0, 2.0";
const NOTE_COLUMNS =
  "path, content_hash, title, mtime, status, error_code, indexed_at, index_version" as const;

const hashSchema = z.string().length(64);

function mapNoteRow(row: SqlRow): NoteIndexRecord {
  return {
    path: readColumn(row, "path", z.string().min(1).max(MAX_INDEXED_PATH_CHARS)),
    contentHash: readColumn(row, "content_hash", hashSchema.nullable()),
    title: readColumn(row, "title", z.string().max(MAX_INDEXED_TITLE_CHARS).nullable()),
    mtime: readColumn(row, "mtime", isoUtcTimestampSchema),
    status: readColumn(row, "status", z.enum(NOTE_INDEX_STATUSES)),
    errorCode: readColumn(row, "error_code", z.enum(NOTE_INDEX_ERROR_CODES).nullable()),
    indexedAt: readColumn(row, "indexed_at", isoUtcTimestampSchema),
    indexVersion: readColumn(row, "index_version", z.number().int().min(0)),
  };
}

function mapHitRow(row: SqlRow): ChunkSearchHit {
  const rank = readColumn(row, "rank", z.number());
  return {
    chunkId: readColumn(row, "id", z.string().startsWith("chk_")),
    path: readColumn(row, "note_path", z.string()),
    title: readColumn(row, "title", z.string().nullable()),
    headingPath: readColumn(row, "heading_path", z.string()),
    snippet: readColumn(row, "snippet", z.string()),
    // bm25 is lower for a better match (negative); the API reports higher as better.
    score: -rank,
  };
}

function mapPassageRow(row: SqlRow): PassageHit {
  return {
    chunkId: readColumn(row, "id", z.string().startsWith("chk_")),
    path: readColumn(row, "note_path", z.string()),
    title: readColumn(row, "title", z.string().nullable()),
    headingPath: readColumn(row, "heading_path", z.string()),
    text: readColumn(row, "text", z.string()),
    startOffset: readColumn(row, "start_offset", z.number().int().min(0)),
    endOffset: readColumn(row, "end_offset", z.number().int().min(0)),
    contentHash: readColumn(row, "content_hash", hashSchema),
    modifiedAt: readColumn(row, "mtime", isoUtcTimestampSchema),
    score: -readColumn(row, "rank", z.number()),
  };
}

// NUL ends an FTS5 string early ("unterminated string"), so it never reaches the expression.

/** The same quoting, joined with OR: a chunk qualifies when it holds any term. */
function toAnyMatchExpression(terms: readonly string[]): string {
  return terms.map((term) => `"${term.replaceAll("\0", "").replaceAll('"', '""')}"`).join(" OR ");
}

/** One FTS5 phrase per term. A double quote inside a term is doubled, so it cannot end the phrase. */
function toMatchExpression(terms: readonly string[]): string {
  return terms.map((term) => `"${term.replaceAll("\0", "").replaceAll('"', '""')}"`).join(" ");
}

export function createSqliteNoteIndexStore(
  db: SqliteDatabase,
  deps: NoteIndexStoreDeps,
): NoteIndexStore {
  const nowIso = (): string => deps.clock.now().toISOString();

  const selectNote = db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes WHERE path = ?`);
  const selectAll = db.prepare(`SELECT ${NOTE_COLUMNS} FROM notes ORDER BY path`);
  const countNotes = db.prepare("SELECT status, count(*) AS n FROM notes GROUP BY status");
  const countChunks = db.prepare("SELECT count(*) AS n FROM note_chunks");
  const deleteChunks = db.prepare("DELETE FROM note_chunks WHERE note_path = ?");
  const upsertNote = db.prepare(
    `INSERT INTO notes (path, content_hash, title, mtime, status, error_code, indexed_at, index_version)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (path) DO UPDATE SET
       content_hash = excluded.content_hash, title = excluded.title, mtime = excluded.mtime,
       status = excluded.status, error_code = excluded.error_code, indexed_at = excluded.indexed_at,
       index_version = excluded.index_version`,
  );
  const insertChunk = db.prepare(
    `INSERT INTO note_chunks
       (id, note_path, title, heading_path, start_offset, end_offset, content_hash, text)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const markStale = db.prepare(
    "UPDATE notes SET error_code = ?, indexed_at = ? WHERE path = ? AND status = 'indexed'",
  );
  const touchNote = db.prepare("UPDATE notes SET mtime = ? WHERE path = ?");
  const deleteNote = db.prepare("DELETE FROM notes WHERE path = ?");
  const searchChunks = db.prepare(
    `SELECT c.id, c.note_path, c.title, c.heading_path,
            snippet(note_chunks_fts, -1, '', '', '${SNIPPET_ELLIPSIS}', ${String(SNIPPET_TOKENS)}) AS snippet,
            bm25(note_chunks_fts, ${BM25_WEIGHTS}) AS rank
     FROM note_chunks_fts
     JOIN note_chunks AS c ON c.seq = note_chunks_fts.rowid
     WHERE note_chunks_fts MATCH ?
     ORDER BY rank, c.note_path, c.start_offset, c.id
     LIMIT ?`,
  );

  // A note whose last read failed (a transient error keeps its older chunks, marked with an error
  // code) is left out: automatic injection of stale text from a note that is now unreadable is not
  // acceptable. The explicit `search` tool still finds it.
  const searchPassages = db.prepare(
    `SELECT c.id, c.note_path, c.title, c.heading_path, c.text, c.start_offset, c.end_offset,
            c.content_hash, n.mtime AS mtime, bm25(note_chunks_fts, ${BM25_WEIGHTS}) AS rank
     FROM note_chunks_fts
     JOIN note_chunks AS c ON c.seq = note_chunks_fts.rowid
     JOIN notes AS n ON n.path = c.note_path
     WHERE note_chunks_fts MATCH ? AND n.status = 'indexed' AND n.error_code IS NULL
     ORDER BY rank, c.note_path, c.start_offset, c.id
     LIMIT ?`,
  );

  return {
    get(path) {
      const row = selectNote.get(path);
      return row === undefined ? null : mapNoteRow(row);
    },

    list() {
      return selectAll.all().map(mapNoteRow);
    },

    stats() {
      const counts = new Map<string, number>();
      for (const row of countNotes.all()) {
        counts.set(readColumn(row, "status", z.string()), readColumn(row, "n", z.number()));
      }
      const chunkRow = countChunks.get();
      return {
        indexedNotes: counts.get("indexed") ?? 0,
        failedNotes: counts.get("failed") ?? 0,
        chunks: chunkRow === undefined ? 0 : readColumn(chunkRow, "n", z.number()),
      };
    },

    replaceNote(write) {
      withTransaction(db, () => {
        deleteChunks.run(write.path);
        upsertNote.run(
          write.path,
          write.contentHash,
          write.title,
          write.mtime,
          "indexed",
          null,
          nowIso(),
          write.indexVersion,
        );
        for (const chunk of write.chunks) {
          insertChunk.run(
            chunk.id,
            write.path,
            write.title,
            chunk.headingPath,
            chunk.startOffset,
            chunk.endOffset,
            chunk.contentHash,
            chunk.text,
          );
        }
      });
    },

    recordFailure(failure) {
      withTransaction(db, () => {
        if (
          failure.keepChunks === true &&
          Number(markStale.run(failure.errorCode, nowIso(), failure.path).changes) > 0
        ) {
          return;
        }
        deleteChunks.run(failure.path);
        upsertNote.run(
          failure.path,
          null,
          null,
          failure.mtime,
          "failed",
          failure.errorCode,
          nowIso(),
          0,
        );
      });
    },

    touch(path, mtime) {
      touchNote.run(mtime, path);
    },

    removeNote(path) {
      return withTransaction(db, () => {
        deleteChunks.run(path);
        return Number(deleteNote.run(path).changes) > 0;
      });
    },

    search(terms, limit) {
      if (terms.length === 0 || limit < 1) {
        return [];
      }
      return searchChunks.all(toMatchExpression(terms), limit).map(mapHitRow);
    },

    searchPassages(terms, limit) {
      if (terms.length === 0 || limit < 1) {
        return [];
      }
      return searchPassages.all(toAnyMatchExpression(terms), limit).map(mapPassageRow);
    },
  };
}
