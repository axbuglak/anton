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
- [ ] Implement the use case and `ActiveRuns`.
- [ ] Unit tests with `FakeProvider`: happy path, provider error, cancel mid-stream, concurrent send rejected, history window.
- [ ] Verify persisted messages and event sequence in the same tests.

## Acceptance criteria
- Event order is `run.started`, deltas, `assistant.message`, `run.completed`.
- Cancelling stops further deltas and records `cancelled`.
- No provider-specific types appear in this module.

## Verification
Tests only at this stage. Manual check after P2-05.

Spec refs: FR-001, FR-003, §6.2 (subset), §6.10.
