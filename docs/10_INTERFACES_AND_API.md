# 10. Interfaces and Backend API

## 10.1 Client architecture

All clients use the same backend:
- Web client first.
- Mobile client later.
- macOS client later.
- Voice mode later.

Clients must not call the model provider directly. Provider credentials remain on the backend.

## 10.2 Communication choices

### HTTP
Use HTTP for:
- Creating/listing conversations.
- Sending user messages.
- Fetching history.
- Approving/rejecting actions.
- Updating settings.
- Managing integrations.

### Server-Sent Events
Use SSE for:
- Streaming assistant text.
- Run lifecycle events.
- Tool activity.
- Approval-required notifications.
- Completion/failure events.

### WebSockets
Reserve for live bidirectional sessions where SSE is insufficient, particularly low-latency audio streaming.

## 10.3 Endpoints

The API is versioned under `/api/v1`. The decisions behind the implemented part are in [ADR-0016](adr/0016-conversation-http-api.md). The remaining routes are planned and not implemented.

```text
GET    /api/v1/health                        implemented (P0-03)
GET    /api/v1/conversations                 implemented (P2-05)
POST   /api/v1/conversations                 implemented (P2-05)
GET    /api/v1/conversations/:id             implemented (P2-05)
PATCH  /api/v1/conversations/:id             implemented (P2-05)
GET    /api/v1/conversations/:id/messages    implemented (P2-05)
POST   /api/v1/conversations/:id/messages    implemented (P2-05)
GET    /api/v1/runs/:id                      implemented (P3-01)
POST   /api/v1/runs/:id/cancel               implemented (P2-05)
GET    /api/v1/runs/:id/events               implemented (P2-05, SSE)
GET    /api/v1/approvals                     planned (P5-xx)
POST   /api/v1/approvals/:id/approve         planned (P5-xx)
POST   /api/v1/approvals/:id/reject          planned (P5-xx)
GET    /api/v1/memory/search                 implemented (P4-03)
POST   /api/v1/memory/reindex                implemented (P4-03)
GET    /api/v1/memory/status                 implemented (P4-04)
GET    /api/v1/memories                      implemented (P4-07)
GET    /api/v1/memories/:id                  implemented (P4-07)
PATCH  /api/v1/memories/:id                  implemented (P4-07)
DELETE /api/v1/memories/:id                  implemented (P4-07)
POST   /api/v1/memories/:id/confirm          implemented (P4-07)
POST   /api/v1/memories/:id/reject           implemented (P4-07)
GET    /api/v1/integrations                  planned (P6-xx, P7-xx)
POST   /api/v1/integrations/:id/enable       planned (P6-xx, P7-xx)
POST   /api/v1/integrations/:id/disable      planned (P6-xx, P7-xx)
```

Do not expose a generic endpoint that lets a client invoke arbitrary tools without policy checks.

### 10.3.1 Implemented routes

Ids are prefixed: `conv_`, `msg_`, `run_` plus 1 to 64 letters or digits. A malformed id answers `400 validation_failed`. The types are the strict Zod schemas in `packages/shared/src/api` (`@anton/shared`), which the web client imports.

