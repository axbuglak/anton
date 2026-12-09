-- 0006: retrieval into context (P4-08, ADR-0035).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- conversations.retrieval_enabled: NULL follows the server default, 0 turns retrieval off for
-- the conversation, 1 allows it. Existing rows get NULL, so nothing changes for them. Only the
-- user changes it (HTTP API), never the model.
--
-- run_sources: which sources were injected into a run's context, in order. IDs and hashes only
-- (CLAUDE.md): never note or memory text, titles or excerpts. `source_ref` is a vault-relative
-- path (a note) or a memory id. A note chunk carries its chunk id and the hash of its text, a
-- memory carries neither. The source types repeat the domain list (a migration must not import
-- code). A test fails when one side changes without the other.

ALTER TABLE conversations ADD COLUMN retrieval_enabled INTEGER NULL
  CHECK (retrieval_enabled IS NULL OR retrieval_enabled IN (0, 1));

CREATE TABLE run_sources (
  -- RESTRICT: deleting a run must delete its sources explicitly.
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  ordinal INTEGER NOT NULL CHECK (typeof(ordinal) = 'integer' AND ordinal BETWEEN 1 AND 100),
  source_type TEXT NOT NULL CHECK (source_type IN ('note', 'memory')),
  source_ref TEXT NOT NULL CHECK (length(source_ref) BETWEEN 1 AND 1024),
  chunk_id TEXT NULL CHECK (chunk_id IS NULL OR chunk_id GLOB 'chk_?*'),
  content_hash TEXT NULL CHECK (content_hash IS NULL OR length(content_hash) = 64),
  PRIMARY KEY (run_id, ordinal),
  -- A note has a chunk and a hash, a memory has neither.
  CHECK (
    (source_type IS 'note' AND chunk_id IS NOT NULL AND content_hash IS NOT NULL)
    OR (source_type IS 'memory' AND chunk_id IS NULL AND content_hash IS NULL)
  )
) WITHOUT ROWID;
