# ADR-0015: Send-message use case and run lifecycle

- Status: Accepted
- Date: 2026-12-02

## Context

P2-04 is the first end-to-end backend slice: take a user message, call the provider, stream the answer through the event bus and persist everything (FR-001, FR-003). It has to honor the obligations of ADR-0013 (repositories) and ADR-0014 (events): a terminal event for every run, fixed error messages only, one active run per conversation, `run.started` on the bus before the caller has the `runId`, and a recovery step for messages a crash left `streaming`.

`agent-runtime` does not exist yet (P3-04), so the use case needs a home that already respects the dependency rules. Run state is minimal until the durable run table (P3-01). Everything that reaches the use case from outside is untrusted: the user text crosses a JavaScript boundary, and the provider stream carries model text and error objects that can quote prompts or keys. The repositories are synchronous (ADR-0013), the bus delivers synchronously (ADR-0014), and the server is one process for one user.

## Decision

### Placement and style

The use case lives in `apps/server/src/application` and is exported through `index.ts` (`createChatService`, `createChatServices`, `SendMessageError`, the limits). When P3-04 introduces `agent-runtime`, the model loop (`consumeStream`) moves there. Persistence, publishing and settling stay in the application layer, because `agent-runtime` sees only interfaces.

It is built as closure factories over injected dependencies (`createChatService`, `createRunSettler`, `createActiveRuns`, `createRunPublisher`). There are no Strategy or Command classes: a function covers each case. Non-test files import from `@anton/model-providers` only `ModelProvider`, `ModelRequest`, `ModelStreamEvent`, `ProviderError` and `ProviderErrorKind`, so no vendor type enters the module. The test harness is excluded from the build in `apps/server/tsconfig.build.json`.

```mermaid
stateDiagram-v2
  [*] --> Rejected: validation, conversation, slot or bus refuses
  [*] --> Running: slot claimed, user message and placeholder stored, run.started published
  Running --> Cancelling: cancelRun, shutdown
  Running --> Completed: done with stop or length and a non-empty answer
  Running --> Failed: provider error, bad finish, empty answer, deadline, store fault
  Cancelling --> Cancelled: abort observed
  Cancelling --> Completed: completed outcome already produced
  Completed --> [*]: assistant.message, run.completed, slot released
  Failed --> [*]: run.failed, slot released
  Cancelled --> [*]: run.cancelled, slot released
  Rejected --> [*]: SendMessageError, nothing stored
```

### `sendMessage` is synchronous and returns `{ runId }`

`sendMessage({ conversationId, text })` returns `{ runId }` and throws `SendMessageError` before any run exists. It is synchronous on purpose. The repositories and the bus are synchronous, so claiming the conversation slot, storing the rows and publishing `run.started` happen in one turn of the event loop with no interleaving. A client that learns the `runId` can subscribe and always finds `run.started` in the buffer. Only the background run is asynchronous.

Step order:

1. Refuse when shutting down.
2. Validate the text.
3. The conversation must exist and not be archived.
4. Claim the slot in `ActiveRuns` (one run per conversation, `MAX_CONCURRENT_RUNS` overall).
5. Append the user message (`complete`).
6. Read the recent history, build the request (system prompt plus history).
7. Append the assistant placeholder (empty, `streaming`).
8. Publish `run.started` with `userMessageId`.
9. Return `{ runId }` and start the background run.

If a step from 5 on throws, the slot is released and the error is rethrown. If the bus refuses `run.started`, the placeholder is moved to `failed` and the send is rejected with `shutting_down` (`bus_closed`) or `capacity_exceeded` (any other bus error).

### Errors

`SendMessageError` has a fixed message per code and no cause, because the cause could quote user text:

| Code                     | Message                                         | Cause                                                    |
| ------------------------ | ----------------------------------------------- | -------------------------------------------------------- |
| `invalid_text`           | The message text is not valid.                  | Text rules below.                                        |
| `conversation_not_found` | Conversation not found.                         | Unknown id.                                              |
| `conversation_archived`  | The conversation is archived.                   | Rejected: unarchive exists, so a client can recover.     |
| `conversation_busy`      | The conversation already has a run in progress. | The conversation already has an active run.              |
| `capacity_exceeded`      | Too many runs are in progress.                  | `MAX_CONCURRENT_RUNS` reached, or the bus refused a run. |
| `shutting_down`          | The server is shutting down.                    | After `shutdown()`, or the bus is closed.                |

