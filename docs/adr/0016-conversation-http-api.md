# ADR-0016: Conversation HTTP API, access policy and dev-only fake model entry

- Status: Accepted
- Date: 2026-12-02

## Context

P2-05 exposes the P2-04 use case, the repositories and the P2-03 event stream over HTTP, so the whole chat flow works with `curl` before any web client exists (spec §10.3, §15 Phase 2). The obligations of ADR-0013, ADR-0014 and ADR-0015 apply: strict validation at the boundary, fixed error messages, a GET-only SSE route, an explicit body limit, wiring of the services into the app, and no non-loopback access before authentication.

Everything that arrives over HTTP is untrusted: bodies, paths, queries, headers. A browser on the same machine is also a threat: a hostile page can send requests to `localhost` (cross-site requests, DNS rebinding), and there is no authentication until P5-06. The server is one process for one user. The Phase 1 gate (the real gateway) is still pending, so the flow must be demonstrable without gateway credentials.

## Decision

### Request pipeline

```mermaid
flowchart LR
  Req[Request] --> Guard["onRequest: access guard (Host, Origin, Fetch Metadata)"]
  Guard -->|refused| E403[403 forbidden]
  Guard --> Body["content type and body parser (256 KiB, empty JSON = no body)"]
  Body --> Zod["parseParams / parseQuery / parseBody (strict Zod)"]
  Zod -->|RequestValidationError| E400[400 validation_failed with fields]
  Zod --> UseCase["use case or repository"]
  UseCase -->|SendMessageError, RepositoryError| Map["error mapping tables"]
  UseCase --> Dto["DTO mapper"]
  Dto --> Res[JSON response and x-request-id]
  Map --> Err["standard error body, fixed message"]
  E403 --> Err
  E400 --> Err
```

Handlers stay thin: validate, call the use case or repository, map to a DTO. The route modules (`apps/server/src/api/conversation-routes.ts`, `message-routes.ts`, `run-routes.ts`) receive `ChatApiDeps` (chat service or `undefined`, repositories, bus, SSE registry and scheduler) from the composition root and construct nothing.

### Routes

All paths are under `/api/v1`. Unknown routes, unsupported methods and HEAD requests answer `404 not_found` in the standard shape (see below).

| Method | Path                          | Success                                               | Errors                                                                                                                                                        |
| ------ | ----------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET    | `/health`                     | 200 `{ status, version, uptimeSeconds }`              |                                                                                                                                                               |
| GET    | `/conversations`              | 200 `Page<ConversationDto>`                           | 400 `validation_failed`, `invalid_cursor`                                                                                                                     |
| POST   | `/conversations`              | 201 `ConversationDto`, `Location` header              | 400 `validation_failed`, `invalid_title`                                                                                                                      |
| GET    | `/conversations/:id`          | 200 `ConversationDto`                                 | 400 `validation_failed`, 404 `conversation_not_found`                                                                                                         |
| PATCH  | `/conversations/:id`          | 200 `ConversationDto`                                 | 400 `validation_failed`, `invalid_title`, 404 `conversation_not_found`                                                                                        |
| GET    | `/conversations/:id/messages` | 200 `Page<MessageDto>` in sequence order              | 400 `validation_failed`, `invalid_cursor`, 404 `conversation_not_found`                                                                                       |
| POST   | `/conversations/:id/messages` | 202 `{ runId }`                                       | 400 `validation_failed`, `invalid_text`, 404, 409 `conversation_busy`, `conversation_archived`, 503 `model_unavailable`, `capacity_exceeded`, `shutting_down` |
| GET    | `/runs/:id/events`            | 200 `text/event-stream`                               | 400 `validation_failed`, `bad_request` (Last-Event-ID), 404 `run_not_found`, 410 `replay_gap`, 503 `sse_capacity`                                             |
| POST   | `/runs/:id/cancel`            | 200 `{ outcome: "cancel_requested" \| "not_active" }` | 400 `validation_failed`                                                                                                                                       |

`GET /conversations` lists non-archived conversations only (repository rule from ADR-0013). `limit` is 1 to 200 (default 50), `cursor` is opaque and at most 512 characters.

### Contract types live in `packages/shared/src/api`