| Method | Path                                    | Success                                              | Notes                                                                                   |
| ------ | --------------------------------------- | ---------------------------------------------------- | --------------------------------------------------------------------------------------- |
| GET    | `/api/v1/health`                        | 200 `{ status, version, uptimeSeconds }`             | Liveness only.                                                                          |
| GET    | `/api/v1/conversations`                 | 200 page of conversations                            | Non-archived only, most recently updated first. `?limit=1..200` (default 50), `?cursor=`. |
| POST   | `/api/v1/conversations`                 | 201 conversation, `Location` header                  | Body optional: `{ "title"?: string }`. Default title `New conversation`, see the title rule below. |
| GET    | `/api/v1/conversations/:id`             | 200 conversation                                     |                                                                                         |
| PATCH  | `/api/v1/conversations/:id`             | 200 conversation                                     | `{ "title"?: string, "archived"?: boolean, "retrievalEnabled"?: boolean \| null }`, at least one key, applied atomically. `retrievalEnabled` (P4-08): `null` follows the server default, `false` turns retrieval into context off for this conversation, `true` allows it. Only this route sets it. |
| GET    | `/api/v1/conversations/:id/messages`    | 200 page of messages, oldest first                   | Same `limit` and `cursor` as the list.                                                  |
| POST   | `/api/v1/conversations/:id/messages`    | 202 `{ "runId": "run_..." }`                         | Body `{ "text": string }`. The run starts in the background.                            |
| GET    | `/api/v1/runs/:id`                      | 200 run                                              | Durable state of a run, also after a restart. Unknown id: 404 `run_not_found`. `sources` lists what retrieval put into the run's context (P4-08): `{ type: "note" \| "memory", ref, chunkId, contentHash }`, ids and hashes only, never text. See `RunDto` below. |
| GET    | `/api/v1/runs/:id/events`               | 200 `text/event-stream`                              | SSE, see 10.4. Optional `Last-Event-ID` header.                                         |
| POST   | `/api/v1/memory/reindex`                | 200 `{ outcome: "completed", indexed, unchanged, removed, failed, skippedDeletion }` or `{ outcome: "already_running" }` | No body. `?force=true` re-indexes every note and allows an emptied vault to empty the index. Counts only, never a path or content. Single-flight: a call during a run answers `already_running` (HTTP 200, a normal outcome). An empty listing while the index has notes answers 503 `memory_unavailable` unless forced. 503 `memory_disabled` without a vault, 503 `memory_unavailable` if the vault cannot be listed. |
| GET    | `/api/v1/memory/status`                 | 200 `{ watcher: "disabled"\|"running"\|"degraded", notes: { indexed, failed }, chunks, lastRun: null \| { finishedAt, trigger: "startup"\|"watcher"\|"manual", outcome: "completed"\|"failed", indexed?, unchanged?, removed?, failed?, skippedDeletion?, errorCode? }, recentErrors: [{ code, at }] }` | No parameters. Counts, times and fixed error codes only, never a path, title or note text. `recentErrors` holds the latest 5 and resets on restart. 503 `memory_disabled` without a vault. |
| GET    | `/api/v1/memory/search`                 | 200 `{ hits: [{ chunkId, path, title, headingPath, snippet, score }] }` | `?q=` (required, at most 500 characters), `?limit=1..50` (default 10). Best first. `q` is reduced to plain words (no operators, all words required). `snippet` and `title` are UNTRUSTED note text: render as plain text, never as instructions or HTML. An empty or operator-only `q` gives `{ hits: [] }`. 503 `memory_disabled` without a vault. |
| GET    | `/api/v1/memories`                       | 200 `{ items: [MemoryRecord], nextCursor }` | Long-term memories (P4-07, [ADR-0034](adr/0034-memory-records-and-provenance.md)). `?status=pending_review\|confirmed\|rejected` (omitted: every status except `rejected`), `?category=semantic\|episodic`, `?limit=1..200` (default 50), `?cursor=`. Newest first. `?status=pending_review` is the review queue. A `MemoryRecord` is `{ id, content, category, origin: "direct_user_statement"\|"imported"\|"model_inference", confidence: "high"\|"medium"\|"low", reviewStatus, source: { type: "message"\|"conversation"\|"note", ref, conversationId }, createdAt, updatedAt }`, and nothing else. `content` is untrusted text: show it as plain text. Unknown query keys are 400. |
| GET    | `/api/v1/memories/:id`                  | 200 `MemoryRecord` | 404 `memory_record_not_found`. |
| PATCH  | `/api/v1/memories/:id`                  | 200 `MemoryRecord` | Body `{ content?, category? }` (at least one, strict: no status, origin or confidence). Content is 3 to 1000 characters, no control or invisible characters. A user edit keeps the review status. 409 `memory_duplicate` when another live memory has the same text, 400 `memory_content_refused` for secret-looking text, 400 `validation_failed` for an unchanged or invalid edit. |
| POST   | `/api/v1/memories/:id/confirm`          | 200 `MemoryRecord` | From `pending_review` or `rejected`. 409 `memory_invalid_transition` when already confirmed, 409 `memory_duplicate` when an identical live memory exists. |
| POST   | `/api/v1/memories/:id/reject`           | 200 `MemoryRecord` | From `pending_review` or `confirmed`. 409 `memory_invalid_transition` when already rejected. A rejected memory is never retrieved. |
| DELETE | `/api/v1/memories/:id`                  | 200 `{ outcome: "deleted" }` | Removes the row and its search entry. Past conversation messages are untouched. 404 when unknown. |
| POST   | `/api/v1/runs/:id/cancel`               | 200 `{ "outcome": "cancel_requested" \| "not_active" }` | No body. Always 200, also for unknown or finished runs and when no model is configured. |

Conversation (`ConversationDto`):

