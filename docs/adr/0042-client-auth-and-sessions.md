# ADR-0042: Client authentication and sessions

- Status: Accepted
- Date: 2026-12-10

## Context

Until now the server only listened on loopback and the Host and Origin policy of ADR-0016 was the whole defence. Mobile, a phone over Tailscale and deployment (P9, P10) need the server to leave localhost, which needs authentication first (spec 10.6, 9.2, 9.9, NFR-004). One user, no accounts.

## Decision

- **Mode** `ANTON_AUTH_MODE` (project `ANTON_*` naming; the PRD calls it `AUTH_MODE`): `localhost-dev` (default, no login) or `required`. An unknown value stops startup. **Bind rule**: a non-loopback `ANTON_HOST` starts only with `required` AND an explicit `ANTON_ALLOWED_ORIGINS` (the dev default list does not count; no wildcard, validated as exact origins). `localhost-dev` on loopback is unchanged, and the existing guard was extended, not relaxed. For a remote bind the Host of each listed origin is accepted by the access policy (`trustOriginHosts`), and cookies are `Secure`.
- **Pairing**: in `required` mode, at start with no active session, a 192-bit CSPRNG setup token is made, only its SHA-256 is stored (`auth_setup_token`, 15 minute expiry, one row), and the raw token is written once to stdout as `ANTON SETUP TOKEN: ...`. This is the only place a secret is shown, and it is not the logger. `POST /api/v1/auth/pair` compares hashes in constant time, consumes the token with a compare-and-set `DELETE ... WHERE token_hash = ?` inside one IMMEDIATE transaction (two concurrent attempts: exactly one wins, tested), creates the owner and the first session, and audits. While any session is active no token is issued and pairing answers 404. After a logout of the last session a restart issues a new token: console access is the recovery proof (deviation from "permanently disabled", recorded here, because a single-user server with no recovery path locks its owner out).
- **Sessions**: 256-bit random opaque tokens, stored as SHA-256 (fast hash is right for high-entropy tokens: nothing to brute-force, and a slow hash would cost every request). Absolute lifetime 30 days, idle timeout 7 days via `last_seen_at`, written at most every 5 minutes. `revoked_at`, a label (at most 60 characters, plain text) and a kind, `web` or `bearer`. Invalid, expired, idle, revoked or malformed all give one 401 body.
- **Transport**: web cookie `__Host-anton_session` with `Secure; HttpOnly; SameSite=Strict; Path=/` when bound remotely. On plain-http loopback only, the non-Secure `anton_session` variant (a browser drops a Secure cookie there). Bearer: `Authorization: Bearer`, issued by `POST /auth/sessions` with kind `bearer` from an existing session, token in the response once. A cookie and an Authorization header in one request, and a cookie value used as bearer or the reverse, are all refused (each kind is looked up under its own kind).
- **Default deny**: one `onRequest` hook, after the Host and Origin policy. In `required` mode every route is protected unless it is in `PUBLIC_ROUTES` (`GET /health`, `GET /auth/status`, `POST /auth/pair`); an unknown path is protected too. A test enumerates every registered route and asserts 401 or the allowlist. Handlers read a typed `request.actor` (`actorOf`), never a token. The approval routes take the actor from it.
- **CSRF**: a cookie-authenticated write (POST, PUT, PATCH, DELETE) needs `X-Anton-Client: web` AND an Origin in the allowed set, on top of SameSite=Strict. A cross-site form or simple request cannot set the header, a missing Origin is refused, a form-encoded body is refused. Bearer requests are exempt (no ambient credential).
- **Limits**: in-memory (single process, injected clock). `/auth/pair`: 5 failures, then exponential backoff from 30 s up to 1 h, 429 with `Retry-After`. Bad credentials elsewhere: counted on one shared key, locked after 30 failures (up to 15 min); a valid session is never blocked by it, so guesses cannot lock the owner out. Authenticated writes: 300 a minute. State is bounded (fixed keys).
- **Streams**: every authenticated response is registered under its session; revoking destroys that session's open responses at once (SSE included), tested.
- **Audit**: migration `0010` adds `auth_owner`, `auth_setup_token`, `auth_sessions` and rebuilds `audit_events` (the 0009 CHECK lists cannot be altered) with `auth.paired`, `auth.session_created`, `auth.session_revoked` and resource type `session`. Rows, `seq`, the AUTOINCREMENT counter, indexes and every append-only trigger are carried over (tested). Metadata is the session kind only; the session id is the resource id. The actor stays the closed value `user`.
- **Web**: `AuthGate` asks `GET /auth/status` at start. `localhost-dev` shows no login. Otherwise a pairing screen (password input, token never stored, cleared on submit). Any later 401 locks the app once, with no retry loop. A Sessions page lists sessions as plain text with Revoke and Log out, with no optimistic update. The client sends `credentials: same-origin` and the CSRF header on writes and never stores a token.

