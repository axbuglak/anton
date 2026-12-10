-- 0010: client authentication (P5-06, spec 10.6, ADR-0042).
--
-- Forward-only: there is no down migration. The backup taken before this migration is the way
-- back (see migrate-database.ts).
--
-- Part 1 (auth tables, additive): one owner row, at most one pending setup token, and sessions.
-- Only SHA-256 hashes of random tokens are stored, never a token. A session row holds ids, hashes,
-- a short label and times, and nothing about the person.
--
-- Part 2 (audit rebuild): 0009's CHECK lists are closed and a CHECK cannot be altered, so the audit
-- table is rebuilt with three more event types and the `session` resource type. Rows are copied
-- with their `seq`, the AUTOINCREMENT counter is carried over so a seq is never reused, and every
-- index and trigger of 0009 is recreated unchanged. The audit_retention_gate table is untouched.
-- The type and resource lists repeat the domain lists; a test links them.

CREATE TABLE auth_owner (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at)
);

-- At most one setup token. It is deleted when it is used and replaced at every server start that
-- finds no active session. The store never issues one while a session is active, so pairing stays
-- closed for a running, paired server; console access (reading the start-up line) is what proves
-- the operator when every session has ended.
CREATE TABLE auth_setup_token (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  token_hash TEXT NOT NULL CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at)
);

CREATE TABLE auth_sessions (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'ses_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  token_hash TEXT NOT NULL UNIQUE
    CHECK (length(token_hash) = 64 AND token_hash NOT GLOB '*[^0-9a-f]*'),
  kind TEXT NOT NULL CHECK (kind IN ('web', 'bearer')),
  label TEXT NOT NULL CHECK (length(label) <= 60),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  last_seen_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', last_seen_at) IS last_seen_at),
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  revoked_at TEXT NULL
    CHECK (revoked_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', revoked_at) IS revoked_at),
  CHECK (expires_at >= created_at AND (revoked_at IS NULL OR revoked_at >= created_at))
);
CREATE INDEX auth_sessions_by_created ON auth_sessions (created_at);

-- Audit rebuild.
CREATE TABLE audit_events_new (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE
    CHECK (id GLOB 'aud_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  occurred_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS occurred_at),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'system', 'model')),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'run.started', 'run.finished', 'model.used', 'tool.requested', 'tool.executed',
    'policy.decision', 'approval.created', 'approval.decided', 'approval.consumed',
    'approval.expired', 'approval.revoked', 'side_effect.outcome', 'error.recorded',
    'settings.changed', 'auth.paired', 'auth.session_created', 'auth.session_revoked'
  )),
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'run', 'tool_execution', 'approval', 'conversation', 'session'
  )),
  resource_id TEXT NOT NULL
    CHECK (resource_id NOT GLOB '*[^A-Za-z0-9_]*' AND length(resource_id) BETWEEN 3 AND 80),
  run_id TEXT NULL CHECK (run_id IS NULL OR (run_id GLOB 'run_?*' AND length(run_id) <= 68)),
  metadata TEXT NOT NULL CHECK (
    json_valid(metadata) AND json_type(metadata) = 'object' AND length(metadata) <= 1024
  )
);

INSERT INTO audit_events_new
  (seq, id, occurred_at, actor, event_type, resource_type, resource_id, run_id, metadata)
SELECT seq, id, occurred_at, actor, event_type, resource_type, resource_id, run_id, metadata
FROM audit_events;

-- Carry the counter over (it can be above the highest row after a prune).
DELETE FROM sqlite_sequence WHERE name = 'audit_events_new';
INSERT INTO sqlite_sequence (name, seq)
SELECT 'audit_events_new', seq FROM sqlite_sequence WHERE name = 'audit_events';

DROP TABLE audit_events;
ALTER TABLE audit_events_new RENAME TO audit_events;

CREATE INDEX audit_events_by_run ON audit_events (run_id, occurred_at, seq) WHERE run_id IS NOT NULL;
CREATE INDEX audit_events_by_time ON audit_events (occurred_at, seq);
CREATE INDEX audit_events_by_type ON audit_events (event_type, occurred_at, seq);

CREATE TRIGGER audit_events_no_replace
BEFORE INSERT ON audit_events
WHEN EXISTS (SELECT 1 FROM audit_events WHERE id = NEW.id OR seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

-- An explicit seq at or below the counter would re-use a pruned number (INSERT OR REPLACE with a
-- free seq). The store never passes a seq, so an explicit one is always a raw-SQL write. SQLite
-- shows an unassigned rowid as -1 inside a BEFORE trigger, hence the "> 0" test.
CREATE TRIGGER audit_events_no_reused_seq
BEFORE INSERT ON audit_events
WHEN NEW.seq > 0 AND NEW.seq <= COALESCE(
  (SELECT seq FROM sqlite_sequence WHERE name = 'audit_events'), 0)
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

CREATE TRIGGER audit_events_no_update
BEFORE UPDATE ON audit_events
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

CREATE TRIGGER audit_events_delete_only_expired
BEFORE DELETE ON audit_events
WHEN OLD.occurred_at >= COALESCE((SELECT cutoff FROM audit_retention_gate WHERE id = 1), '')
BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;
