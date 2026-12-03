-- 0003: tool executions (P3-03, spec 12.2, ADR-0022).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- One row per tool call the model requested. The row holds ids, a hash, a size and
-- statuses only: never arguments, results or error text (CLAUDE.md, ADR-0022).
-- There is no conversation_id (it is reachable through the run) and no duration
-- column (it is completed_at minus started_at).
--
-- Same timestamp rule as 0001: SQLite parses the value and formatting it back
-- must give the same text. IS, not =: an unparsable value makes strftime return
-- NULL, and a CHECK passes on NULL. For the same reason every CHECK that compares
-- a nullable column uses IS, so a NULL cannot slip through.
--
-- The status, reason and failure code lists repeat the domain lists (a migration
-- must not import code). A test fails when one side changes without the other.
-- A row is coherent when:
--   running      has no completed_at, and every other status has one;
--   rejected     has a reason and no hash is required (arguments were not validated);
--   failed       has a failure code;
--   succeeded    has a result size (and only a succeeded row may be truncated);
--   every row that was not rejected has an arguments hash (the call was validated).
-- `interrupted` was a running row, so it has a hash and a tool ID, and no reason,
-- code or result size.

CREATE TABLE tool_executions (
  id TEXT NOT NULL PRIMARY KEY CHECK (id GLOB 'exec_?*'),
  -- RESTRICT: deleting a run must delete its tool executions explicitly.
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  -- `${runId}:${callOrdinal}`. UNIQUE makes a replayed call fail in the database.
  idempotency_key TEXT NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 1 AND 100),
  -- NULL when the model named a tool that does not exist (the name is not stored).
  tool_id TEXT NULL CHECK (tool_id IS NULL OR length(tool_id) BETWEEN 1 AND 64),
  status TEXT NOT NULL CHECK (status IN (
    'running', 'succeeded', 'rejected', 'failed', 'timed_out', 'cancelled', 'interrupted'
  )),
  rejection_reason TEXT NULL CHECK (rejection_reason IS NULL OR rejection_reason IN (
    'unknown_tool', 'invalid_arguments', 'disabled', 'permission_denied',
    'policy_denied', 'duplicate_call'
  )),
  failure_code TEXT NULL CHECK (failure_code IS NULL OR failure_code IN (
    'tool_threw', 'output_schema_mismatch', 'output_not_json', 'output_too_large'
  )),
  -- Lowercase hex SHA-256: 64 characters, none outside 0-9 and a-f (GLOB is case-sensitive).
  arguments_hash TEXT NULL CHECK (
    arguments_hash IS NULL
    OR (length(arguments_hash) = 64 AND arguments_hash NOT GLOB '*[^0-9a-f]*')
  ),
  result_chars INTEGER NULL
    CHECK (result_chars IS NULL OR (typeof(result_chars) = 'integer' AND result_chars >= 0)),
  truncated INTEGER NOT NULL DEFAULT 0 CHECK (truncated IN (0, 1)),
  started_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS started_at),
  completed_at TEXT NULL
    CHECK (completed_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', completed_at) IS completed_at),
  CHECK ((status = 'running') = (completed_at IS NULL)),
  CHECK ((status = 'rejected') = (rejection_reason IS NOT NULL)),
  CHECK ((status = 'failed') = (failure_code IS NOT NULL)),
  CHECK ((status = 'succeeded') = (result_chars IS NOT NULL)),
  CHECK (truncated = 0 OR status = 'succeeded'),
  CHECK (status = 'rejected' OR arguments_hash IS NOT NULL),
  -- Only an unknown tool has no ID, and then there is nothing to hash.
  CHECK (tool_id IS NOT NULL OR rejection_reason IS 'unknown_tool'),
  CHECK (tool_id IS NOT NULL OR arguments_hash IS NULL)
);

-- The calls of a run in the order they started, and the foreign key's lookup.
CREATE INDEX tool_executions_by_run ON tool_executions (run_id, started_at, id);

-- Startup recovery scans only the rows that are still running, normally none.
CREATE INDEX tool_executions_running ON tool_executions (id) WHERE status = 'running';
