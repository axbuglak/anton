-- 0004: note index (P4-03, spec 7.7, ADR-0030).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- Everything here is a DERIVED CACHE of the Obsidian vault. The vault stays the source of
-- truth: emptying these tables (or dropping and recreating them from this file) and
-- reindexing must give the same search results. Nothing else references them.
--
-- `notes` has one row per vault note that was seen. A row is `indexed` (the content hash is
-- stored and the chunks exist) or `failed` (a fixed error code, no hash, no chunks). An error
-- code is a short fixed word, never note text, a path or an OS message. An `indexed` row may also
-- carry an error code: the last read failed transiently and the older chunks were kept (stale).
-- `index_version` is the version of the analyzer, chunk options and tokenizer that produced the
-- chunks (owned by packages/memory). A different version means the note is re-indexed.
--
-- `note_chunks` holds the chunk text (that is what the index is for) and a copy of the note title,
-- so FTS5 can index the title next to the chunk. Chunk ids shift when an edit moves offsets
-- (ADR-0029), so a note's chunks are always replaced as a set, inside one transaction.
--
-- `note_chunks_fts` is an external-content FTS5 table: it stores only the index, and the two
-- triggers keep it in step with `note_chunks`. Tokenizer: unicode61 with remove_diacritics 2
-- (ADR-0030): case folding for Latin and Cyrillic, and `a` matches `ä`, but `ss` does not match `ß`.
--
-- Timestamps follow the rule of 0001: SQLite parses the value and formatting it back must give
-- the same text. IS, not =, because an unparsable value gives NULL and a CHECK passes on NULL.
-- The error code list repeats the list in packages/database/src/memory (a migration must not
-- import code). A test fails when one side changes without the other.

CREATE TABLE notes (
  path TEXT NOT NULL PRIMARY KEY CHECK (length(path) BETWEEN 1 AND 1024),
  content_hash TEXT NULL CHECK (content_hash IS NULL OR length(content_hash) = 64),
  title TEXT NULL CHECK (title IS NULL OR length(title) <= 500),
  -- The modification time the vault reported when the note was last read.
  mtime TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', mtime) IS mtime),
  status TEXT NOT NULL CHECK (status IN ('indexed', 'failed')),
  error_code TEXT NULL CHECK (error_code IS NULL OR error_code IN (
    'too_large', 'read_failed', 'analysis_failed', 'store_failed'
  )),
  indexed_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', indexed_at) IS indexed_at),
  index_version INTEGER NOT NULL CHECK (typeof(index_version) = 'integer' AND index_version >= 0),
  -- indexed: a hash. failed: an error and no hash.
  CHECK (
    (status IS 'indexed' AND content_hash IS NOT NULL)
    OR (status IS 'failed' AND content_hash IS NULL AND error_code IS NOT NULL)
  )
);

CREATE TABLE note_chunks (
  -- A rowid alias: FTS5 addresses its documents by it.
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE CHECK (id GLOB 'chk_?*'),
  -- RESTRICT: removing a note must remove its chunks first, so the FTS delete trigger runs.
  note_path TEXT NOT NULL REFERENCES notes (path) ON DELETE RESTRICT,
  title TEXT NULL,
  heading_path TEXT NOT NULL,
  start_offset INTEGER NOT NULL CHECK (typeof(start_offset) = 'integer' AND start_offset >= 0),
  end_offset INTEGER NOT NULL CHECK (typeof(end_offset) = 'integer' AND end_offset >= start_offset),
  content_hash TEXT NOT NULL CHECK (length(content_hash) = 64),
  text TEXT NOT NULL
);

-- Replacing or removing a note finds its chunks by path, and results tie-break on the offset.
CREATE INDEX note_chunks_by_note ON note_chunks (note_path, start_offset);

CREATE VIRTUAL TABLE note_chunks_fts USING fts5(
  text,
  title,
  heading_path,
  content = 'note_chunks',
  content_rowid = 'seq',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER note_chunks_after_insert AFTER INSERT ON note_chunks BEGIN
  INSERT INTO note_chunks_fts (rowid, text, title, heading_path)
  VALUES (new.seq, new.text, new.title, new.heading_path);
END;

-- Chunks are replaced, never edited: an UPDATE would leave the FTS index out of step.
CREATE TRIGGER note_chunks_no_update BEFORE UPDATE ON note_chunks BEGIN
  SELECT RAISE(ABORT, 'note_chunks rows are immutable');
END;

CREATE TRIGGER note_chunks_after_delete AFTER DELETE ON note_chunks BEGIN
  INSERT INTO note_chunks_fts (note_chunks_fts, rowid, text, title, heading_path)
  VALUES ('delete', old.seq, old.text, old.title, old.heading_path);
END;
