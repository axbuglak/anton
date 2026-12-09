-- 0005: long-term memory records (P4-07, spec 12.2 and 7.8, ADR-0034).
--
-- Forward-only: there is no down migration. The backup taken before this migration is the way
-- back (see migrate-database.ts).
--
-- Unlike the note index (0004), this data is NOT derived: a memory is operational state with a
-- review status, so it is never rebuilt from the vault. The FTS table at the end IS derived.
--
-- `memories` holds one row per remembered fact (`semantic`) or conversation summary (`episodic`).
-- `origin` says who established it, and the application, never the model, decides it. A row only
-- gets `confirmed` at creation when the origin is `direct_user_statement` (one function in
-- packages/domain decides). `source_type` and the two source columns say where it came from:
-- `message` (a user message and its conversation), `conversation` (the conversation the model
-- inferred it in) or `note` (a vault path, for imports). There is deliberately NO foreign key to conversations or messages: a memory outlives
-- the conversation it came from (a retention PRD decides what deleting a conversation does), and
-- the reference is informational.
--
-- `match_key` is the comparison form of `content` (case, quotes and trailing punctuation folded).
-- (A key is at most 2000 characters: lower-casing can lengthen text, `İ` gives two code points.)
-- The partial unique index makes "an identical memory already exists" a database rule: an
-- identical rejected one does not count, so the user can say it again.
--
-- Deleting a memory removes the row (and so its FTS entry). `memory_events` has no foreign key on
-- purpose: its rows are the audit trail and survive the deletion. They hold ids, statuses, the
-- actor and SHA-256 hashes of the content, NEVER the text.
--
-- The check lists repeat the lists in packages/domain (a migration must not import code). A test
-- fails when one side changes without the other. Timestamps follow the rule of 0001.

CREATE TABLE memories (
  -- A rowid alias: FTS5 addresses its documents by it.
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE CHECK (id GLOB 'mem_?*' AND length(id) <= 69),
  content TEXT NOT NULL CHECK (length(content) BETWEEN 3 AND 1000),
  match_key TEXT NOT NULL CHECK (length(match_key) BETWEEN 1 AND 2000),
  category TEXT NOT NULL CHECK (category IN ('semantic', 'episodic')),
  origin TEXT NOT NULL CHECK (origin IN ('direct_user_statement', 'imported', 'model_inference')),
  confidence TEXT NOT NULL CHECK (confidence IN ('high', 'medium', 'low')),
  review_status TEXT NOT NULL CHECK (review_status IN ('pending_review', 'confirmed', 'rejected')),
  source_type TEXT NOT NULL CHECK (source_type IN ('message', 'conversation', 'note')),
  source_ref TEXT NULL CHECK (source_ref IS NULL OR length(source_ref) BETWEEN 1 AND 1024),
  source_conversation_id TEXT NULL CHECK (
    source_conversation_id IS NULL OR length(source_conversation_id) BETWEEN 1 AND 128
  ),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  -- A source of each type has the references that type needs, and no others.
  CHECK (
    (source_type IS 'message' AND source_ref IS NOT NULL AND source_conversation_id IS NOT NULL)
    OR (source_type IS 'conversation' AND source_ref IS NOT NULL AND source_conversation_id IS NULL)
    OR (source_type IS 'note' AND source_ref IS NOT NULL AND source_conversation_id IS NULL)
  )
);

CREATE UNIQUE INDEX memories_unique_match ON memories (match_key) WHERE review_status != 'rejected';
-- The duplicate lookup asks for non-rejected rows first (it repeats the index predicate, so the
-- partial index serves it) and then for a rejected twin, which this plain index serves.
CREATE INDEX memories_by_match_key ON memories (match_key);

-- The review queue and the list: newest first within a status, ties by id.
CREATE INDEX memories_by_status ON memories (review_status, created_at, id);
CREATE INDEX memories_by_created ON memories (created_at, id);

CREATE TABLE memory_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_id TEXT NOT NULL CHECK (memory_id GLOB 'mem_?*' AND length(memory_id) <= 69),
  kind TEXT NOT NULL CHECK (kind IN ('created', 'edited', 'confirmed', 'rejected', 'deleted')),
  actor TEXT NOT NULL CHECK (actor IN ('tool', 'user', 'system')),
  from_status TEXT NULL CHECK (
    from_status IS NULL OR from_status IN ('pending_review', 'confirmed', 'rejected')
  ),
  to_status TEXT NULL CHECK (
    to_status IS NULL OR to_status IN ('pending_review', 'confirmed', 'rejected')
  ),
  content_hash TEXT NULL CHECK (content_hash IS NULL OR length(content_hash) = 64),
  previous_content_hash TEXT NULL CHECK (
    previous_content_hash IS NULL OR length(previous_content_hash) = 64
  ),
  at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at)
);

CREATE INDEX memory_events_by_memory ON memory_events (memory_id, seq);

-- Only CONFIRMED memories are searchable. The external content is a view, so the integrity check
-- (rank = 1) compares the index with exactly the confirmed rows. Pending and rejected memories are
-- never in the index, so they cannot be retrieved by search.
CREATE VIEW memories_confirmed AS
  SELECT seq, content FROM memories WHERE review_status = 'confirmed';

CREATE VIRTUAL TABLE memories_fts USING fts5(
  content,
  content = 'memories_confirmed',
  content_rowid = 'seq',
  tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TRIGGER memories_after_insert AFTER INSERT ON memories WHEN new.review_status = 'confirmed' BEGIN
  INSERT INTO memories_fts (rowid, content) VALUES (new.seq, new.content);
END;

-- An update leaves the index when the old row was confirmed and enters it when the new row is.
-- One trigger with two ordered statements, delete first. With two separate triggers the outcome
-- depended on creation order: with the delete trigger created first the index was corrupted in
-- 30 of 30 randomized runs, with the insert trigger first in 0 of 30 (an FTS5 delete must see the
-- old entry before the new one is inserted for the same rowid). One trigger makes the order explicit.
-- HAZARD: never write `INSERT OR REPLACE` or `REPLACE INTO` on `memories`. REPLACE deletes the old
-- row WITHOUT firing the delete trigger (unless recursive_triggers is on), which leaves a stale
-- entry in the FTS index. A test scans the repository source for it.
CREATE TRIGGER memories_after_update AFTER UPDATE OF content, review_status ON memories BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content)
    SELECT 'delete', old.seq, old.content WHERE old.review_status = 'confirmed';
  INSERT INTO memories_fts (rowid, content)
    SELECT new.seq, new.content WHERE new.review_status = 'confirmed';
END;

CREATE TRIGGER memories_after_delete AFTER DELETE ON memories WHEN old.review_status = 'confirmed' BEGIN
  INSERT INTO memories_fts (memories_fts, rowid, content) VALUES ('delete', old.seq, old.content);
END;
