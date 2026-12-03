-- 0002: durable runs and their transition history (P3-01, spec 6.4 and 12.2).
--
-- Forward-only: there is no down migration. The backup taken before this
-- migration is the way back (see migrate-database.ts).
--
-- Same timestamp rule as 0001: SQLite parses the value and formatting it back
-- must give the same text. IS, not =: an unparsable value makes strftime return
-- NULL, and a CHECK passes on NULL.
--
-- At most one run per conversation may be in a transient status. The partial
-- unique index enforces it, so two racing sends cannot both win.
-- `usage` is stored as three nullable columns: input and output tokens are both
-- present or both NULL, and cost is only present with them (the provider may not
-- report it, and it is never estimated). Any terminal run may carry usage: a failed,
-- cancelled or interrupted run can have spent tokens before it ended.
-- Cancelled and interrupted runs have no error: only `failed` carries an error code.

CREATE TABLE runs (
  id TEXT NOT NULL PRIMARY KEY CHECK (id GLOB 'run_?*'),
  -- RESTRICT: deleting a conversation must delete its runs explicitly.
  conversation_id TEXT NOT NULL REFERENCES conversations (id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN (
    'received', 'context_building', 'model_running', 'tool_policy_check',
    'awaiting_approval', 'tool_running', 'continuing_model',
    'completed', 'failed', 'cancelled', 'interrupted'
  )),
  provider_id TEXT NOT NULL,
  model_id TEXT NULL,
  user_message_id TEXT NULL REFERENCES messages (id) ON DELETE RESTRICT,
  assistant_message_id TEXT NULL REFERENCES messages (id) ON DELETE RESTRICT,
  started_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', started_at) IS started_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  completed_at TEXT NULL
    CHECK (completed_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', completed_at) IS completed_at),
  error_code TEXT NULL CHECK (error_code IS NULL OR error_code IN (
    'auth', 'rate-limit', 'timeout', 'invalid-request',
    'unavailable', 'malformed-response', 'internal'
  )),
  error_retryable INTEGER NULL CHECK (error_retryable IS NULL OR error_retryable IN (0, 1)),
  finish_reason TEXT NULL CHECK (finish_reason IS NULL OR finish_reason IN ('stop', 'length')),
  input_tokens INTEGER NULL
    CHECK (input_tokens IS NULL OR (typeof(input_tokens) = 'integer' AND input_tokens >= 0)),
  output_tokens INTEGER NULL
    CHECK (output_tokens IS NULL OR (typeof(output_tokens) = 'integer' AND output_tokens >= 0)),
  cost_usd REAL NULL CHECK (cost_usd IS NULL OR cost_usd >= 0),
  CHECK ((status IN ('completed', 'failed', 'cancelled', 'interrupted')) = (completed_at IS NOT NULL)),
  CHECK (error_code IS NULL OR status = 'failed'),
  CHECK ((error_code IS NULL) = (error_retryable IS NULL)),
  CHECK (finish_reason IS NULL OR status = 'completed'),
  CHECK ((input_tokens IS NULL) = (output_tokens IS NULL)),
  CHECK (cost_usd IS NULL OR input_tokens IS NOT NULL),
  CHECK (input_tokens IS NULL OR completed_at IS NOT NULL)
);

CREATE UNIQUE INDEX runs_one_active_per_conversation
  ON runs (conversation_id)
  WHERE status IN (
    'received', 'context_building', 'model_running', 'tool_policy_check',
    'awaiting_approval', 'tool_running', 'continuing_model'
  );

-- Newest runs of a conversation first, and the foreign key's lookup.
CREATE INDEX runs_by_conversation ON runs (conversation_id, started_at DESC);

CREATE TABLE run_transitions (
  run_id TEXT NOT NULL REFERENCES runs (id) ON DELETE RESTRICT,
  sequence INTEGER NOT NULL CHECK (typeof(sequence) = 'integer' AND sequence >= 1),
  from_status TEXT NULL CHECK (from_status IS NULL OR from_status IN (
    'received', 'context_building', 'model_running', 'tool_policy_check',
    'awaiting_approval', 'tool_running', 'continuing_model',
    'completed', 'failed', 'cancelled', 'interrupted'
  )),
  to_status TEXT NOT NULL CHECK (to_status IN (
    'received', 'context_building', 'model_running', 'tool_policy_check',
    'awaiting_approval', 'tool_running', 'continuing_model',
    'completed', 'failed', 'cancelled', 'interrupted'
  )),
  at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', at) IS at),
  -- The list of reasons lives in the domain. A new reason needs no migration.
  reason TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 64),
  PRIMARY KEY (run_id, sequence),
  CHECK ((from_status IS NULL) = (sequence = 1))
);
