# P5-06 — Client auth and sessions

**Phase:** 5 · **Depends on:** P2-05 · **Size:** M

## Goal
Authenticate clients so the server can safely leave localhost. This is mandatory before any remote access, mobile or deployment work (P9, P10-04).

## Scope
- Single-user pairing (spec §10.6): a one-time setup token is printed at first start. Entering it in the web UI creates the owner and the first session.
- Sessions: random opaque tokens, stored hashed, with expiry and last-seen. A secure, httpOnly, SameSite cookie for the web. A bearer token variant for future mobile and desktop clients.
- Session list and revoke in settings. Logout.
- CSRF protection for cookie-authenticated mutating requests (SameSite plus an origin check or token).
- Rate limiting on auth and other sensitive endpoints, with lockout backoff after repeated failures.
- Config `AUTH_MODE`: `localhost-dev` (no login, only allowed when bound to 127.0.0.1) or `required`. Binding to a non-loopback address with `localhost-dev` fails at startup.
- All `/api/v1/*` routes except health and pairing require auth in `required` mode. SSE endpoints included.

## Out of scope
Multi-user accounts, OAuth, passkeys (note as a future ADR).

## Design
- Auth is a Fastify hook (a **Chain of Responsibility** middleware step). Route handlers receive an `actor` and never parse tokens.
- The `actor` recorded in approvals and audit comes from the session, so it is not client-supplied.
- Gateway credentials never reach any client.

## Tasks
- [ ] Migration, pairing flow, session service, hook, CSRF, rate limits.
- [ ] Web: pairing screen, login-state handling, session list.
- [ ] Tests: unauthenticated request is rejected, expired and revoked sessions are rejected, token is stored hashed, startup refuses the unsafe bind and mode combination, CSRF blocked, SSE requires auth.

## Acceptance criteria
- With `AUTH_MODE=required`, every protected route and stream rejects unauthenticated clients.
- Sessions can be revoked, and the effect is immediate.
- The unsafe bind and mode combination cannot start.

## Verification
Manual: pair in the browser, call the API with curl without a cookie (expect 401), revoke from settings and watch the browser lose access.

Spec refs: §10.6, §9.2 (clients), §9.9, NFR-004.
