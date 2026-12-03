---
type: Decision
title: "Conversation HTTP API, access policy and dev fake model (P2-05)"
description: "Versioned /api/v1 routes for conversations, messages, SSE and cancel with strict shared Zod DTOs, one exhaustive error mapping, a loopback-only Host/Origin/Fetch Metadata guard with no CORS, fixed limits and timeouts, and a dev-only fake model entry (pnpm dev:fake)."
tags: [http-api, routes, validation, access-policy, cors, dev-fake, p2-05, security, limits]
generated: { by: agent/mcp, at: "2026-12-02T23:57:08Z" }
status: stable
---

Full record: docs/adr/0016-conversation-http-api.md. Reference: docs/10_INTERFACES_AND_API.md (10.3, 10.4, 10.7). Code: apps/server/src/api (conversation-routes, message-routes, run-routes, validation, error-mapping, dto-mappers, chat-api-deps), apps/server/src/app (build-app, access-policy, error-handling, client-error-handler, json-body-parser), apps/server/src/start-server.ts, apps/server/src/dev, packages/shared/src/api, infrastructure/scripts/p2-05-curl-flow.sh.

## Routes (all under /api/v1)
- GET and POST /conversations (201 with Location), GET and PATCH /conversations/:id (PATCH is {title?, archived?}, atomic through ConversationRepository.update), GET and POST /conversations/:id/messages (POST gives 202 {runId}), GET /runs/:id/events (SSE, Last-Event-ID), POST /runs/:id/cancel (always 200: cancel_requested or not_active). Lists use limit 1 to 200 (default 50) and an opaque cursor. GET /conversations lists non-archived only.
- GET /runs/:id (added in P3-01, ADR-0020) returns RunDto: id, conversationId, status (11 values, interrupted is terminal), startedAt, updatedAt, completedAt, error (code, fixed message, retryable; only for failed), finishReason and usage (only for completed), userMessageId, assistantMessageId. No prompts, bodies, provider or model ids, or transition list. Unknown id gives 404 run_not_found. RepositoryError run_already_active maps to 409 conversation_busy. No run.interrupted event exists. See decisions/durable-run-state-machine.
- GET routes set exposeHeadRoute false so HEAD cannot reach the SSE code. HEAD, unsupported methods and unknown paths answer 404 not_found (not 405). A trailing slash on the collection gives 400 validation_failed for GET and PATCH, 404 for POST.
- Without a provider: POST messages gives 503 model_unavailable, cancel gives not_active, CRUD and SSE keep working.

## Amendment (P2-08): auto-title
- The first message of a conversation whose title still equals the default New conversation becomes its title: whitespace collapsed to single spaces, control, bidi, zero-width and invisible characters stripped, at most 60 code points plus an ellipsis, unchanged when nothing visible remains. An explicit title is never overwritten; a rename failure is logged by error code only and never fails the send. Edge: a person who explicitly set New conversation before the first message is auto-titled.
- By design ConversationDto.title, list responses and the sidebar now carry the start of the first user message. A secret pasted at the start of a first message would appear in the title: accepted, no redaction logic, a known limitation. Logs still hold no text. See decisions/conversation-navigation-and-history-ui and ADR-0019.

## Contract and validation
- Strict Zod schemas and DTOs in packages/shared/src/api. DTOs are separate from domain objects, built field by field. MessageDto: id, conversationId, sequence, role, status, text, createdAt (never providerMetadata, providerId or usage). ConversationDto adds read-only activeRunId (ChatService.activeRunId) so a reloaded UI can reattach.
- parseBody, parseParams and parseQuery throw RequestValidationError with at most 10 fields of path and Zod code, never values or unknown key names; a path segment is echoed only if it matches [A-Za-z0-9_]{1,40}. No new dependency.
- Limits count trimmed UTF-16 units (text 32,000, title 200). Oversize is always validation_failed; emptiness and control characters stay with the domain (invalid_text, invalid_title). A test pins the shared constants to the domain ones. Empty JSON body counts as no body; non-JSON content type gives 415; text/plain is parsed and fails Zod with 400.
- Error mapping in api/error-mapping.ts: exhaustive Record tables for SendMessageErrorCode and RepositoryErrorCode with fixed messages; unexpected repository codes give 500 internal_error. Framework errors (414, 431, bad URL, client errors) use the same body through frameworkErrors and clientErrorHandler, with x-request-id. API_ERROR_CODES lists all codes.