Request and response shapes are strict Zod schemas (`z.strictObject`), exported with inferred types, so the web client (P2-06) imports the same definitions and no server code. DTOs are separate from domain objects and built by explicit field-by-field mappers (`dto-mappers.ts`), so a new domain field never reaches a client by accident. `MessageDto` exposes `id`, `conversationId`, `sequence`, `role`, `status`, `text` (the text parts joined; system and tool messages give `""`) and `createdAt`. It never exposes `providerMetadata`, `providerId` or `usage`. `ConversationDto` is `id`, `title`, `createdAt`, `updatedAt`, `archivedAt` and `activeRunId`.

`activeRunId` is read-only state from `ChatService.activeRunId(conversationId)`: it lets a reloaded UI reattach to the stream of a run that is still going. It is `null` without a provider. Known gaps: archived conversations cannot be listed, and a failed message stores no failure reason (the status is `failed` and nothing more).

### Validation without a new dependency

`parseBody`, `parseParams` and `parseQuery` (`api/validation.ts`) run a schema and throw `RequestValidationError`, which carries `fields: [{ path, code }]` and nothing else: at most 10 fields, paths prefixed `body.`, `params.` or `query.`, the Zod issue code, never submitted values. A path segment is echoed only if it matches `[A-Za-z0-9_]{1,40}`, otherwise it becomes `?`. The key names of an `unrecognized_keys` issue are never read. Routes call the parse functions themselves, so there is no `fastify-type-provider-zod` and no plugin.

Length semantics: a text or title limit counts **trimmed UTF-16 units**, the same rule as the domain. Oversize is always `400 validation_failed`, whatever the characters, and never reaches the domain as `invalid_text` or `invalid_title`. Emptiness and control characters stay with the domain: blank text is `400 invalid_text`, a blank title is `400 invalid_title`. The duplicated constants (32,000 send text, 200 title) are pinned to the domain and use case constants by `api/limits-sync.test.ts`, because `shared` cannot import them.

Body rules: `POST /conversations` accepts no body or `{}` or `{ "title" }`. An explicit JSON `null` is a `validation_failed`. `PATCH` takes `{ title?, archived? }` with at least one key. `POST .../messages` takes exactly `{ text }`. An empty JSON body is parsed as "no body" (`json-body-parser.ts`): clients that always send `Content-Type: application/json`, such as a `fetch` wrapper, can call cancel and create without a payload, and a route that needs a body answers `validation_failed`. Every non-empty body goes through Fastify's own JSON parser, so prototype-poisoning protection stays (`bad_request`). A content type other than JSON gets `415 unsupported_media_type`, except `text/plain`, which Fastify parses itself: the string is no object, so Zod answers `400 validation_failed` and no run starts. `curl -d ''` sends a form content type and gets 415, so the curl script sends no `-d` for cancel.

### PATCH is atomic

`PATCH` applies rename and archive together through `ConversationRepository.update(id, { title?, archived? })`, one transaction in SQLite. If either field fails, neither changes. `updatedAt` is not changed (it means last message activity, ADR-0013). Archiving is idempotent.

### Error mapping in one place

`api/error-mapping.ts` has two exhaustive `Record` tables, keyed by `SendMessageErrorCode` and `RepositoryErrorCode`, so a new code fails compilation until it is mapped. Each entry has a status, an API error code and a **fixed message**: thrown messages are never forwarded. Unexpected repository codes (`corrupt_row`, `invalid_status`, and so on) map to `500 internal_error`. A code arriving at runtime is looked up with an own-property check, so `constructor` or `__proto__` cannot resolve through the prototype. 5xx answers are generic (`internal_error`, "Internal server error") and log only the error code or class name.

| Status | Codes                                                                                                                       |
| ------ | --------------------------------------------------------------------------------------------------------------------------- |
| 400    | `validation_failed` (with `fields`), `invalid_text`, `invalid_title`, `invalid_cursor`, `invalid_page_limit`, `bad_request` |
| 403    | `forbidden`                                                                                                                 |
| 404    | `conversation_not_found`, `message_not_found`, `run_not_found`, `not_found`                                                 |
| 409    | `conversation_archived`, `conversation_busy`                                                                                |
| 410    | `replay_gap`                                                                                                                |
| 413    | `payload_too_large`                                                                                                         |
| 414    | `uri_too_long`                                                                                                              |
| 415    | `unsupported_media_type`                                                                                                    |
| 500    | `internal_error`                                                                                                            |
| 503    | `model_unavailable`, `capacity_exceeded`, `shutting_down`, `sse_capacity`                                                   |

