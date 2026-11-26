# P7-03 — Retry, backoff, idempotency

**Phase:** 7 · **Depends on:** P7-01 · **Size:** M

## Goal
Failures are retried sensibly, repeated failures stop, and retries never repeat a side effect.

## Scope
- Error classification: handlers throw `TransientError` or `PermanentError`. Unknown errors are treated as permanent after the first attempt unless configured otherwise.
- Exponential backoff with jitter and a maximum delay, using the attempt count (spec §13.4).
- After max attempts: move to `failed` (dead-letter state), keep the payload and error history, and raise an internal event for notification.
- Idempotency: a unique idempotency key per job, enforced by a DB constraint. Side-effecting handlers record a completion marker keyed by the idempotency key inside the same transaction as the effect where possible, or check the marker before acting.
- User actions: cancel, retry a failed job, pause a repeatedly failing schedule.

## Out of scope
Distributed workers.

## Design
- Retry policy is a small pure function: `(error, attempt, policy) => { retry: boolean, delayMs }`. It is exhaustively unit-tested.

## Tasks
- [ ] Error types, policy function, queue integration.
- [ ] Idempotency helper for handlers with a worked example.
- [ ] Tests (spec §18.2, §18.3): duplicate job delivery gives one effect, a retry after a transient failure, a permanent failure is not retried, the dead-letter path, a crash between effect and completion does not repeat the effect.

## Acceptance criteria (phase 7 core gate)
- Jobs survive restart.
- A duplicate event does not repeat side effects.
- Failures are visible and bounded.

## Verification
Run the reliability tests, plus a manual run with a handler that fails twice and then succeeds.

Spec refs: FR-007, §13.4, §18.2, §18.3.
