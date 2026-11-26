# P2-05 — Conversation HTTP API and cancel

**Phase:** 2 · **Depends on:** P2-04 · **Size:** M

## Goal
Expose the conversation use cases over a versioned HTTP and SSE API, usable without a browser (spec §15 Phase 2 acceptance).

## Scope
Routes (spec §10.3):
- `GET/POST /api/v1/conversations`, `GET/PATCH /api/v1/conversations/:id` (rename, archive).
- `GET /api/v1/conversations/:id/messages`.
- `POST /api/v1/conversations/:id/messages` returns `202 { runId }`.
- `GET /api/v1/runs/:id/events` is the SSE stream, with `Last-Event-ID` support.
- `POST /api/v1/runs/:id/cancel`.
- Zod request/response schemas per route; response DTOs are separate from domain objects.
- OpenAPI generated from the schemas, if it is cheap with the chosen Fastify plugins.

## Out of scope
Auth (P5-06), the tools endpoints, run history listing.

## Design
- Handlers are thin: validate, call the use case, map to a DTO.
- DTOs live in `packages/shared` so the web client imports the same types.
- No endpoint lets a client invoke a tool directly.

## Tasks
- [ ] Implement the routes and DTO mappers.
- [ ] Integration tests with `app.inject` and a real SSE client: create, send, stream, cancel, restart persistence (new app instance on the same DB file).
- [ ] Validation tests: bad IDs, empty text, oversized text, archived conversation.
- [ ] Document the API in `docs/10_INTERFACES_AND_API.md`.

## Acceptance criteria
- The full flow works with `curl` only.
- History survives a server restart.
- Errors use the standard error shape.

## Verification
Manual curl script saved under `infrastructure/scripts/` and run once.

Spec refs: FR-001, FR-008, §10.3, §10.4, §10.7, §15 Phase 2.