The archived-append policy left open by ADR-0013 is therefore: the repository allows it, the use case rejects it.

### Limits (`chat-limits.ts`)

| Constant                  | Value               | Reason                                                                                                                                        |
| ------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `MAX_USER_TEXT_LENGTH`    | 32,000 UTF-16 units | Bounds the row size and the prompt.                                                                                                           |
| `HISTORY_WINDOW_MESSAGES` | 40                  | Bounds prompt size and cost per run.                                                                                                          |
| `HISTORY_MAX_CHARACTERS`  | 200,000             | A few huge messages cannot flood the prompt.                                                                                                  |
| `MAX_CONCURRENT_RUNS`     | 8                   | Stays below the bus cap of 50 runs (`MAX_RETAINED_RUNS`), so the bus does not refuse a started run for lack of room.                          |
| `MAX_RUN_DURATION_MS`     | 11 minutes          | Just above the 10 minute stream cap of the gateway adapter, so a healthy adapter ends first, and still finite for a provider that never ends. |

### User text validation

`validateUserText` accepts a string and returns it trimmed. The trimmed length must be 1 to `MAX_USER_TEXT_LENGTH`. It rejects C0 controls except `\n`, `\r` and `\t`, DEL, C1 controls, format characters (`\p{Cf}`: bidi overrides, zero-width space, BOM) except ZWNJ and ZWJ (needed by emoji sequences and some scripts), the tag block U+E0000 to U+E007F, and lone surrogates (SQLite would store them as U+FFFD). U+2028 and U+2029 are plain text and allowed. This is stricter than the event schema on purpose: text that can hide or reorder content never reaches the model or the history.

### History rules (`buildHistory`)

From the stored messages in sequence order, the prompt history keeps user rows of any status and assistant rows with status `complete` and non-empty content. System and tool rows are dropped. The last `HISTORY_WINDOW_MESSAGES` eligible messages are taken, then the character cap is applied from the newest backwards. The newest message is always kept, even alone over the cap. Leading non-user messages are dropped, so the history starts with a user message. The history is read before the placeholder exists, so it ends with the message just stored.

Consecutive user messages (left by a failed turn) are **not merged**: merging would rewrite what the user sent. This relies on the gateway accepting two user messages in a row. That is an **unverified assumption**, recorded as a live check in `docs/live-checks.md`.

`SYSTEM_PROMPT` is neutral and claims no tools or memory. P3-05 replaces it.

### Stream consumption (`consumeStream`)

- The abort signal is checked first, and every read of the provider iterator is **raced against the abort**. A provider that ignores the signal or never yields cannot hang cancel or shutdown. The iterator is then closed in the background (`return()` is not awaited), and a late failure of the abandoned read is only logged.
- A text delta is published, and only then accumulated, in `RunPublisher.delta` through its `onPublished` callback. Stored text therefore never exceeds what clients saw, even when the bus refuses a later piece. Pieces are split at `MAX_DELTA_TEXT_LENGTH` without cutting a surrogate pair.
- A high surrogate at the end of a chunk is carried to the next chunk. A lone surrogate is dropped, and a dangling one at the end of the stream is dropped.
- The answer is capped at `MAX_ASSISTANT_TEXT_LENGTH` (100,000). Past the cap the text is cut at a code point and the run completes with `finishReason: "length"`.
- Only the finish reasons `stop` and `length` complete a run. `tool_calls` and any reason the contract does not list (a gateway can send one) end as `failed` with `malformed-response`. Tool-call events are ignored, because no tools are offered. A stream that ends with no `done` and no `error` is `malformed-response`.
- An empty answer is `malformed-response` (an empty assistant message is useless, and some gateways reject it in the history).
- A `usage` event is kept for the final message. Usage goes through `normalizeUsage`: a count that is not a non-negative safe integer becomes 0, `costUsd` is kept only if finite and not negative, and no usage event gives 0 and 0. Stream usage is absent from the gateway adapter today (ADR-0009, ADR-0010), so `run.completed` carries 0 and 0 until the live checks show otherwise.
- An `EventBusError` from the publisher is not a provider failure. It rejects `consumeStream`, and the caller turns it into `failed` with `internal`.