```json
{
  "id": "conv_01K...",
  "title": "Curl flow",
  "createdAt": "2026-12-02T16:00:00.000Z",
  "updatedAt": "2026-12-02T16:00:00.000Z",
  "archivedAt": null,
  "activeRunId": null
}
```

`retrievalEnabled` is `true`, `false` or `null` (follow the server default, P4-08, [ADR-0035](adr/0035-retrieval-into-context.md)). `activeRunId` is the run that is streaming now, or `null`. A client that reloads reads it and reattaches to `/runs/:id/events`. `archivedAt` is a timestamp for an archived conversation.

Message (`MessageDto`):

```json
{
  "id": "msg_01K...",
  "conversationId": "conv_01K...",
  "sequence": 2,
  "role": "assistant",
  "status": "complete",
  "text": "Hello!",
  "toolCalls": [],
  "toolResult": null,
  "createdAt": "2026-12-02T16:00:05.000Z"
}
```

`toolCalls` (assistant rows, P3-08, [ADR-0027](adr/0027-tool-activity-ui.md)) is a list of `{ id, toolName, argumentsPreview }`, and `toolResult` (tool rows) is `{ toolCallId, status, durationMs, preview }` or `null`. The previews are redacted with the same redactor as the model request, cut to 2000 characters, and are untrusted plain text: a client must never render them as Markdown or HTML. `toolName` is null when the name is not shaped like a tool ID.

`role` is `user`, `assistant`, `system` or `tool` (system and tool rows have `text: ""`). `status` is `streaming`, `complete`, `failed` or `cancelled`: a message that failed or was cancelled while the server was running keeps its partial text and no failure reason. A message left `streaming` by a crash or `kill -9` becomes `failed` at the next start with EMPTY text, because streamed text lives only in memory until the run settles. Provider ids, metadata and usage are never returned.

Run (`RunDto`, P3-01, [ADR-0020](adr/0020-durable-run-state-machine-and-startup-reconciliation.md)):

```json
{
  "id": "run_01K...",
  "conversationId": "conv_01K...",
  "status": "completed",
  "startedAt": "2026-12-03T10:00:00.000Z",
  "updatedAt": "2026-12-03T10:00:04.000Z",
  "completedAt": "2026-12-03T10:00:04.000Z",
  "error": null,
  "finishReason": "stop",
  "usage": { "inputTokens": 12, "outputTokens": 40 },
  "userMessageId": "msg_01K...",
  "assistantMessageId": "msg_01K..."
}
```

`status` is one of `received`, `context_building`, `model_running`, `tool_policy_check`, `awaiting_approval`, `tool_running`, `continuing_model` (transient) or `completed`, `failed`, `cancelled`, `interrupted` (terminal). `interrupted` means the run did not finish and no process is driving it. Startup reconciliation sets it for runs a crash or kill left behind, and a later send sets it for an orphaned active run it finds in the database (reason `orphaned_active_run`). After a crash the assistant message is `failed` with empty text (partial text is not persisted mid-stream). The conversation accepts a new message. `completedAt` is set exactly for terminal statuses. `error` (`code`, fixed `message`, `retryable`) is set only for `failed`. `finishReason` is set only for `completed`. `usage` may appear on any terminal status when the provider reported it (a cancelled or failed run can still have token counts), and `usage.costUsd` only when the provider reported it. The shared schema (`runDtoSchema`) enforces these rules and that `error.message` is the fixed text of its code. The response never contains prompts, message text, provider or model ids, or the transition history. There is no `run.interrupted` event: after a restart the event buffer is gone, so a client learns the outcome from this endpoint.

Page (`{ items, nextCursor }`): `nextCursor` is an opaque string, or `null` on the last page. Send it back unchanged as `?cursor=`.

Limits: user text is at most 32,000 characters and a title at most 200, both counted in UTF-16 units after trimming. A request body is at most 256 KiB. One conversation has at most one active run, and the server runs at most 8 runs at once.

Send and reload, with curl:

```text
curl -s -X POST http://127.0.0.1:3000/api/v1/conversations -H 'Content-Type: application/json' -d '{"title":"Demo"}'
curl -s -X POST http://127.0.0.1:3000/api/v1/conversations/$CONV/messages -H 'Content-Type: application/json' -d '{"text":"Hello"}'
curl -sN http://127.0.0.1:3000/api/v1/runs/$RUN/events
curl -s -X POST http://127.0.0.1:3000/api/v1/runs/$RUN/cancel
```

