# ADR-0052: Event dispatcher

Status: Accepted. Date: 2026-12-10.

## Context

P7-04 needs application reactions to events (user, scheduled, external, internal) with dedupe of external redeliveries and with slow work handed to the durable queue (ADR-0050). The per-run SSE `EventBus` (ADR-0014) serves clients and stays separate.

## Decision

- `createEventDispatcher` in `packages/jobs/src/events`. Event types are declared with `defineEvent` (type, category, Zod payload schema); `dispatch` validates the envelope and payload and rejects with a closed `EventDispatchError` code. Subscribing to an undeclared type is refused.
- Dispatch is awaited per delivery, handlers run in subscription order, and a per-type promise chain keeps events of one type in dispatch order even when callers do not await.
- Dedupe: external events only, by event id, through one atomic `INSERT OR IGNORE` into `event_dedupe` (migration 0012; id, type, time, never the payload). Pruned on each insert by age (7 days) and by count (10,000). The table survives restarts. An id evicted by the bound can be handled again: the bound is the stated tradeoff.
- Error isolation: a handler that throws or exceeds a timeout (default 1 s) is reported through `onHandlerError` with event id, type and a closed code (`handler_failed`, `handler_timeout`), and the next handler runs. The error message is never read. A timed-out handler cannot be cancelled in JS; its late result is ignored.
- Slow work: `ctx.enqueue` calls `queue.enqueue` with the idempotency key `evt:<eventId>:<key>`, so a repeated delivery cannot queue the same work twice. Handlers get no other way to do durable work.
- Audit: no audit event kind exists for handler failures, and ADR-0041 metadata is closed, so failures are logged (ids and code) only. Adding an `error.recorded` row would need a new resource type and a migration; deferred to the first real handler PRD.
- External payloads are untrusted data: never logged, never stored by the dispatcher, never interpreted as instructions.

## Hardening (security review)

- Dedupe key is `(event_type, event_id)`, so an id from one source cannot suppress another type. Event ids are `[A-Za-z0-9._:-]{1,100}`.
- Replay via eviction: an external event with `occurredAt` older than the dedupe age window, or more than 5 minutes in the future, is rejected (`event_too_old`, `event_in_future`), so an evicted id cannot be replayed past the window. New external ids are capped per type per minute (default 600, injectable clock), rejected with `rate_limited`, so a flood cannot push real ids out of the count bound. Residual risk: a replay inside the window after eviction by a flood below the rate cap (cap x window must stay under the row bound for full safety; default 600/min fits 10,000 rows for about 16 minutes only), and a source that forges `occurredAt`. Sources that sign events must verify the signature before dispatch.
- Pruning runs only after a real insert, and at most every 100 inserts or once a minute. Duplicates never prune.
- Job keys are `[a-z0-9_-]{1,20}`; the idempotency key is `evt:` plus a sha256 prefix of the length-prefixed event id and key, so no two (id, key) pairs collide. `ctx.enqueue` throws `handler_expired` after the handler timed out.
- Pending depth per type is bounded (1,000) and rejects with `queue_full`. Dispatching a type from inside a handler of that type is rejected (`reentrant_dispatch`, tracked with AsyncLocalStorage); a handler that needs follow-up work uses `ctx.enqueue`.
- At-most-once is deliberate. The dedupe row is inserted before handlers run and is not deleted when handlers fail, because a delete would reopen replay. Handlers should call `ctx.enqueue` as their first step: queued work is durable and idempotent, so a crash after the insert loses only the in-process part.

## Alternatives

Merge with the SSE bus (different consumers and lifetimes); an in-memory dedupe set (lost on restart); unbounded dedupe table; audit rows for failures now (widens closed audit schema).

## Consequences

Wired in `wire-jobs.ts` with no event types declared yet. Dedupe is at-most-once handling for external events: a crash between the dedupe insert and the handler loses the reaction, which suits queue-first handlers because they enqueue with an idempotent key; a source that must not lose events should enqueue before acknowledging.
