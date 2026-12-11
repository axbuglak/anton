-- 0018: integration settings (P6-04, ADR-0047). Forward-only.
--
-- Part 1 (additive): the user's enable/disable choices for integrations and their tools. Flags
-- only: never a secret, a description, an argument or server text. `tool_id` is the empty string
-- for the integration itself (a primary key cannot hold NULL). The config file stays the
-- baseline: a row can only switch off what the config allows, and the application enforces that.
--
-- Part 2 (audit rebuild, same method as 0010): 0010's CHECK lists are closed and a CHECK cannot be
-- altered, so the audit table is rebuilt with two more event types and the `integration` resource
-- type. Rows are copied with their `seq`, the AUTOINCREMENT counter is carried over, and every
-- index and trigger is recreated unchanged. The type lists repeat the domain lists; a test links them.

CREATE TABLE integration_settings (
  integration_id TEXT NOT NULL
    CHECK (integration_id GLOB '[a-z]*' AND integration_id NOT GLOB '*[^a-z0-9_.-]*' AND length(integration_id) <= 64),
  tool_id TEXT NOT NULL
    CHECK (length(tool_id) <= 64 AND tool_id NOT GLOB '*[^a-z0-9_.]*' AND (tool_id = '' OR tool_id GLOB '[a-z]*')),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  PRIMARY KEY (integration_id, tool_id)
) WITHOUT ROWID;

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
    'settings.changed', 'auth.paired', 'auth.session_created', 'auth.session_revoked',
    'integration.toggled', 'integration.pin_decided'
  )),
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'run', 'tool_execution', 'approval', 'conversation', 'session', 'integration'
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
