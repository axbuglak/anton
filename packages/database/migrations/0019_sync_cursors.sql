-- 0019: sync cursors (P7-06, ADR-0056). Forward-only, additive: one new table.
--
-- Where an integration stopped reading an external source (spec 12.2): a Telegram update id, a
-- Home Assistant event index. `cursor_value` is an OPAQUE, bounded token of printable ASCII, never
-- content: no message text, no entity state, no secret. The CHECKs repeat the domain rules.
-- No foreign key: an integration id is a slug, and a cursor outlives a disabled integration (a
-- disable keeps data; re-enabling resumes where it stopped).
CREATE TABLE sync_cursors (
  integration_id TEXT NOT NULL
    CHECK (integration_id GLOB '[a-z]*' AND integration_id NOT GLOB '*[^a-z0-9_.-]*' AND length(integration_id) <= 64),
  cursor_name TEXT NOT NULL
    CHECK (cursor_name GLOB '[a-z]*' AND cursor_name NOT GLOB '*[^a-z0-9_]*' AND length(cursor_name) <= 40),
  cursor_value TEXT NOT NULL
    CHECK (length(cursor_value) BETWEEN 1 AND 512 AND cursor_value NOT GLOB '*[^!-~]*'),
  updated_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', updated_at) IS updated_at),
  PRIMARY KEY (integration_id, cursor_name)
) WITHOUT ROWID;