## Limits and timeouts
bodyLimit 262,144 (256 KiB), maxParamLength 128, requestTimeout 30,000 ms, connectionTimeout 120,000 ms, keepAliveTimeout 5,000 ms, maxRequestsPerSocket 1,000, maxConnections 256. SSE is exempt (hijacked socket timeout 0).

## Access policy
- onRequest guard before routing: Host must be localhost, 127.0.0.1 or [::1] with the exact port; Origin must be an own origin or in ANTON_ALLOWED_ORIGINS (exact origins, no wildcard, deduplicated, at most 16; development default is the Vite origins on 5173, production default none); missing Origin is allowed (curl); Sec-Fetch-Site other than same-origin or none needs an allowed Origin; Sec-Fetch-Mode navigate only for GET and HEAD. 403 forbidden.
- No CORS headers by design: clients use relative URLs (Vite proxy with changeOrigin true in development, same origin in production).
- ANTON_HOST must be 127.0.0.1, ::1 or localhost until P5-06. This is stricter than the config PRD, a deliberate deviation.
- Request logs: method and path without query, plus requestId. No headers, no body.

## startServer and dev entry
- start-server.ts holds the wiring shared by main.ts and the dev entry. Shutdown order: HTTP close (preClose ends SSE streams), chat shutdown, bus close, database close.
- pnpm dev:fake runs the real startServer with a scripted FakeProvider (eight chunks, 400 ms apart). It refuses NODE_ENV=production, uses a temp database unless ANTON_DATABASE_PATH is set (setting it to a real database would write fake answers into real data), is excluded from the production build, and dev-code-isolation.test.ts guards production sources. The production entry cannot select a fake provider by config.
- The curl script passed all checks against dev:fake on 2026-12-02 and again on 2026-12-03 (P2-08, temp database). That is the scripted model, not the real gateway.

## Deferred
OpenAPI (Zod 4 z.toJSONSchema can generate later), rate limiting, idempotency key for sends, per-identity SSE cap, conversation-count caps and quotas, and authentication and authorization (P5-06; this includes GET /runs/:id). Known gaps: archived conversations cannot be listed (still true after P2-08: only an Undo toast); messages store no failure reason; the api-client has no getRun yet (P3-01 deferred it until a client needs it).

## Obligations for later PRDs
- P2-06 and P2-07: relative URLs, Vite proxy changeOrigin true, always JSON content type, no secrets in VITE_* or the bundle, use shared schemas and types, reattach via activeRunId, reload from the messages endpoint on 410 replay_gap, send only JSON.
- P2-08 (done): failed and cancelled shown from status. P3-08: DTO fields are additive.
- P5-06: auth for every route including SSE (no tokens in query strings), relax the loopback guard with a configurable host list, require Origin or Sec-Fetch-Site on state-changing requests, rate limits, per-identity caps and quotas, TLS or Tailscale-only bind, redact Authorization and Cookie in logs.
- P10-01 (open question): a container must bind a non-loopback address while the host publishes only on loopback or Tailscale, which the loopback-only ANTON_HOST rule refuses. Recommended: an explicit host allowlist extension accepted only together with auth. Also (P2-08): serve index.html for non-API GET paths and keep a JSON 404 for unknown /api/*.
- Rejected: fastify-type-provider-zod and swagger plugins, a CORS plugin, wildcard origins, DELETE for cancel, auth now, a fake provider switch in production config.

# Related Concepts
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): Exposes sendMessage and cancelRun over HTTP and fulfils the P2-05 obligations of the use case.
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): Serves the SSE stream route, registers the SSE shutdown hook and wires the registry; authorization stays open for P5-06.
- [Chat repositories contract (P2-02)](chat-repositories.md): Maps RepositoryError codes to fixed responses and uses the atomic ConversationRepository.update for PATCH.
- [Server skeleton, request IDs and error shape](server-skeleton.md): Extends the Fastify app, request ids and error shape with routes, framework error handling and the access guard.
- [Config loading and log redaction](config-and-logging.md): Adds ANTON_ALLOWED_ORIGINS, the loopback-only ANTON_HOST rule and a method-and-path request log serializer.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-05 is done and recorded here; P2-06 is next and inherits the client obligations.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): DTO schemas live in packages/shared, routes and wiring in apps/server, and the dev entry is excluded from the build.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Request input is untrusted: strict validation, fixed error messages, no values echoed, and no bodies or message text in logs.
