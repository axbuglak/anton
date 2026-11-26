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
- [ ] Event schemas (Zod) and TypeScript types.
- [ ] In-memory bus with bounded replay buffer.
- [ ] SSE formatter and writer with heartbeat.
- [ ] Tests: ordering, late subscriber replay, `Last-Event-ID` resume, subscriber cleanup on disconnect, invalid payload rejected.

## Acceptance criteria
- Subscribers receive events in order; replay works.
- No listener leaks after a disconnect (test with many connect/disconnect cycles).
- Event types are exported for the web client via the shared package.

## Verification
Integration test with a real HTTP SSE client reading a scripted sequence.

Spec refs: FR-003, §6.9, §10.4.