The body is always `{ "error": { "code", "message", "requestId", "fields"? } }`, with the same value in the `x-request-id` header. `API_ERROR_CODES` in `packages/shared/src/api/responses.ts` lists every code, and `apiErrorBodySchema` parses every error body.

Errors Fastify raises itself are also in this shape, with fixed texts per status and no quoted request: bad URL escapes (400 `bad_request`), a path parameter beyond `maxParamLength` (414 `uri_too_long`), oversized headers (431 `request_error`), a malformed request line (400) and a stalled request (408). Errors before routing go through `frameworkErrors` (`answerFrameworkError`), and Node's own client errors through `clientErrorHandler` (`handleClientError`), which writes the body on the socket with a fresh request id and closes it.

### Limits and timeouts (`build-app.ts`)

| Setting                 | Value             | Why                                                                                                                                      |
| ----------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `bodyLimit`             | 262,144 (256 KiB) | The largest valid send (32,000 characters escaped as `\uXXXX`) is about 192 KB of JSON. Anything bigger is refused before parsing (413). |
| `maxParamLength`        | 128               | Ids are at most 69 characters. A longer id gets 414 from the router, shorter garbage gets a clean 400.                                   |
| `requestTimeout`        | 30,000 ms         | No legitimate request takes 30 s to arrive on loopback, so a stalled client (slowloris) is cut off.                                      |
| `connectionTimeout`     | 120,000 ms        | Sockets that never send a request are dropped.                                                                                           |
| `keepAliveTimeout`      | 5,000 ms          | Idle keep-alive sockets do not pile up.                                                                                                  |
| `maxRequestsPerSocket`  | 1,000             | Bounds the reuse of one connection.                                                                                                      |
| `server.maxConnections` | 256               | One user and a few tabs: far above real use, and it caps what a connection flood can hold.                                               |

SSE is exempt: `requestTimeout` covers only receiving the request, and the stream route hijacks the socket and sets its own timeout to 0 (`timeouts.integration.test.ts` keeps an idle stream open past the shortened timeouts). Tests shorten the timeouts through `AppDependencies.timeouts`.

### Access policy (`app/access-policy.ts`)

There is no authentication yet, and a request from a browser page the user happens to have open is the realistic attack. An `onRequest` hook runs before routing, so it covers unknown routes and the hijacked SSE route.

- **Host allowlist**: `localhost`, `127.0.0.1` and `[::1]`, each with the exact configured port. The bind address is not trusted as a Host value. Anything else (including a missing Host) is `403 forbidden`. This defeats DNS rebinding.
- **Origin allowlist**: the three own origins (`http://` plus each allowed host), plus `ANTON_ALLOWED_ORIGINS`. Entries are exact origins (`scheme://host[:port]`, http or https, no path, no wildcard, no trailing slash, equal to what a browser sends). They are de-duplicated, capped at 16, and validated at start-up (`ConfigError` names the variable, never the value). The development default is `http://localhost:5173` and `http://127.0.0.1:5173` (Vite). The production default is none. The literal `null` origin and a repeated Origin header are refused.
- **No Origin is allowed**: that is a non-browser client such as curl.
- **Fetch Metadata**: a request with `Sec-Fetch-Site` other than `same-origin` or `none` must carry an allowed Origin. A request with `Sec-Fetch-Mode: navigate` is allowed only for GET and HEAD. A client that sends no Fetch Metadata is allowed. A repeated header counts as not proven safe.
- **No CORS headers, by design.** The server never answers a preflight and sets no `Access-Control-*` header, so a browser blocks cross-origin reads anyway. The Origin check additionally stops simple cross-site POSTs, which CORS alone does not. Clients use same-origin relative URLs: in development the Vite proxy forwards `/api` with `changeOrigin: true` (so Host is `localhost:3000`), and in production the server serves the client from the same origin.
- **Loopback-only `ANTON_HOST`**: `loadConfig` refuses any host other than `127.0.0.1`, `::1` or `localhost`, with a fixed message. This is stricter than the config PRD (any host with a warning) and is a deliberate deviation: without authentication, a non-loopback bind is unsafe. P5-06 relaxes it.

### Routing details