### Settling (`createRunSettler`)

- **Exactly one terminal event per run.** `settle` is idempotent: the first outcome wins.
- **Persist, then publish.** The assistant message is moved from `streaming` with a compare-and-swap `transitionStatus`, and then the event is published, so a client that reacts to the event finds the stored state.
- `completed`: the message is stored `complete` with `providerMetadata` (`providerId`, `finishReason`, `usage`). Events: `assistant.message`, then `run.completed`. If the final write throws, the outcome becomes `failed` with `internal`, and the message is marked `failed`.
- `failed`: the message is marked `failed` and **keeps the partial text**. `run.failed` is published, and no `assistant.message`.
- `cancelled`: the message is marked `cancelled` and keeps the partial text. `run.cancelled` is published.
- If the bus refuses a terminal event as `invalid_event`, a fixed `run.failed(internal)` is published instead, which always passes the schema. The one error that is only logged is a terminal publish that fails with `bus_closed`: nothing can be done.
- The slot is released in a `finally`, right after the terminal publish, so a client that reacts to the terminal event can send again. `settle` never throws, so a fault in any step cannot leave a conversation locked.
- **Deadline.** `MAX_RUN_DURATION_MS` arms a timer that aborts the run. A deadline abort looks like a user cancel to the stream, so `deadlineExceeded` converts a `cancelled` outcome into `failed` with `timeout` (retryable). A run that already produced `completed` or `failed` keeps its outcome. The timer is unref'd and cancelled by `settle`.
- **Cancel racing completion.** A cancel seen before the `done` event is processed wins (the signal is checked after each read). A cancel that arrives after the stream returned `completed` does not change it.

### Error mapping (`toRunError`)

A failure becomes a `RunError` only through `safeRunError(code, retryable)`. The error message, cause and stack are never read. The table is keyed by `ProviderErrorKind` minus `cancelled`, typed as a `Record`, so a new kind fails compilation until it is mapped. At runtime an unknown kind, a non-`ProviderError`, an `UnsupportedCapabilityError` and a `cancelled` error become `internal`, not retryable. `retryable` comes from the `ProviderError`.

### `cancelRun`, shutdown and startup

- `cancelRun(runId)` returns `cancel_requested` for an active run (the first call sets `cancelling` and aborts, later calls are no-ops) and `not_active` for anything else. An unknown, finished or never-existing id gives the same answer, so there is no enumeration.
- **Shutdown order:** the HTTP server closes first (no new send), then `chat.shutdown()` refuses new sends, aborts the active runs and awaits idle (the runs end through the normal cancelled path while the bus is still open), then the bus closes, then the database closes. It is composed in `main.ts` as `createShutdownCloser(createServicesCloser(app, services), database)`. `shutdownChatServices` closes the bus even when the chat shutdown fails and rethrows that failure. A failed start-up after the database opened runs `services.shutdown()` and closes the database.
- **Startup recovery.** `createChatServices` called `recoverInterruptedMessages` once, before the server listens, which called the new `MessageRepository.failInterruptedStreaming()`: one atomic statement that marks every `streaming` row `failed`, changing no content, sequence or `updatedAt`, and returns the count. It must never run while runs exist. P3-01 replaced `recoverInterruptedMessages` with `reconcileInterruptedRuns`, which marks unfinished runs `interrupted` and then calls `failInterruptedStreaming` directly as an orphan sweep ([ADR-0020](0020-durable-run-state-machine-and-startup-reconciliation.md)).
- **What remains:** the user message stays stored when a later step fails (history read or placeholder write), because it was accepted input and the repositories have no delete. A retry then leaves consecutive user messages, which the history does not merge.
- Without a gateway, `createChatServices` builds no chat service (`chat` is `undefined`).

### Other changes

- `IdPrefix` gained `run`. `createTestIds` in the database contract suite was updated, as ADR-0014 required. Run ids are `run_` plus a ULID.
- `MessageRepository.failInterruptedStreaming()` was added to the domain port, the SQLite repository, the in-memory fake and the contract suite.

