# P0-03 — Server skeleton and health endpoint

**Phase:** 0 · **Depends on:** P0-02 · **Size:** S

## Goal
A running Fastify process with a versioned health route, request IDs and graceful shutdown. This is the host for every later module.

## Scope
- `apps/server/src/main.ts`: composition root (load config, create logger, build app, listen).
- `buildApp(deps)` factory returning a Fastify instance (testable with `inject`).
- `GET /api/v1/health` returning status, version and uptime. No internal details.
- Per-request correlation ID, logged on every line.
- Central error handler mapping errors to a stable JSON error shape.
- Graceful shutdown on SIGINT/SIGTERM.

## Out of scope
Auth (P5-06), CORS beyond localhost dev origin, any business routes.

## Design
- Composition root is the only place that wires concrete implementations (DI, spec §4).
- Routes live in `api/`; handlers stay thin and call application services.
- Error shape: `{ error: { code, message, requestId } }`.

## Tasks
- [x] Implement `buildApp`, health route, error handler, shutdown hook.
- [x] Integration tests via `app.inject`: health OK, unknown route gives a 404 in the error shape, request ID present.
- [x] Add a `dev` script with a watcher.

## Acceptance criteria
- [x] `pnpm dev` starts the server on localhost only; `curl /api/v1/health` returns 200.
- [x] Ctrl-C shuts down cleanly. (Checked: SIGINT on the built server exited by itself with code 0 and freed the port, and on the `pnpm dev` server freed the port. Open handles were not measured directly.)
- [x] Tests pass.

## Verification
`curl -i http://127.0.0.1:<port>/api/v1/health`, then check the host binding with `lsof -i`.

Spec refs: §3.3 API layer, §10.3, §9.9, §15 Phase 0.
