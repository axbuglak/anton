-- 0012: job retry, dead-letter retry and effect markers (P7-03, ADR-0051).
--
-- Forward-only, additive: one column and one table. Nothing existing is rewritten.
--
-- manual_retries counts user "retry a failed job" actions, so that action is bounded.
-- job_effect_markers records "this effect already happened" per (scope, idempotency key), so a
-- replayed job never repeats a side effect. A marker holds ids and a time only, never a payload.

ALTER TABLE jobs ADD COLUMN manual_retries INTEGER NOT NULL DEFAULT 0
  CHECK (manual_retries BETWEEN 0 AND 20);

CREATE TABLE job_effect_markers (
  scope TEXT NOT NULL CHECK (length(scope) BETWEEN 1 AND 64 AND scope NOT GLOB '*[^a-z0-9_.-]*'),
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  completed_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', completed_at) IS completed_at),
  PRIMARY KEY (scope, idempotency_key)
) WITHOUT ROWID;
