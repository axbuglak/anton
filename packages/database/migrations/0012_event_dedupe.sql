-- 0012: recent external event ids (P7-04, ADR-0052). Forward-only, additive.
--
-- A bounded memory of the ids of external events (webhooks, Telegram updates) already
-- dispatched, so a redelivery is dropped. Only the id, the closed event type and the time are
-- kept: never the payload, which is untrusted data. The dispatcher prunes by age and by count.
CREATE TABLE event_dedupe (
  event_id TEXT NOT NULL CHECK (length(event_id) BETWEEN 1 AND 128),
  event_type TEXT NOT NULL CHECK (length(event_type) BETWEEN 1 AND 64),
  seen_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', seen_at) IS seen_at),
  -- The type is part of the key: an id from one source must not suppress another source's event.
  PRIMARY KEY (event_type, event_id)
);
CREATE INDEX event_dedupe_seen ON event_dedupe (seen_at);
