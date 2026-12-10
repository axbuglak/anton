-- 0011: durable job queue (P7-01, spec 12.2 and 13.2 to 13.4, ADR-0050).
--
-- Forward-only: there is no down migration. The backup taken before this migration is the way
-- back (see migrate-database.ts). Additive: two new tables, nothing existing is touched.
--
-- `payload` is the command the handler runs: it can hold user text, so it is NEVER logged or
-- audited. Only ids, the SHA-256 `payload_hash`, statuses, counts and closed error codes leave
-- the row. `last_error_code` is a closed code, never an exception message.
--
-- The status list repeats the domain list (a migration must not import code); a test links them.
-- Timestamps follow 0001: SQLite parses the value and formatting it back must give the same text.
-- IS, not =.
--
-- Coherent rows:
--   queued, scheduled   no lease; claimable once scheduled_at has passed;
--   running             a lease owner and a lease end;
--   awaiting_approval   no lease, an approval id (the job paused for a human decision);
--   succeeded, failed, cancelled   final: no lease, finished_at set.
-- attempts counts claims that count toward max_attempts.

CREATE TABLE jobs (
  id TEXT NOT NULL PRIMARY KEY
    CHECK (id GLOB 'job_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  type TEXT NOT NULL CHECK (length(type) BETWEEN 1 AND 64 AND type NOT GLOB '*[^a-z0-9_.-]*'),
  payload TEXT NOT NULL CHECK (json_valid(payload) AND length(payload) <= 16384),
  payload_hash TEXT NOT NULL CHECK (
    length(payload_hash) = 64 AND payload_hash NOT GLOB '*[^0-9a-f]*'
  ),
  status TEXT NOT NULL CHECK (status IN (
    'queued', 'scheduled', 'running', 'awaiting_approval', 'succeeded', 'failed', 'cancelled'
  )),
  scheduled_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', scheduled_at) IS scheduled_at),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL CHECK (max_attempts BETWEEN 1 AND 20),
  -- 1: a crashed run may be queued again. 0: it never is (the job acted on the world).
  replay_safe INTEGER NOT NULL CHECK (replay_safe IN (0, 1)),
  -- The attempt that holds the lease: a fencing token, so a worker whose lease was recovered
  -- cannot complete or fail the claim that replaced it, even under the same worker id.
  current_attempt_id TEXT NULL CHECK (current_attempt_id IS NULL OR current_attempt_id GLOB 'jat_?*'),
  lease_owner TEXT NULL CHECK (lease_owner IS NULL OR length(lease_owner) BETWEEN 1 AND 64),
  lease_until TEXT NULL CHECK (
    lease_until IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', lease_until) IS lease_until
  ),
  -- Approval pauses so far: bounded, because a pause does not use an attempt.
  pauses INTEGER NOT NULL DEFAULT 0 CHECK (pauses >= 0),
  cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
  approval_id TEXT NULL CHECK (
    approval_id IS NULL OR (approval_id GLOB 'apr_?*' AND length(approval_id) <= 68)
  ),
  idempotency_key TEXT NULL CHECK (idempotency_key IS NULL OR length(idempotency_key) BETWEEN 1 AND 128),
  last_error_code TEXT NULL CHECK (
    last_error_code IS NULL
    OR (length(last_error_code) BETWEEN 1 AND 64 AND last_error_code NOT GLOB '*[^a-z0-9_]*')
  ),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  finished_at TEXT NULL CHECK (
    finished_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) IS finished_at
  ),
  CHECK ((status = 'running') = (lease_owner IS NOT NULL AND lease_until IS NOT NULL AND current_attempt_id IS NOT NULL)),
  CHECK (status = 'running' OR (lease_owner IS NULL AND lease_until IS NULL AND current_attempt_id IS NULL)),
  CHECK ((status IN ('succeeded', 'failed', 'cancelled')) = (finished_at IS NOT NULL)),
  CHECK (status != 'awaiting_approval' OR approval_id IS NOT NULL)
);

-- The same key under the same type is the same job (idempotent enqueue).
CREATE UNIQUE INDEX jobs_idempotency ON jobs (type, idempotency_key) WHERE idempotency_key IS NOT NULL;
-- The claim query: due work in order.
CREATE INDEX jobs_claimable ON jobs (scheduled_at, id) WHERE status IN ('queued', 'scheduled');
-- Recovery: running jobs by lease end.
CREATE INDEX jobs_running_lease ON jobs (lease_until) WHERE status = 'running';

-- One row per claim, so every attempt is on record, including one cut short by a crash.
CREATE TABLE job_attempts (
  id TEXT NOT NULL PRIMARY KEY
    CHECK (id GLOB 'jat_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  job_id TEXT NOT NULL REFERENCES jobs (id) ON DELETE RESTRICT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  worker_id TEXT NOT NULL CHECK (length(worker_id) BETWEEN 1 AND 64),
  started_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS started_at),
  finished_at TEXT NULL CHECK (
    finished_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', finished_at) IS finished_at
  ),
  outcome TEXT NOT NULL CHECK (outcome IN (
    'running', 'succeeded', 'failed', 'cancelled', 'lease_expired', 'awaiting_approval'
  )),
  error_code TEXT NULL CHECK (
    error_code IS NULL OR (length(error_code) BETWEEN 1 AND 64 AND error_code NOT GLOB '*[^a-z0-9_]*')
  ),
  CHECK ((outcome = 'running') = (finished_at IS NULL)),
  UNIQUE (job_id, attempt_number)
);
