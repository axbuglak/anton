-- 0008: approval records (P5-02, spec 9.5 and 12.2, ADR-0038).
--
-- Forward-only: there is no down migration. The backup taken before this migration is the way
-- back (see migrate-database.ts). Additive: one new table, nothing existing is touched.
--
-- One row per request to run exactly one tool call with exact arguments. The row holds ids, a
-- SHA-256 hash, a server-computed summary and statuses only: NEVER arguments, note text or
-- memory text (CLAUDE.md, ADR-0038). `summary` is built by the server from tool metadata and
-- fields the server declared for that tool, capped, and checked for control characters.
--
-- The status, decision-actor and permission lists repeat the domain lists (a migration must not
-- import code). A test fails when one side changes without the other. Same timestamp rule as
-- 0001: SQLite parses the value and formatting it back must give the same text. IS, not =.
--
-- tool_execution_id is NULL until the approval is consumed: while it waits for a decision the
-- call is not running, so there is no execution row to point at. Consuming sets it in the same
-- transaction that inserts the execution row. UNIQUE, so one execution can never be linked to
-- two approvals (an approval authorizes exactly one execution).
--
-- A row is coherent when:
--   pending                has no decision, no consumption, and no execution;
--   approved               has a decision (when and by whom) and no consumption;
--   rejected               has a decision and no consumption;
--   consumed               has a decision, a consumption time and an execution;
--   revoked and expired    may or may not have a decision (they can leave `pending` or
--                          `approved`), but never a consumption: a consumed approval is final;
--   decided_at and decided_by are set together;
--   consumed_at and tool_execution_id are set together, and only on a consumed row.
--
-- At most one OPEN (pending or approved) approval exists per run, tool and hash, so a retry
-- cannot pile up records and a decision always refers to one call.

CREATE TABLE approvals (
  id TEXT NOT NULL PRIMARY KEY
    CHECK (id GLOB 'apr_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  -- RESTRICT: deleting a run must delete its approvals explicitly.
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  tool_execution_id TEXT NULL UNIQUE REFERENCES tool_executions (id) ON DELETE RESTRICT,
  tool_id TEXT NOT NULL CHECK (length(tool_id) BETWEEN 1 AND 64),
  -- The tool's declared permissions when approval was requested, sorted, comma separated, so a
  -- later change of the tool's permissions invalidates the approval. May be empty.
  tool_permissions TEXT NOT NULL CHECK (length(tool_permissions) <= 300),
  -- Lowercase hex SHA-256: 64 characters, none outside 0-9 and a-f (GLOB is case-sensitive).
  arguments_hash TEXT NOT NULL CHECK (
    length(arguments_hash) = 64 AND arguments_hash NOT GLOB '*[^0-9a-f]*'
  ),
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
  status TEXT NOT NULL CHECK (status IN (
    'pending', 'approved', 'rejected', 'expired', 'revoked', 'consumed'
  )),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  expires_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', expires_at) IS expires_at),
  decided_at TEXT NULL
    CHECK (decided_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', decided_at) IS decided_at),
  decided_by TEXT NULL CHECK (decided_by IS NULL OR decided_by IN ('user')),
  consumed_at TEXT NULL
    CHECK (consumed_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', consumed_at) IS consumed_at),
  CHECK (expires_at > created_at),
  -- Fixed-width UTC ISO text (the strftime CHECKs above), so string comparison is time order.
  CHECK (decided_at IS NULL OR decided_at >= created_at),
  CHECK (consumed_at IS NULL OR (decided_at IS NOT NULL AND consumed_at >= decided_at)),
  CHECK ((decided_at IS NULL) = (decided_by IS NULL)),
  CHECK ((consumed_at IS NULL) = (tool_execution_id IS NULL)),
  CHECK ((status = 'consumed') = (consumed_at IS NOT NULL)),
  CHECK (status NOT IN ('pending') OR decided_at IS NULL),
  CHECK (status NOT IN ('approved', 'rejected', 'consumed') OR decided_at IS NOT NULL)
);

-- One open approval per exact call.
CREATE UNIQUE INDEX approvals_one_open_per_call
  ON approvals (run_id, tool_id, arguments_hash)
  WHERE status IN ('pending', 'approved');

-- The approvals of a run in creation order, and the foreign key's lookup.
CREATE INDEX approvals_by_run ON approvals (run_id, created_at, id);

-- `expireDue` scans only the open rows, normally few.
CREATE INDEX approvals_open_by_expiry ON approvals (expires_at, id)
  WHERE status IN ('pending', 'approved');

-- Defence in depth against a raw-SQL write (a bug, a bad restore, a migration script). The
-- repository already refuses all of this; the database now does too.
--
-- (a) What an approval is bound to never changes after insert.
CREATE TRIGGER approvals_bound_fields_immutable
BEFORE UPDATE OF run_id, tool_id, tool_permissions, arguments_hash, summary, created_at, expires_at
ON approvals
BEGIN
  SELECT RAISE(ABORT, 'approval bound fields are immutable');
END;

-- (b) A final status never changes, and the id never changes. An approval is never reopened,
-- so `consumed` cannot be reset to `approved` to authorize a second execution.
CREATE TRIGGER approvals_final_status_immutable
BEFORE UPDATE ON approvals
WHEN OLD.status IN ('rejected', 'expired', 'revoked', 'consumed')
BEGIN
  SELECT RAISE(ABORT, 'a final approval cannot change');
END;

CREATE TRIGGER approvals_id_immutable
BEFORE UPDATE OF id ON approvals
BEGIN
  SELECT RAISE(ABORT, 'approval id is immutable');
END;

-- (c) Only the legal moves, mirroring APPROVAL_TRANSITIONS in domain: pending leaves to
-- approved, rejected, expired or revoked; approved leaves to consumed, expired or revoked.
-- A decision is only recorded together with approved or rejected. A test checks every pair.
CREATE TRIGGER approvals_legal_transition
BEFORE UPDATE OF status ON approvals
WHEN NEW.status <> OLD.status AND NOT (
  (OLD.status = 'pending' AND NEW.status IN ('approved', 'rejected', 'expired', 'revoked'))
  OR (OLD.status = 'approved' AND NEW.status IN ('consumed', 'expired', 'revoked'))
)
BEGIN
  SELECT RAISE(ABORT, 'illegal approval status change');
END;

-- (d) A consumed approval must point at an execution of the same run, tool and hash. The link
-- is set by the UPDATE that consumes, so the check lives on that update.
CREATE TRIGGER approvals_consume_matches_execution
BEFORE UPDATE OF tool_execution_id ON approvals
WHEN NEW.tool_execution_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'approval does not match its execution')
  WHERE NOT EXISTS (
    SELECT 1 FROM tool_executions
    WHERE id = NEW.tool_execution_id
      AND run_id = NEW.run_id
      AND tool_id = NEW.tool_id
      AND arguments_hash = NEW.arguments_hash
  );
END;
