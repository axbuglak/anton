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
- [x] Implement the routes and DTO mappers: `apps/server/src/api/{conversation,message,run}-routes.ts`, `dto-mappers.ts` (test: `dto-mappers.test.ts`), schemas in `packages/shared/src/api`.
- [x] Integration tests with `app.inject` and a real SSE client: create (`conversations.integration.test.ts`), send, stream, cancel and restart persistence (`chat-flow.integration.test.ts`: "restart persistence" rebuilds the app on the same database file), the stream route (`run-events.integration.test.ts`), access guard and no-leak checks (`privacy-and-access.integration.test.ts`), timeouts (`timeouts.integration.test.ts`).
- [x] Validation tests: bad ids (`conversations.integration.test.ts`, `chat-flow.integration.test.ts`), empty and oversized text and titles, body limit, content types (`boundary.integration.test.ts`), archived conversation (`chat-flow.integration.test.ts`: 409 `conversation_archived`), framework errors (`framework-errors.integration.test.ts`), error tables (`error-mapping.test.ts`, `error-mapping.integration.test.ts`).
- [x] Document the API in `docs/10_INTERFACES_AND_API.md` (10.3, 10.4, 10.7) and record the decisions in [ADR-0016](../../adr/0016-conversation-http-api.md).
- [ ] OpenAPI generated from the schemas: deferred. It needs a plugin or a generator that the project does not need yet, and the hand-written reference plus the shared Zod schemas are the contract. Zod 4 `z.toJSONSchema` can generate it later (ADR-0016).

## Acceptance criteria
- [x] The full flow works with `curl` only. `infrastructure/scripts/p2-05-curl-flow.sh` ran with all checks passed on 2026-12-02 against `pnpm dev:fake`. That entry uses a scripted fake model, NOT the real gateway: the Phase 1 gate is still pending and nothing here was verified against real model output.
- [x] History survives a server restart (`chat-flow.integration.test.ts`, "restart persistence": messages and conversation are read from a rebuilt app on the same file, and a message left `streaming` comes back `failed`).
- [x] Errors use the standard error shape (`error-mapping.integration.test.ts`, `framework-errors.integration.test.ts`, `boundary.integration.test.ts`).

## Verification
- [x] Manual curl script saved under `infrastructure/scripts/p2-05-curl-flow.sh` and run once on 2026-12-02 against `pnpm dev:fake` (scripted fake model, not the real gateway).

## Completion notes

Deviations and additions beyond the PRD, all recorded in [ADR-0016](../../adr/0016-conversation-http-api.md):
- **Dev-only fake model entry** (`pnpm dev:fake`, `apps/server/src/dev`): needed to run the curl flow without gateway credentials. It refuses `NODE_ENV=production`, uses a temp database by default, is excluded from the production build and is guarded by `dev-code-isolation.test.ts`. No configuration value can select a fake provider in `main.ts`.
- **Loopback guard and Host/Origin policy** (`ANTON_HOST` loopback only, `ANTON_ALLOWED_ORIGINS`, Fetch Metadata rules, no CORS headers). The config PRD allowed any host. This was added because there is no authentication until P5-06.
- **`activeRunId` on `ConversationDto`** so a reloaded client can reattach to a running stream.
- **Atomic PATCH** through `ConversationRepository.update` (rename and archive in one transaction).
- **`startServer`** extracted from `main.ts`, shared by the production and dev entries, with the same shutdown order.
- **Framework error handling** (414, 431, bad URL, client errors in the standard shape) and fixed timeouts, `maxConnections` and a 256 KiB body limit.
- Not done: OpenAPI, rate limiting, idempotency key, per-identity caps (P5-06 and later), listing archived conversations, a stored failure reason on messages.

P2-06 and P2-07 inherit: relative URLs and a Vite proxy with `changeOrigin: true`, JSON content type always, no secrets in `VITE_*`, the shared schemas and types, reattach through `activeRunId`, reload from the messages endpoint on `410 replay_gap`, and send only JSON. The full list is in ADR-0016.

Spec refs: FR-001, FR-008, §10.3, §10.4, §10.7, §15 Phase 2.