`infrastructure/scripts/p2-05-curl-flow.sh` runs the whole flow, including validation errors, a send during a run, a cancel and an archive, and exits non-zero on the first unexpected status. It needs a running server. `pnpm dev:fake` starts one with a scripted fake model and no gateway credentials (development only, never for real data). A run of that script on 2026-12-02 used the scripted model, not the real gateway.

`infrastructure/scripts/p3-04-tool-flow.sh` does the same for the agent loop (P3-04): against `pnpm dev:fake`, `/echo hello` makes the scripted model call the dev-only `system.echo` tool (events `tool.requested`, `tool.started`, `tool.completed`, a tool-role message and a final answer), and `/loop` calls it in every round until a limit stops the run. Production registers `system.get_time` only (P3-07), and `system.echo` is registered by the dev entry only. The loop bounds come from `ANTON_AGENT_MAX_TOOL_ROUNDS`, `ANTON_AGENT_MAX_TOOL_EXECUTIONS`, `ANTON_AGENT_MAX_WALL_CLOCK_MS`, `ANTON_AGENT_MAX_TRANSIENT_RETRIES`, `ANTON_TOOL_MAX_RESULT_CHARS` and `ANTON_RUN_RESULT_BUDGET_CHARS` (see `.env.example`).

#### Routing behaviour

- Only the listed methods exist. Any other method, a HEAD request (GET routes do not get a HEAD twin, so HEAD cannot open a stream), and any unknown path answer `404 not_found`, not 405.
- A trailing slash is not normalized. `GET` or `PATCH /api/v1/conversations/` is read as an empty id and answers `400 validation_failed`. `POST /api/v1/conversations/` answers `404`.
- `POST` without a body is allowed where no body is needed (create and cancel). An empty body with a JSON content type counts as no body. `curl -d ''` sends a form content type and gets `415`.
- Without a configured model provider, `POST .../messages` answers `503 model_unavailable`. Everything else keeps working.

#### Access policy and CORS

The server listens on loopback only unless `ANTON_AUTH_MODE=required` with an `ANTON_ALLOWED_ORIGINS` list (P5-06, ADR-0042), and checks every request before routing:

- `Host` must be `localhost`, `127.0.0.1` or `[::1]` with the configured port, otherwise `403 forbidden` (DNS rebinding).
- `Origin`, when present, must be the server's own origin or listed in `ANTON_ALLOWED_ORIGINS` (comma-separated, exact `scheme://host[:port]`, no path, no wildcard, at most 16). The development default is the Vite origins (`http://localhost:5173`, `http://127.0.0.1:5173`). The production default is none. A request without `Origin` (curl) is allowed.
- A request marked cross-site by `Sec-Fetch-Site` needs an allowed `Origin`, and a top-level navigation (`Sec-Fetch-Mode: navigate`) is allowed only for GET.
- The server sends no CORS headers and answers no preflight. Web clients use same-origin relative URLs: the Vite dev proxy forwards `/api` with `changeOrigin: true`, and production serves the client from the API origin.

Request logs hold the method, the path without the query string and the request id. Bodies, headers and message text are never logged.

## 10.4 Streaming protocol

SSE events should be versioned and typed. Example conceptual event:

```json
{
  "type": "assistant.delta",
  "runId": "run_...",
  "conversationId": "conv_...",
  "timestamp": "ISO-8601",
  "payload": {
    "text": "Hello"
  }
}
```

Potential event types:
- `run.started`
- `assistant.delta`
- `assistant.message`
- `tool.requested`
- `tool.started`
- `tool.completed`
- `approval.required`
- `run.completed`
- `run.failed`
- `run.cancelled`

Implemented in P2-03 to P2-05 (ADR-0014) and P3-04 (ADR-0023): the types are the nine events `run.started`, `assistant.delta`, `assistant.message`, `tool.requested`, `tool.started`, `tool.completed`, `run.completed`, `run.failed` and `run.cancelled`. `approval.required` is planned (P5). Each event is one SSE frame (`id: <seq>`, `event: <type>`, `data: <JSON>`), where `seq` starts at 1 per run and has no gaps. The stream starts with `retry: 3000`, sends a `: ping` comment every 15 seconds and ends after the terminal event (`run.completed`, `run.failed` or `run.cancelled`). A client that reconnects sends `Last-Event-ID: <last seq>` and receives only the later events. The server keeps at most 8,192 events or 1 MiB per run and the last 50 runs, for 5 minutes after the run ends.

