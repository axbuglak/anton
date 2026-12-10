-- 0009: the audit trail (P5-05, spec 9.10 and 12.2, ADR-0041).
--
-- Forward-only: there is no down migration. The backup taken before this migration is the way
-- back (see migrate-database.ts). Additive: two new tables, nothing existing is touched.
--
-- One row per fact: who, what, which resource, and a small metadata JSON of ids, hashes, sizes,
-- statuses and reason codes. NEVER arguments, note or memory text, prompts, summaries, paths or
-- secrets: the application validates each event type against a strict schema before the insert
-- (domain `validateAuditMetadata`), and this table only bounds the shape and the size.
--
-- The type, actor and resource lists repeat the domain lists (a migration must not import code).
-- A test fails when one side changes without the other. Same timestamp rule as 0001: SQLite
-- parses the value and formatting it back must give the same text. IS, not =.
--
-- APPEND-ONLY. UPDATE is always refused. DELETE is refused too, except for rows strictly older
-- than the cutoff that the retention job writes into `audit_retention_gate` in the same
-- transaction as its DELETE and clears again before COMMIT (so the gate is NULL whenever no prune
-- is running, and a rolled back prune leaves it NULL). No API, tool or route reaches the gate:
-- only `createSqliteAuditLog(...).prune`. The triggers are defence in depth against a bug or a
-- raw-SQL write, not a defence against someone who can already run arbitrary SQL on the file.

CREATE TABLE audit_events (
  -- Monotonic and never reused (AUTOINCREMENT), so the order survives a prune.
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE
    CHECK (id GLOB 'aud_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  occurred_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', occurred_at) IS occurred_at),
  actor TEXT NOT NULL CHECK (actor IN ('user', 'system', 'model')),
  event_type TEXT NOT NULL CHECK (event_type IN (
    'run.started', 'run.finished', 'model.used', 'tool.requested', 'tool.executed',
    'policy.decision', 'approval.created', 'approval.decided', 'approval.consumed',
    'approval.expired', 'approval.revoked', 'side_effect.outcome', 'error.recorded',
    'settings.changed'
  )),
  resource_type TEXT NOT NULL CHECK (resource_type IN (
    'run', 'tool_execution', 'approval', 'conversation'
  )),
  resource_id TEXT NOT NULL
    CHECK (resource_id NOT GLOB '*[^A-Za-z0-9_]*' AND length(resource_id) BETWEEN 3 AND 80),
  -- No foreign key: the trail must outlive the rows it describes.
  run_id TEXT NULL CHECK (run_id IS NULL OR (run_id GLOB 'run_?*' AND length(run_id) <= 68)),
  metadata TEXT NOT NULL CHECK (
    json_valid(metadata) AND json_type(metadata) = 'object' AND length(metadata) <= 1024
  )
);

-- A run's timeline, in time order.
CREATE INDEX audit_events_by_run ON audit_events (run_id, occurred_at, seq) WHERE run_id IS NOT NULL;
CREATE INDEX audit_events_by_time ON audit_events (occurred_at, seq);
CREATE INDEX audit_events_by_type ON audit_events (event_type, occurred_at, seq);

CREATE TABLE audit_retention_gate (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  -- NULL except inside a prune transaction.
  cutoff TEXT NULL CHECK (cutoff IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', cutoff) IS cutoff)
);
INSERT INTO audit_retention_gate (id, cutoff) VALUES (1, NULL);

-- REPLACE (INSERT OR REPLACE) removes the conflicting row WITHOUT firing the removal trigger
-- (unless recursive_triggers is on, a per-connection pragma that is not relied on), so an INSERT
-- that would collide on id or seq is refused outright. A plain insert of a new row is unaffected.
CREATE TRIGGER audit_events_no_replace
BEFORE INSERT ON audit_events
WHEN EXISTS (SELECT 1 FROM audit_events WHERE id = NEW.id OR seq = NEW.seq)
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

-- Defence in depth: a cutoff in the future would erase everything. SQLite's clock is the host
-- clock, not the injected one, which is fine for a sanity bound.
CREATE TRIGGER audit_retention_gate_no_future_cutoff
BEFORE UPDATE OF cutoff ON audit_retention_gate
WHEN NEW.cutoff IS NOT NULL AND NEW.cutoff > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
BEGIN
  SELECT RAISE(ABORT, 'the retention cutoff cannot be in the future');
END;

-- The gate is a single row that is never added to or removed.
CREATE TRIGGER audit_retention_gate_no_insert
BEFORE INSERT ON audit_retention_gate
BEGIN
  SELECT RAISE(ABORT, 'the retention gate is fixed');
END;

CREATE TRIGGER audit_retention_gate_no_delete
BEFORE DELETE ON audit_retention_gate
BEGIN
  SELECT RAISE(ABORT, 'the retention gate is fixed');
END;
