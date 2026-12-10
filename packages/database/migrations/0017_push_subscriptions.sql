-- 0017: Web Push subscriptions (P9-03, ADR-0055). Forward-only, additive: one table and one trigger.
--
-- A subscription is a push-service URL plus the two public values the browser made for it
-- (`p256dh`, `auth`). It belongs to ONE auth session (`session_id`), or to none in
-- `localhost-dev` where there are no sessions. The row holds nothing about the person and no
-- notification text. The endpoint is a URL the server will POST to, so the application validates
-- it (https, allowlisted push-service host, no private addresses) before it is stored; the CHECKs
-- here only bound the shape and size.
--
-- The trigger ends a device with its session: revoking a session (a sign-out, the Sessions page,
-- `revokeAll`, a fresh pairing that revokes bearers) sets `revoked_at`, and the same statement and
-- transaction then deletes the session's subscriptions. A session that merely expires or goes idle
-- is not revoked; the delivery path checks the session is still active and removes the row. The
-- foreign key cascades when an ended session is pruned.
CREATE TABLE push_subscriptions (
  id TEXT PRIMARY KEY
    CHECK (id GLOB 'psb_?*' AND id NOT GLOB '*[^A-Za-z0-9_]*' AND length(id) <= 68),
  session_id TEXT NULL REFERENCES auth_sessions (id) ON DELETE CASCADE,
  endpoint TEXT NOT NULL UNIQUE
    CHECK (length(endpoint) BETWEEN 12 AND 1024 AND substr(endpoint, 1, 8) = 'https://'),
  -- 65 bytes (an uncompressed P-256 point) and 16 bytes, unpadded base64url.
  p256dh TEXT NOT NULL CHECK (length(p256dh) = 87 AND p256dh NOT GLOB '*[^A-Za-z0-9_-]*'),
  auth TEXT NOT NULL CHECK (length(auth) = 22 AND auth NOT GLOB '*[^A-Za-z0-9_-]*'),
  created_at TEXT NOT NULL CHECK (strftime('%Y-%m-%dT%H:%M:%fZ', created_at) IS created_at),
  last_success_at TEXT NULL
    CHECK (last_success_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ', last_success_at) IS last_success_at)
);
CREATE INDEX push_subscriptions_by_session ON push_subscriptions (session_id);

CREATE TRIGGER push_subscriptions_end_with_session
AFTER UPDATE OF revoked_at ON auth_sessions
WHEN NEW.revoked_at IS NOT NULL
BEGIN
  DELETE FROM push_subscriptions WHERE session_id = NEW.id;
END;