- `exposeHeadRoute: false` on every GET route (`GET_ONLY`). Fastify 5 would otherwise register a HEAD twin, and a HEAD to the SSE route would run the stream code and take a connection slot. HEAD answers `404 not_found` (tests: `conversations.integration.test.ts`, `run-events.integration.test.ts`).
- Unsupported methods answer **404, not 405**: a single not-found handler keeps the surface uniform and reveals no route list. `method_not_allowed` stays in the code list for completeness.
- Trailing slash: `/conversations/` matches the `:id` route with an empty id, so `GET` and `PATCH` answer `400 validation_failed`, and `POST` answers `404 not_found`. This is documented and tested, not designed.
- Cancel always answers 200: `cancel_requested` for an active run, `not_active` for an unknown, finished or foreign id (no enumeration). Without a provider (`chat` is `undefined`) it answers `not_active`.
- Without a provider, `POST .../messages` answers `503 model_unavailable` after validation, and everything else (CRUD, SSE of existing runs) keeps working.
- Cancel and stream authorization: there is no identity yet, so there is nothing to authorize against. Ids are ULID capabilities (ADR-0014), and unknown and finished runs answer alike. Real authorization comes with P5-06.

### Request log hygiene

`createPinoLogger` serializes a request as `{ method, path }` only: the path without the query string, cut at 200 characters. No headers, no Host, no client address, no body. The request id is logged as `requestId`. The sanitizer from ADR-0003 still runs on the final line. Test: `privacy-and-access.integration.test.ts` checks that user text and key-like strings appear in no response or log except the messages endpoint.

### `startServer` and shutdown

`apps/server/src/start-server.ts` extracts the wiring from `main.ts`: it opens the database, runs migrations, builds the chat services (recovering interrupted messages), builds the app with the access policy and `chatApi`, and listens. The provider is an argument (`modelProvider`, possibly `undefined`), so the production entry and the dev entry share one wiring. If start-up fails after the database opened, services and database are closed and the error is rethrown. Shutdown order is unchanged from ADR-0015 and registered once: HTTP close (the `preClose` hook of `registerSseShutdown` ends open SSE streams first, because `app.close()` would wait for them forever), then `chat.shutdown()`, then the bus, then the database.

### Dev-only fake model entry (`pnpm dev:fake`)

`apps/server/src/dev/fake-model-server.ts` runs the real `startServer` with `createScriptedFakeProvider()`: a decorator over `FakeProvider` that replays a fixed answer of eight chunks with a 400 ms pause before each, so a cancel can land mid-stream, and does so for any number of requests. It exists so the curl flow can be run without gateway credentials.

Guards: it refuses `NODE_ENV=production` (`DevOnlyError`, fixed message), the host is loopback like any entry (config rule), it logs a warning banner, and unless `ANTON_DATABASE_PATH` is set it uses a fresh temp database (`mkdtemp`, `anton-dev.sqlite`). `src/dev/**` is excluded from the production build (`tsconfig.build.json`), and `dev-code-isolation.test.ts` fails if any production source imports `dev/` or mentions `FakeProvider`. The production entry (`main.ts`) selects a provider only through `createModelProvider(config.gateway)`, and no configuration value can select a fake provider.

**Warning:** pointing `ANTON_DATABASE_PATH` at a real database while running `dev:fake` writes scripted fake answers into real conversations. Leave the variable unset.

### OpenAPI

Deferred. The hand-written reference in `docs/10_INTERFACES_AND_API.md` and the strict schemas in `packages/shared/src/api` are the contract. Zod 4's `z.toJSONSchema` can generate a document later without a plugin, once a second client needs it.

### Deferred, with the reason

| Item                          | Deferred to | Reason                                                                                        |
| ----------------------------- | ----------- | --------------------------------------------------------------------------------------------- |
| Authentication, authorization | P5-06       | No identity exists. Loopback bind and the access policy are the interim boundary.             |
| Rate limiting                 | P5-06       | One loopback user. It matters once the server is reachable by anyone else.                    |
| Idempotency key for sends     | later       | A retry after a lost 202 can double-send. The one-active-run rule limits the damage to a 409. |
| Per-identity SSE cap          | P5-06       | The global cap of 32 (ADR-0014) is enough without identities.                                 |
| Conversation-count cap, quota | P5-06       | One user, local disk.                                                                         |

## Amendment (P2-08, 2026-12-03): auto-title

The send-message use case now sets the conversation title from the first message when the title still equals the default `New conversation`: whitespace collapsed to single spaces, control, bidi, zero-width and invisible characters stripped, at most 60 code points plus `…`, and no change when nothing visible remains. An explicit title is never overwritten, and a rename failure is logged by error code only and never fails the send. A person who explicitly set `New conversation` before the first message is auto-titled (documented edge). `ConversationDto.title`, the list responses and the sidebar therefore carry the start of the first user message by design; a secret pasted at the start of a first message would appear in the title. This is accepted and has no redaction logic. Details and tests: [ADR-0019](0019-conversation-navigation-and-history-ui.md).

