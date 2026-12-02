# P2-03 — Event bus and SSE contract

**Phase:** 2 · **Depends on:** P0-03 · **Size:** M

## Goal
A typed event contract and an in-process event bus, plus an SSE transport, so streaming is defined once for all clients.

## Scope
- `packages/shared` (or `domain`): `AntonEvent` discriminated union. Initial types: `run.started`, `assistant.delta`, `assistant.message`, `run.completed`, `run.failed`, `run.cancelled`. Tool and approval events are added in P3/P5. Every event carries `type`, `version`, `runId`, `conversationId`, `timestamp`, `payload` (spec §10.4).
- `EventBus` interface with an in-memory implementation: `publish`, `subscribe(runId)`.
- A small per-run event buffer so a client that connects late, or reconnects with `Last-Event-ID`, can replay missed events.
- SSE writer utility for Fastify (headers, heartbeats, close on terminal event, cleanup on disconnect).

## Out of scope
Producing events (P2-04), the HTTP route (P2-05). WebSockets.

## Design
- **Observer pattern** via the bus. Producers do not know about transports.
- Events never contain chain-of-thought or secrets; payload schemas are validated before publish.
- Buffer is bounded (size and TTL) and is not a source of truth. Durable state lives in SQLite.

## Tasks
- [x] Event schemas (Zod) and TypeScript types.
- [x] In-memory bus with bounded replay buffer.
- [x] SSE formatter and writer with heartbeat.
- [x] Tests: ordering, late subscriber replay, `Last-Event-ID` resume, subscriber cleanup on disconnect, invalid payload rejected.

## Acceptance criteria
- [x] Subscribers receive events in order; replay works.
- [x] No listener leaks after a disconnect: one integration test runs 300 connect and abort cycles and finds no subscribers, slots, schedules or sockets left, and the bus unit tests run 10,000 subscribe and unsubscribe cycles.
- [x] Event types are exported for the web client via the shared package (`@anton/shared` re-exports the types from `domain` and exports the schemas, limits, `RUN_ERROR_CODES`, `safeRunError`, `isTerminalEvent` and the parse functions).

## Verification
- [x] Integration test with a real HTTP SSE client reading a scripted sequence (`apps/server/src/sse/stream-run-events.integration.test.ts`: ids 1 to 6 in order, resume with `Last-Event-ID: 3`, late join, 400, 404 and 410 answers, heartbeat, abort cleanup, shutdown).

Spec refs: FR-003, §6.9, §10.4.

## Completion notes

Decision record: [ADR-0014](../../adr/0014-event-contract-and-sse-transport.md). OKF concept: `decisions/event-contract-and-sse`.

Deviations from the PRD text:
- The PRD said `packages/shared` (or `domain`). The event types and the `EventBus` port are in `packages/domain` (so `agent-runtime` can import them), and the Zod schemas, limits and parse functions are in `packages/shared`. Compile-time assertions keep both in step.
- `SubscribeResult` has a `runEnded` flag, so a subscriber of an already finished run gets its replay and the transport ends the stream, with no listener registered.
- The first event of a run must be `run.started`, so a late event of an evicted run cannot start a phantom run.
- The replay buffer counts UTF-8 bytes of the event JSON, not string length.
- The run cap is deliberately low: `MAX_RETAINED_RUNS` is 50 (worst case about 50 MiB of event JSON). Live runs have no TTL, and 50 live runs make `publish` throw `run_limit`.
- Added beyond the PRD: a connection registry (`MAX_SSE_CONNECTIONS` 32), a bounded live write queue with backpressure, a `preClose` shutdown hook, and `sendErrorResponse` in `apps/server/src/app/error-handling.ts` for errors a route answers directly.
- No route and no `main.ts` wiring: the PRD puts the route in P2-05, so nothing is reachable over HTTP yet.

What later PRDs inherit:
- P2-04 publishes `run.started` before it returns the run id, always publishes a terminal event in a `finally`, maps provider errors only through `safeRunError` (with a test), keeps reasoning, tool arguments, secrets and prompts out of events, adds `run` to `IdPrefix` and the database contract suite's `createTestIds`, and allows one active run per conversation.
- P2-05 adds a `GET` route that validates `:runId`, authorizes before streaming (uniform 404), does its async work before `streamRunEvents`, calls `registerSseShutdown`, wires the bus, registry and scheduler in `main.ts`, and logs only the code, `runId` and `seq` in the `onListenerError` hook.
- The full list is in ADR-0014.
- The spec text (§6.9, §10.4) lists tool and approval events and omits `version` and `seq` in its example. The implemented contract adds `version` and `seq` and has only the six run and assistant events. Tool and approval events come in P3 and P5.
