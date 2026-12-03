---
type: Decision
title: Event contract and SSE transport (P2-03)
description: "Typed run events with per-run gap-free seq, an in-memory bus with bounded replay and lazy eviction, and an SSE transport with Last-Event-ID resume, backpressure and capacity limits; types in domain, schemas in shared, bus and transport in apps/server."
tags: [events, sse, event-bus, streaming, p2-03, security, limits]
generated: { by: agent/mcp, at: "2026-12-03T06:53:27Z" }
status: stable
---

Full record: docs/adr/0014-event-contract-and-sse-transport.md. Code: packages/domain/src/events.ts and event-bus.ts (types, port, EventBusError), packages/shared/src/events (Zod schemas, limits, RUN_ERROR_CODES, safeRunError, parse functions, terminal helpers), apps/server/src/events (in-memory bus, limits), apps/server/src/sse (formatter, writer, streamRunEvents, registry, shutdown hook). Since P2-05 the route GET /api/v1/runs/:id/events serves the stream (apps/server/src/api/run-routes.ts), and startServer wires the bus, registry and scheduler.

## Decisions
- Placement: event types and the EventBus port in domain (agent-runtime imports only domain). Schemas, limits, safe messages and parse functions in shared (web imports no server code). Bus and SSE in apps/server. Compile-time pins keep schema and domain types mutually assignable. RunUsage has `costUsd?: number | undefined` because Zod infers optional keys that way.
- Envelope: type, version 1, runId, conversationId, seq, timestamp, payload. seq is per run, starts at 1, gap-free, assigned by the bus. timestamp comes from the injected Clock. parseAntonEvent returns ok or a reason: malformed, unknown_type, unsupported_version.
- Six events: run.started, assistant.delta (text 1 to 16,384), assistant.message (up to 100,000), run.completed (finishReason stop or length, usage), run.failed (code, fixed message, retryable), run.cancelled. Terminal: completed, failed, cancelled. Exactly one terminal event per run, nothing after it (run_closed).
- IDs: run_, conv_, msg_ plus 1 to 64 alphanumerics. safeRunError(code, retryable) returns fixed texts. Producers never forward upstream error text.
- Bus: synchronous delivery with a per-run drain loop for re-entrancy. subscribe returns subscribed (replay, runEnded, subscription), unknown-run, or gap (firstAvailableSeq). First event of a run must be run.started. A throwing listener is dropped (listener-failed) and reported via onListenerError. A terminal event closes subscribers (run-ended). close() ends everything (bus-closed).
- Limits: 8,192 events and 1,048,576 UTF-8 bytes per run, 300,000 ms retention after terminal, MAX_RETAINED_RUNS = 50 (worst case about 50 MiB). Oldest events dropped first, newest always kept. Eviction is lazy against the injected clock, no timers. Live runs have no TTL. Earliest terminalAt finished run is evicted first. All 50 live: run_limit.
- SSE: id=seq, event=type, single-line JSON data with U+2028 and U+2029 escaped, retry 3000, heartbeat comment every 15,000 ms from an injected scheduler. Last-Event-ID strict (1 to 15 digits) else 400. 404 run_not_found, 410 replay_gap, 503 sse_capacity (MAX_SSE_CONNECTIONS = 32). Hijack with manual headers incl. reply.getHeaders() and x-request-id. Bounded write queue (262,144 bytes) for live frames only, replay exempt. Seq jump aborts the connection. 4 blocked heartbeat ticks drop the client. Slot released on socket close, cleanup idempotent. preClose hook ends streams on shutdown. No payload logging.
- Consequences: a client that falls behind the buffer gets 410 and reloads from SQLite. Events are in memory, so a restart loses them; P2-04 marks the orphaned streaming rows failed at startup (failInterruptedStreaming), P3-01 reconciles runs properly.

## Extension in P3-04 (ADR-0023)
- Three tool events join the contract (nine event types, version 1 unchanged): `tool.requested` (messageId, callOrdinal, toolId), `tool.started` (callOrdinal, toolId), `tool.completed` (callOrdinal, toolId, executionId, durationMs, outcome). Facts only: never arguments, results or the provider call id. `toolId` is the registry id (dot-separated lowercase, at most 64 characters) only for an offered tool, else null. `executionId` is an `exec_` id. The outcome mirrors the domain ToolExecutionOutcome (succeeded with resultChars and truncated, rejected with a reason, failed with a code, timed_out, cancelled), pinned by compile-time assertions in packages/shared/src/events/tool-outcome.ts.
- `run.failed` and `run.cancelled` carry `messageId` of the assistant message still open at the end of the run, or null when none is open (for example a cancel during a tool call). The web reducer ignores tool events until P3-08 but still advances lastSeq, and drops an empty completed assistant row (a tool-only round).
- A limit stop is a normal `run.completed` (finish reason stop) after an `assistant.message` holding the fixed notice. No new error code was added, so RunErrorCode is unchanged.

## Obligations for later PRDs
- P2-04: FULFILLED (ADR-0015). run.started is published before the runId is returned, every run path ends with exactly one terminal event, errors go only through safeRunError (tests check that only SAFE_RUN_ERROR_MESSAGES values reach run.failed), `run` is in IdPrefix and createTestIds, one active run per conversation and at most 8 runs overall, no prompts or secrets in events.
- P2-05: FULFILLED (ADR-0016) except authorization. Done: GET only with exposeHeadRoute false (HEAD answers 404, so it cannot take a slot), :runId validated with the schema pattern, async work before streamRunEvents, `await streamRunEvents(...); return reply`, registerSseShutdown called and registry, bus and scheduler wired in startServer, loopback-only bind enforced by loadConfig, onListenerError logs only code, runId and seq. Deferred to P5-06: authorize before streaming (no identity exists yet; unknown runs answer 404 run_not_found, cancel answers not_active for unknown and finished runs). Tokens never go in query strings (open until auth).
- P5-06 (OPEN): per-identity connection cap and auth. The Host and Origin allowlist (DNS rebinding) exists since P2-05, and P5-06 must keep it when it relaxes the loopback bind.

# Related Concepts
- [Chat repositories contract (P2-02)](chat-repositories.md): Builds on the repositories: run events reference stored message IDs, and orphaned streaming rows are recovered at startup since P2-04.
- [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md): A client that falls behind the in-memory buffer gets 410 and reloads the run from SQLite, the durable source of truth.
- [Server skeleton, request IDs and error shape](server-skeleton.md): Adds sendErrorResponse to the error handling, and the SSE shutdown hook and request-id header follow the server skeleton conventions.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-03, P2-04 and P2-05 are done; P5-06 inherits the open obligations listed here.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): Event types and the EventBus port sit in domain so agent-runtime can import them; schemas in shared; bus and SSE in apps/server.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Event text is untrusted: fixed run error messages, no payload logging, and model text stays inside the JSON data line.
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): The producer of these events; fulfils the P2-04 obligations.
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): Serves the stream route and fulfils the P2-05 obligations.