## Review amendments (same day)

- **Pairing lock** applies to WRONG tokens only. The token is verified first, in constant time, and a correct token is accepted even while locked (192 bits, so the lock adds no security, and a global lock checked first would let anyone keep the owner on 429).
- **Only web sessions count as "the owner is signed in"** for closing pairing and for issuing a setup token, so a forgotten or leaked bearer token cannot lock the owner out. Only a web session mints bearer sessions and revokes other sessions; a bearer session may revoke itself. Pairing revokes every bearer session (a fresh pairing resets trust). Recovery without a browser: `pnpm auth:revoke-all` revokes every session directly in the database (console access is the proof), then restart for a new setup token.
- **`ANTON_COOKIE_SECURE`** (`auto` default, `true`, `false`): `true` forces the Secure `__Host-` cookie, for a TLS-terminating proxy (tailscale serve, a reverse proxy) in front of a loopback bind. In required mode the Host of each explicit `ANTON_ALLOWED_ORIGINS` entry is always trusted (explicit list only, no wildcard). A non-loopback `http://` origin is refused at start unless `ANTON_COOKIE_SECURE=false` is set explicitly (the token would cross the network in cleartext).
- **Streams end with their session**: each authenticated response arms an unref'd timer for the earlier of absolute expiry and last-seen plus idle timeout and is destroyed then (an active stream is a kept-alive session only through requests, so an idle watcher ends at the idle limit).
- **Stale cookies** never feed the failure lockout and always get the fixed 401 (with a matching `Set-Cookie` that clears it, also on `GET /auth/status`); only bad `Authorization` headers without a cookie are counted and can reach 429. The web client treats 401 or 429 on the status check as "needs pairing" once.
- Auth responses carry `Cache-Control: no-store`. `HEAD /health` is public like GET. Migration 0010 adds a CHECK on session times, bounds the expiry the store accepts (at most 31 days), and a trigger that refuses an explicit audit `seq` at or below the counter (closes REPLACE with a free seq).

## Threat model notes

- A leaked bearer token can mint nothing further (web only) but reads and writes the API until a web session revokes it or pairing resets trust.
- `GET /auth/status` reveals `paired` and `authenticated` booleans by design (the UI needs them before login).
- Cookies ignore ports: on loopback in required mode the non-prefixed `anton_session` cookie is shared with other localhost services. Use a remote bind or `ANTON_COOKIE_SECURE=true` behind TLS for the `__Host-` guarantees.
- TLS is the deployer's job. The server never terminates it; `ANTON_COOKIE_SECURE` only decides whether the cookie demands it.
- The compose and scripts in `infrastructure/` use GET `/api/v1/health` only (checked); HEAD is allowlisted too.

## Alternatives

JWT (needs a revocation list anyway), a cookie CSRF token (more state for the same protection as header plus Origin plus SameSite), argon2 for session tokens (no benefit at 256 bits), a rate-limit plugin (one fixed-window and one lockout are 60 lines). Passkeys, OAuth and multi-user accounts are out of scope and a future ADR.

## Consequences

- A non-loopback bind is possible only with auth and an origin list. TLS is not terminated here: remote use needs HTTPS in front (Tailscale serve, a reverse proxy), otherwise the `Secure` cookie is not stored.
- The setup token is visible in the console and in anything capturing stdout (a container log). It is single use and expires, but treat the log as sensitive until pairing.
- Open risk: the limiter is per process and resets on restart. A leaked session is revocable from another session only.
