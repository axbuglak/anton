-- 0015: notifications (P7-05, ADR-0054). Forward-only, additive: one new table.
--
-- A notification is one short line for the user plus an in-app link to the detail. Only ids and
-- labels go in (a tool id, a job type): never message text, arguments or payloads. `title` and
-- `body` are capped here as well as in code, so a bug cannot store a large private text.
--
-- `fingerprint` is the SHA-256 of kind, title, body and link. At most one UNREAD row per
-- fingerprint exists (a partial unique index), so an identical notification collapses into it
-- (`occurrences` goes up) instead of making a second row. Once the user reads it, the next
-- identical notification is a new row.
--
-- The kind list repeats the domain list (a migration must not import code); a test links them.
-- Timestamps follow 0001: SQLite parses the value and formatting it back must give the same text.
CREATE TABLE notifications (
  -- Not AUTOINCREMENT: a collapsed repeat moves the row to the top by giving it a new highest seq,
  -- which AUTOINCREMENT's counter would not know about. `seq` is a position; `id` is the identity.
  seq INTEGER PRIMARY KEY,
  id TEXT NOT NULL UNIQUE
    CHECK (id GLOB 'ntf_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  kind TEXT NOT NULL CHECK (kind IN ('reminder', 'approval_needed', 'job_failed', 'integration_error')),
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 80),
  body TEXT NOT NULL CHECK (length(body) <= 200),
  -- An in-app path only: a leading slash, a few safe characters, no scheme, no host, no "//".
  link TEXT NULL CHECK (
    link IS NULL OR (
      length(link) BETWEEN 1 AND 200
      AND substr(link, 1, 1) = '/'
      AND link NOT GLOB '*[^A-Za-z0-9._~/-]*'
      AND instr(link, '//') = 0
    )
  ),
  fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64 AND fingerprint NOT GLOB '*[^0-9a-f]*'),
  occurrences INTEGER NOT NULL DEFAULT 1 CHECK (occurrences >= 1),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  read_at TEXT NULL CHECK (read_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', read_at) IS read_at)
);
CREATE UNIQUE INDEX notifications_open_fingerprint ON notifications (fingerprint) WHERE read_at IS NULL;
CREATE INDEX notifications_unread ON notifications (seq) WHERE read_at IS NULL;
-- Rate limiting counts new rows per kind in a window.
CREATE INDEX notifications_kind_created ON notifications (kind, created_at);
