-- 0001: conversations and messages (spec 12.2).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- `messages.sequence` is a deliberate addition beyond spec 12.2 (ADR-0012).
-- Message order cannot come from the id (ULIDs created in the same
-- millisecond are not ordered) or from rowid (not stable across VACUUM).
-- P2-02 assigns it inside one transaction as max(sequence) + 1 per
-- conversation, and UNIQUE (conversation_id, sequence) enforces it.
--
-- Timestamps are UTC ISO strings in the toISOString() shape. A GLOB cannot tell
-- 2026-03-04 from 9999-99-99, so the check lets SQLite parse the value and
-- requires that formatting it back gives the same text. IS, not =: an
-- unparsable value makes strftime return NULL, and a CHECK passes on NULL.

CREATE TABLE conversations (
  id TEXT NOT NULL PRIMARY KEY CHECK (id GLOB 'conv_?*'),
  title TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  archived_at TEXT NULL
    CHECK (archived_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', archived_at) IS archived_at)
);

-- The conversation list shows active conversations, newest first.
CREATE INDEX conversations_active_by_updated_at
  ON conversations (updated_at DESC)
  WHERE archived_at IS NULL;

CREATE TABLE messages (
  id TEXT NOT NULL PRIMARY KEY CHECK (id GLOB 'msg_?*'),
  -- RESTRICT: deleting a conversation must delete its messages explicitly.
  conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (typeof(sequence) = 'integer' AND sequence >= 1),
  role TEXT NOT NULL CHECK (role IN ('system', 'user', 'assistant', 'tool')),
  content_json TEXT NOT NULL CHECK (json_valid(content_json)),
  provider_metadata_json TEXT NULL
    CHECK (provider_metadata_json IS NULL OR json_valid(provider_metadata_json)),
  status TEXT NOT NULL CHECK (status IN ('streaming', 'complete', 'failed', 'cancelled')),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  -- Also serves as the index for reading a conversation in order.
  UNIQUE (conversation_id, sequence)
);