### Logging

Only ids, kinds, codes, counts and durations are logged, and the end-of-run line has `outcome`, `durationMs`, `deltaCount` and `outputChars`. `describeError` logs a `RepositoryError` or `EventBusError` code, a `ProviderError` kind, or the class name, never a message, cause or stack. Prompts, answers and user text are never logged.

## Alternatives

- **An async `sendMessage`.** Rejected: the claim, the rows and `run.started` would no longer be atomic, and the client could subscribe before `run.started` exists.
- **Strategy or Command classes for the run steps.** Rejected: closures over injected dependencies are the lightest form.
- **A durable run table now.** Rejected: that is P3-01. A message status and an in-memory `ActiveRuns` are enough for text-only runs.
- **Client-supplied run ids.** Rejected: the server generates them, so a client cannot collide with or guess another run, and a replayed id cannot reopen a closed run.
- **Merging consecutive user messages.** Rejected: it rewrites user input. The cost is the unverified gateway assumption above.
- **A database transaction around the user message and the placeholder.** Rejected: the repositories each use `withTransaction`, which refuses nesting (ADR-0013). The remaining case (a user message with no reply) is acceptable and documented.
- **Accepting a send to an archived conversation.** Rejected: unarchive exists, and a hidden conversation silently growing is surprising.
- **Awaiting the provider iterator's `return()`.** Rejected: a provider that ignores the abort could then hold shutdown.

## Consequences

- A failed turn leaves a user message with no assistant reply, and a failed or cancelled assistant row that keeps partial text. The next send then has consecutive user messages in its history.
- Runs and their events live in memory. A restart loses them: `failInterruptedStreaming` marks the rows `failed`, and the client reloads from SQLite. (Since P3-01 the run state is durable, see [ADR-0020](0020-durable-run-state-machine-and-startup-reconciliation.md). Events still live in memory.)
- `ActiveRuns` and the status `running` or `cancelling` are in memory only, and so is the one-run-per-conversation rule. That holds for one process. (Since P3-01 the `runs` table and a partial unique index enforce the rule, and `ActiveRuns` is only the in-process abort handle, slot and cap, ADR-0020.)
- Usage is zero on every stream until the gateway sends stream usage. Cost tracking is not meaningful yet.
- Eight concurrent runs and an 11 minute deadline are fixed constants. A measured need can change them.

### Obligations for later PRDs

P2-05 (conversation API): fulfilled in P2-05 ([ADR-0016](0016-conversation-http-api.md)), except authorization and the P5-06 items:

- Set an explicit `bodyLimit` of about 256 KiB. Validate the body with a strict Zod object. Require a JSON content type. Done: `bodyLimit` is 262,144, schemas are `z.strictObject`, other content types get 415.
- Answer uniformly 404 for unknown and unauthorized conversations and runs. Authorize the conversation and the `runId` before cancel or stream. Unknown ids answer alike. Authorization is deferred to P5-06: there is no identity yet.
- Map `SendMessageError` and `RepositoryError` codes to fixed responses. Never log `request.body`. Done: two exhaustive tables in `api/error-mapping.ts`, and the request logger records the method and path only.
- Wire the services into `buildApp`. Answer 503 `model_unavailable` when `chat` is `undefined`. Done in `startServer`.
- The SSE route is GET only. Done. An idempotency key for sends comes later (open).
- Rate limiting and an Origin and CSRF check must exist before any non-loopback access (P5-06). Open for rate limiting. A Host and Origin allowlist and Fetch Metadata checks exist already, and the server only binds loopback.

P3-01 (durable runs):

- A runs table replaces `ActiveRuns` and the in-memory status. Reconciliation replaces `failInterruptedStreaming`. (Done in P3-01 with one change: `failInterruptedStreaming` is kept as an orphan sweep, see ADR-0020.) The provider and model of each run go into the runs row, not into message metadata (today only `providerId` is stored, in the message metadata).

P3-04 (agent loop):

- The `tool_calls` finish and the tool-call events, now rejected or ignored, move into the loop. Persistence, publishing and settling stay in the application layer.

P3-05 (context builder):

- The context builder replaces `SYSTEM_PROMPT` and the history window, and frames stored and retrieved content as untrusted data.
