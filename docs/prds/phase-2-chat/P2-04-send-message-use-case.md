# P2-04 — Send-message use case (no tools)

**Phase:** 2 · **Depends on:** P1-02, P2-02, P2-03 · **Size:** M

## Goal
The application service that takes a user message, calls the model provider, streams the answer through the event bus and persists everything. This is the first end-to-end backend slice. Tools are added in Phase 3.

## Scope
- `apps/server/src/application/send-message.ts`: `sendMessage({ conversationId, text })` returns `{ runId }` immediately and processes asynchronously.
- Steps: persist user message, build provider request from history (simple last-N window), call `provider.stream`, publish `assistant.delta`, persist the final assistant message with usage, publish `run.completed`.
- Failure path: normalized provider error leads to `run.failed` with a safe message; the partial assistant message is marked `failed`.
- Cancellation: an `AbortController` per active run held in an `ActiveRuns` registry; `cancel(runId)` aborts and publishes `run.cancelled`.
- Uses the provider through the interface only (fake provider in tests).

## Out of scope
Tools, memory retrieval, durable run table and state machine (P3-01). Right now run state is minimal.

## Design
- Use case depends on interfaces (`ModelProvider`, repositories, `EventBus`, `Clock`, `IdGenerator`), all injected.
- Background processing is a plain async function started by the use case. It always settles, and errors are caught and turned into `run.failed`, never swallowed.
- A conversation allows one active run at a time; a second send gets a conflict error.

## Tasks
- [x] Implement the use case and `ActiveRuns` (`send-message.ts`, `active-runs.ts`; `active-runs.test.ts`).
- [x] Unit tests with `FakeProvider`: happy path ("persists both messages and publishes the exact event sequence"), provider error ("keeps the partial text, publishes only a safe error and leaks nothing"), cancel mid-stream ("stops the run, keeps the partial text and aborts the provider"), concurrent send rejected ("rejects a second send to a busy conversation and leaves the rows alone"), history window (`history-window.test.ts`, "uses earlier turns as history and drops unfinished assistant rows").
- [x] Verify persisted messages and event sequence in the same tests (`send-message.test.ts`, `send-message.failures.test.ts`: `expectSingleTerminal` checks exactly one terminal event per run).

## Acceptance criteria
- [x] Event order is `run.started`, deltas, `assistant.message`, `run.completed` (test "persists both messages and publishes the exact event sequence").
- [x] Cancelling stops further deltas and records `cancelled` (tests "stops the run, keeps the partial text and aborts the provider" and "cancels even when the done event is already queued behind the abort").
- [x] No provider-specific types appear in this module. Checked by grep: the non-test files import only `ModelProvider`, `ModelRequest`, `ModelStreamEvent`, `ProviderError` and `ProviderErrorKind` from `@anton/model-providers`. There is no automated test or lint rule for this, so a later change is not caught mechanically.

## Verification
Tests only at this stage. Manual check after P2-05.

Spec refs: FR-001, FR-003, §6.2 (subset), §6.10.

## Completion notes

Decision record: [ADR-0015](../../adr/0015-send-message-use-case-and-run-lifecycle.md).

Deviations from the PRD text:

- **`sendMessage` is synchronous.** It returns `{ runId }` after `run.started` is published, and only the run is asynchronous. The repositories and the bus are synchronous, so the slot claim, the rows and `run.started` are atomic.
- **Archived conversations are rejected** (`conversation_archived`), which settles the open question of ADR-0013.
- **Wiring and recovery were done here**, not in P2-05: `createChatServices` is called in `main.ts`, and `failInterruptedStreaming` marks orphaned `streaming` rows `failed` once at startup. The services are not passed to `buildApp` yet, so there is still no route.
- **A total run deadline** (`MAX_RUN_DURATION_MS`, 11 minutes) ends a stuck run as `failed` with a retryable `timeout`. The PRD does not mention it. Without it a provider that never ends would hold a slot and a bus run forever.
- **Stricter user text validation** than the event schema (controls, format characters, the tag block and lone surrogates are rejected).
- **`cancelRun` takes only a `runId`** and returns `cancel_requested` or `not_active`. Cancelling publishes `run.cancelled` through the normal settle path rather than directly.

Not proven by tests, and left open: consecutive user messages and stream usage against the real gateway (added to [live-checks](../../live-checks.md)).

What P2-05 inherits (full list in ADR-0015): an explicit body limit and a strict Zod body, uniform 404s with authorization before cancel and stream, the `SendMessageError` to HTTP mapping (400, 404, 409, 503), wiring `services` into `buildApp` with 503 `model_unavailable` when `chat` is `undefined`, and no logging of `request.body`.