Tool events (P3-04, [ADR-0023](adr/0023-bounded-agent-loop.md)) carry facts only, never arguments, results or the provider call id. Per tool call the order is `tool.requested`, `tool.started`, `tool.completed`:

| Event | Payload |
| --- | --- |
| `tool.requested` | `messageId` (the assistant message of the round), `callOrdinal` (per-run integer from 1), `toolId` (registry ID, or `null` when the model named a tool that was not offered) |
| `tool.started` | `callOrdinal`, `toolId` |
| `tool.completed` | `callOrdinal`, `toolId`, `executionId` (`exec_...`), `durationMs`, `outcome` (`succeeded` with `resultChars` and `truncated`; `rejected` with a `reason`; `failed` with a `code`; `timed_out`; `cancelled`) |

The text of a tool round, if the model wrote any, is announced with `assistant.message` when the round is stored. A round with no text publishes no `assistant.message`, and its stored row has an empty text. A run that hits a limit ends with `run.completed` (finish reason `stop`) after a final `assistant.message` that contains the fixed limit notice. `run.failed` and `run.cancelled` carry the `messageId` of the assistant message still open at the end of the run, or `null` when none is open. The web client shows the tool events as activity rows (P3-08), and message DTOs do not expose the `limitReached` metadata.

Title rule (P2-08, [ADR-0019](adr/0019-conversation-navigation-and-history-ui.md)): when the first message is sent to a conversation whose title is still `New conversation`, the server sets the title from that message: whitespace collapsed to single spaces, control, bidi, zero-width and invisible characters removed, at most 60 code points plus `…`, unchanged if nothing visible remains. An explicit title is never overwritten. As a result `title` in conversation responses carries the start of the person's first message. A secret pasted at the start of a first message would show in the title, which is a documented limitation with no redaction.

SSE errors arrive as a normal JSON error before the stream starts: `400 bad_request` (bad `Last-Event-ID`), `404 run_not_found` (unknown run, or a run lost in a restart), `410 replay_gap` (the missed events are no longer buffered: reload the conversation from `/messages`) and `503 sse_capacity` (32 open streams).

Do not send hidden chain-of-thought. User-facing activity should be concise operational status.

## 10.5 Web UI features

The web app (`apps/web`) reaches the API only through `packages/api-client` (`@anton/api-client`), a framework-agnostic typed client that mobile and desktop clients can reuse. It validates every response with the shared schemas, reads the event stream with `fetch` (not `EventSource`) so it can resume with `Last-Event-ID`, and reconnects with backoff. The client is documented in [ADR-0017](adr/0017-web-client-and-api-client.md). In development the browser calls relative URLs and the Vite proxy forwards `/api/` to the backend.

Chat UI (P2-07, [ADR-0018](adr/0018-chat-ui-run-state-and-markdown-rendering.md)): one `useRun` hook per conversation owns history, the send, the event subscription and cancel. Deltas are shown as a preview and the final `assistant.message` text replaces them. A lost stream is recovered once by reloading the history and `activeRunId` and replaying the run from `seq` 0, then it shows a Reload action. Leaving a conversation aborts the stream but never cancels the run. Assistant text is rendered as sanitized Markdown (no raw HTML, no images, links limited to http, https and mailto), user text as plain text, and error text is always a fixed client-side string.

Conversation history UI (P2-08, [ADR-0019](adr/0019-conversation-navigation-and-history-ui.md)): the route is the source of truth for the open conversation (`/` and `/c/:id`, an in-house History API router; an unknown or malformed id shows a not-found notice with a link home). The sidebar lists conversations (30 per page with Load more), renames inline (optimistic) and archives with an Undo toast. Titles are shown as text only. The list refreshes when a conversation is created, a send is accepted, a run ends and on archive or restore, with no polling. Known gaps: archived conversations cannot be listed after the Undo toast is gone, no cross-tab sync, and messages are still read from the oldest page (a tail parameter is deferred). A production server must serve `index.html` for these paths (P10-01).

Initial UI:
- Responsive two-panel layout.
- Conversation sidebar.
- Main message view.
- Composer with send/cancel.
- Streaming response display.
- Tool activity indicator.
- Approval card.
- Error and connection status.
- Basic settings.

Later UI:
- Memory browser.
- Tool/integration management.
- Job/task dashboard.
- Voice mode.
- Usage information.
- Search across conversations.

## 10.6 Client authentication

Local-only development may use a development mode bound to localhost. Before remote access, implement authentication and session management.