## Alternatives

- **`fastify-type-provider-zod`, `@fastify/swagger`.** Rejected: new dependencies for a contract the shared schemas and a hand-written document already give. Zod 4 can emit JSON Schema later.
- **A CORS plugin.** Rejected: the web client is same-origin (proxy in development, same server in production), so CORS headers would only widen what a hostile page can read.
- **Wildcard origins, or `*` in the allowlist.** Rejected: matching is exact, so a wildcard entry would look like a pattern and match nothing. Config refuses it.
- **`DELETE /runs/:id` for cancel.** Rejected: cancel is an action with an outcome body, not the removal of a resource. A run is kept for replay after it ends.
- **Authentication now.** Rejected: it is P5-06 with sessions, pairing and CSRF design. The loopback-only bind plus Host and Origin checks cover the gap, and the server refuses any other bind.
- **A fake-provider switch in the production config** (for example `MODEL_PROVIDER=fake`). Rejected: one wrong value in `.env` would put scripted answers into real data. A separate entry that the build excludes cannot be selected by configuration.
- **HEAD twins and 405 answers.** Rejected: HEAD would reach the SSE code, and 405 with an `Allow` header lists the route surface for no benefit.
- **A transaction-free PATCH (rename, then archive).** Rejected: a failure between the two writes would leave a half-applied update.

## Consequences

- The chat flow works with `curl` alone. `infrastructure/scripts/p2-05-curl-flow.sh` runs it against any base URL and passed against `pnpm dev:fake` on 2026-12-02 (scripted model, not the real gateway).
- A browser client must use same-origin relative URLs. A client on another origin works only if it is listed in `ANTON_ALLOWED_ORIGINS` and, since no CORS headers are sent, still cannot read responses. This is intended.
- Sending twice quickly gives 409 for the second request. A client that loses a 202 cannot tell whether the run started: it reads `activeRunId` on the conversation.
- The server refuses to start on any non-loopback host. Docker (P10-01) binds inside a container to a non-loopback address, so that deployment cannot start under this rule. See the open question below.
- Failures have no stored reason, and archived conversations cannot be listed. Both stayed gaps after P2-08 (archive has an Undo toast only, see ADR-0019).
- Request limits are fixed constants. A measured need can change them.

### Obligations for later PRDs

P2-06 and P2-07 (web client):

- Call the API with relative URLs. In the Vite dev proxy set `changeOrigin: true`, so the Host header is `localhost:3000` and passes the Host check.
- Always send `Content-Type: application/json` for JSON, and send only JSON. The empty body is accepted where no body is needed.
- Never put secrets in `VITE_*` variables or the bundle.
- Import the request and response schemas and types from `@anton/shared`. Parse responses with them, including `apiErrorBodySchema`.
- On load, read `activeRunId` of the conversation and reattach to the stream if it is not null.
- Treat `410 replay_gap` on the event stream as "reload the conversation from the messages endpoint", then continue. Treat `404 run_not_found` for a reattach the same way.

P2-08: show failed and cancelled messages from `status` (no failure reason exists). Archived conversations need a list route or a filter if the UI must show them.

P3-08 and later: new DTO fields are additive. Do not rename or remove existing fields.

P5-06 (auth):

- Add authentication and authorization to every `/api/v1` route including the SSE stream, with tokens never in query strings.
- Relax the loopback guard with a configurable host list, and require `Origin` or `Sec-Fetch-Site` on state-changing requests (today a missing Origin is allowed for curl).
- Add rate limits, per-identity SSE and run caps, conversation count and storage quotas.
- Serve over TLS or bind only to a Tailscale interface.
- Redact `Authorization` and `Cookie` in logs (request logs already carry no headers).

P10-01 (Docker), open question: inside a container the server must bind a non-loopback address (`0.0.0.0` or the container interface), while the host publishes the port only on loopback or the Tailscale address (`127.0.0.1:3000:3000`). The loopback-only `ANTON_HOST` rule refuses that. Recommended approach: an explicit extension of the host allowlist (a separate variable such as `ANTON_BIND_ANY=true`, or a documented container default) that is accepted only together with authentication from P5-06 and with the Host allowlist configured for the published address. Until then Docker is not deployable, and that is intended.
