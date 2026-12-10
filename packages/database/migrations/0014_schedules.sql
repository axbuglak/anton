-- 0014: schedules (P7-02, ADR-0053). Forward-only, additive: one new table.
--
-- A schedule says "at this time, enqueue a reminder job". The scheduler only enqueues, so retries,
-- dead letters and audit stay in the one job queue (ADR-0050). `message` is user text: it is
-- stored here because the job payload carries ids and a time only, and it never reaches a log or
-- an audit row. Timestamps follow the rule of 0001 (IS, because an unparsable value gives NULL
-- and a CHECK passes on NULL).
CREATE TABLE schedules (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 5 AND 64 AND id NOT GLOB '*[^A-Za-z0-9_]*'),
  kind TEXT NOT NULL CHECK (kind IN ('once', 'cron', 'interval')),
  -- The ISO instant (once), five cron fields (cron) or whole minutes (interval).
  expression TEXT NOT NULL CHECK (length(expression) BETWEEN 1 AND 100),
  timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
  message TEXT NOT NULL CHECK (length(message) BETWEEN 1 AND 500),
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  catch_up TEXT NOT NULL CHECK (catch_up IN ('run_once', 'skip')),
  -- NULL: nothing more to run (a one-off that fired).
  next_run_at TEXT CHECK (next_run_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', next_run_at) IS next_run_at),
  last_run_at TEXT CHECK (last_run_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', last_run_at) IS last_run_at),
  resumed_at TEXT CHECK (resumed_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', resumed_at) IS resumed_at),
  consecutive_dead_letters INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_dead_letters BETWEEN 0 AND 1000),
  pause_reason TEXT CHECK (pause_reason IS NULL OR pause_reason IN ('user', 'dead_letters')),
  created_by_run_id TEXT CHECK (created_by_run_id IS NULL OR length(created_by_run_id) <= 64),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  -- A paused schedule has a reason and an enabled one has none.
  CHECK ((enabled = 1) = (pause_reason IS NULL))
);
CREATE INDEX schedules_due ON schedules (next_run_at) WHERE enabled = 1 AND next_run_at IS NOT NULL;
