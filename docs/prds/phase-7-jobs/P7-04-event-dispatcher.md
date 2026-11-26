# P7-04 — Event dispatcher

**Phase:** 7 · **Depends on:** P7-01 · **Size:** S

## Goal
Route internal and external events to handlers, with durable work handed to the job queue instead of running inline.

## Scope
- Event categories (spec §13.5): user, scheduled, external, internal. Typed payloads with Zod.
- `EventDispatcher`: `subscribe(type, handler)` and `dispatch(event)`. Handlers either do cheap in-process work or enqueue a job.
- Deduplication by event ID for external events (webhooks, Home Assistant, Telegram updates), using a bounded recent-ID table in SQLite.
- Handler errors are caught, logged and audited. One failing handler never blocks others.

## Out of scope
A message broker. Fan-out beyond the process.

## Design
- **Observer** pattern, kept separate from the per-run SSE `EventBus` (P2-03). That one is for client streaming. This one is for application reactions. Do not merge them.

## Tasks
- [ ] Dispatcher, dedupe table, error isolation.
- [ ] Tests: ordering per type, dedupe, a handler throwing, an unsubscribe.

## Acceptance criteria
- A duplicate external event is dropped.
- Slow work is always queued, never run in the dispatch path.

## Verification
Unit tests only.

Spec refs: §13.2, §13.5.