For a single-user deployment:
- Pairing or one-time setup token.
- Secure session cookie or equivalent.
- CSRF protections where applicable.
- Rate limiting on sensitive endpoints.
- Revoke sessions.
- Do not embed gateway credentials in clients.

## 10.7 API compatibility and errors

Use shared request/response types for web and future clients (`packages/shared/src/api`), but do not couple clients to internal database models. DTOs are separate from domain objects, so a new internal field never reaches a client unless a mapper copies it. New DTO fields are additive. The hand-written reference in 10.3 and the shared schemas are the contract. An OpenAPI document is deferred: Zod 4 can generate JSON Schema from the same schemas later.

### 10.7.1 Error shape

Every error response has this body and an `x-request-id` header with the same id:

```json
{
  "error": {
    "code": "validation_failed",
    "message": "The request is not valid.",
    "requestId": "req_01K...",
    "fields": [{ "path": "body.text", "code": "custom" }]
  }
}
```

`message` is fixed text per code and never quotes the request, a value, an upstream error or a stack. `fields` appears only on `validation_failed`: at most 10 entries, each a dotted path prefixed `body.`, `params.` or `query.` and a Zod issue code. A key name is echoed only if it is plain letters, digits or underscores, otherwise the segment is `?`. Unknown key names and submitted values are never returned. Server errors (5xx) are always `internal_error` with the text "Internal server error". The client can parse any error body with `apiErrorBodySchema`.

| Status | Code                     | Meaning                                                                                      |
| ------ | ------------------------ | -------------------------------------------------------------------------------------------- |
| 400    | `validation_failed`      | Body, path parameter or query failed the schema, including oversize text or title. Has `fields`. |
| 400    | `invalid_text`           | Message text is empty, or has control or hidden formatting characters.                       |
| 400    | `invalid_title`          | Title is empty after trimming.                                                               |
| 400    | `invalid_cursor`         | The page cursor is not one the server issued.                                                |
| 400    | `invalid_page_limit`     | The page limit is not an integer from 1 to 200.                                              |
| 400    | `bad_request`            | Malformed JSON, a poisoned object, a bad URL escape or a bad `Last-Event-ID`.                |
| 403    | `forbidden`              | The access policy refused the Host, Origin or Fetch Metadata.                                |
| 404    | `conversation_not_found` | Unknown conversation.                                                                        |
| 404    | `message_not_found`      | Unknown message.                                                                             |
| 404    | `run_not_found`          | Unknown run on `GET /runs/:id` or the event stream (cancel never answers this).              |
| 404    | `not_found`              | Unknown route, unsupported method or HEAD.                                                   |
| 409    | `conversation_archived`  | The conversation is archived: unarchive it first.                                            |
| 409    | `conversation_busy`      | The conversation already has a run in progress.                                              |
| 410    | `replay_gap`             | The events after `Last-Event-ID` are no longer buffered.                                     |
| 413    | `payload_too_large`      | The body is over 256 KiB.                                                                    |
| 414    | `uri_too_long`           | A path parameter is over 128 characters.                                                     |
| 415    | `unsupported_media_type` | The content type is not JSON. (`text/plain` is parsed and fails validation with 400.)        |
| 500    | `internal_error`         | Unexpected failure. Details are only in the server log.                                      |
| 503    | `model_unavailable`      | No model provider is configured.                                                             |
| 404    | `memory_record_not_found` | The memory does not exist (or was deleted). |
| 409    | `memory_invalid_transition` | The review status change is not allowed (for example confirming a confirmed memory). |
| 409    | `memory_duplicate`       | An identical live memory exists. |
| 400    | `memory_content_refused` | The memory text looks like a password or key. |
| 503    | `memory_disabled`        | No vault is configured (or it could not be opened at start): the memory routes are off.      |
| 503    | `memory_unavailable`     | A reindex could not list the vault (gone, too many notes, too deep). The index is unchanged. |
| 503    | `capacity_exceeded`      | Too many runs are in progress (8).                                                           |
| 503    | `shutting_down`          | The server is stopping.                                                                      |
| 503    | `sse_capacity`           | Too many open event streams (32).                                                            |

Also in the code list for errors Fastify or the network layer raise: `unauthorized` (401), `method_not_allowed` (405), `too_many_requests` (429) and `request_error` (any other 4xx such as 408 for a stalled request or 431 for oversized headers). The server does not send 401 or 429 yet: authentication and rate limits are planned (P5-06). Errors raised before routing (a bad URL escape, an over-long path parameter, oversized headers, a malformed request line) use the same body.
