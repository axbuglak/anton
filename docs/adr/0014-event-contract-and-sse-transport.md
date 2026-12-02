# ADR-0014: Event contract and SSE transport

- Status: Accepted
- Date: 2026-12-02

## Context

Streaming must be defined once for every client (spec §6.9, §10.4, FR-003). P2-04 will publish run events and P2-05 will serve them over HTTP. The web client (P2-06, P2-07) needs the event types and schemas without importing server code. `agent-runtime` may import only `domain` (ADR-0005), so the producer side needs the event types and the bus port there. Event text comes from the model and the provider, so it is untrusted, and error messages and logs must not carry it. The server is one process for one user, so a Redis, Kafka or broker is out of scope (`CLAUDE.md`).

## Decision

### Placement

```mermaid
flowchart TD
  subgraph domain["packages/domain (no imports)"]
    Types["AntonEvent types, RunError, RunUsage"]
    Port["EventBus, EventListener, SubscribeResult, EventBusError"]
  end
  subgraph shared["packages/shared"]
    Schemas["Zod schemas, limits, RUN_ERROR_CODES"]
    Safe["SAFE_RUN_ERROR_MESSAGES, safeRunError"]
    Parse["parseAntonEvent, parseAntonEventInput, isTerminalEvent"]
  end
  subgraph server["apps/server"]
    Bus["createInMemoryEventBus"]
    Sse["streamRunEvents, SSE writer, formatter, registry"]
  end
  Web["web client"]
  Schemas --> Types
  Bus --> Port
  Bus --> Parse
  Sse --> Port
  Sse --> Bus
  Web --> Schemas
```

- **Event types and the `EventBus` port live in `domain`**, because `agent-runtime` imports only `domain`. They are plain types, so `domain` stays free of Zod.
- **Schemas, limits, `RUN_ERROR_CODES`, safe messages, terminal helpers and the parse functions live in `shared`**, so a web client imports them without any server code. `@anton/shared` also re-exports the event types from `domain`.
- **The in-memory bus and the SSE transport live in `apps/server`**, the only place that wires concrete implementations.
- **Compile-time pins** (`Assert<MutuallyAssignable<...>>` in `packages/shared/src/events`) make the schema output and the domain type mutually assignable, in both directions, for the stored event, the producer input and the error-code list. Drift fails `typecheck`. `RunUsage.costUsd` is `costUsd?: number | undefined` because Zod infers an optional key that accepts an explicit `undefined`, and the schema must stay assignable to the domain type.

### Envelope

Every event has `type`, `version` (the literal `1`), `runId`, `conversationId`, `seq`, `timestamp` and `payload`. A producer sends `AntonEventInput` (no `seq`, no `timestamp`).

- `seq` is per run, starts at 1, has no gaps and is assigned by the bus. Gaps cannot appear inside the buffer, so a `seq` maps directly to a buffer index.
- `timestamp` is a UTC ISO string from the injected `Clock`, not from the producer. The schema accepts only the canonical `toISOString()` form.
- Schemas are strict (no unknown keys).
- IDs: `run_`, `conv_` and `msg_` followed by 1 to 64 alphanumeric characters. The patterns have no `m` flag, so a trailing newline fails.
- **Version semantics.** `version` is 1. `parseAntonEvent` never throws and never repeats its input. It returns `{ ok: true, event }` or `{ ok: false, reason }` where the reason is `unknown_type` (a type string this build does not know), `unsupported_version` (a known type with a `version` other than 1) or `malformed`. This lets a client built for an older contract tell a newer server's events from garbage, and decide to skip or warn. A missing `version` is `malformed`. `parseAntonEventInput` returns `path:code` issue strings only, because a Zod message can quote the rejected value.

### Events and caps

| Type                | Payload                                                     |
| ------------------- | ----------------------------------------------------------- |
| `run.started`       | `userMessageId`                                             |
| `assistant.delta`   | `messageId`, `text` (1 to 16,384 chars)                     |
| `assistant.message` | `messageId`, `text` (0 to 100,000 chars)                    |
| `run.completed`     | `messageId`, `finishReason` (`stop` or `length`), `usage`   |
| `run.failed`        | `messageId` (or null), `error { code, message, retryable }` |
| `run.cancelled`     | `messageId` (or null)                                       |

`usage` is `inputTokens`, `outputTokens` (non-negative safe integers) and an optional `costUsd` (non-negative). `error.message` is 1 to 200 characters and may not contain C0 or C1 controls, U+2028 to U+202E, zero-width or bidi controls, or U+FEFF. Tool and approval events are added in P3 and P5.

**Terminal events** are `run.completed`, `run.failed` and `run.cancelled` (`TERMINAL_EVENT_TYPES`, `isTerminalEvent`). A run has exactly one terminal event, and the bus rejects anything after it (`run_closed`).

**Safe run errors.** `RunErrorCode` is `auth`, `rate-limit`, `timeout`, `invalid-request`, `unavailable`, `malformed-response` or `internal`. `safeRunError(code, retryable)` returns a fixed message from `SAFE_RUN_ERROR_MESSAGES`. Producers must never forward upstream error text: it can carry provider names, keys or prompt fragments, and the schema checks only the length and character set of a message, not its origin.

### Bus semantics

- **`publish(input)`** validates with `parseAntonEventInput`, stamps `seq` and `timestamp`, deep-freezes the event, buffers it, and fans it out. It throws `EventBusError` with a fixed message per code: `invalid_event`, `run_closed`, `run_limit`, `bus_closed`. `issues` keep only `path:code` strings matching a safe pattern, at most 20. Invalid input is reported as `invalid_event` even on a closed bus.
- **The first event of a run must be `run.started`.** Any other type for an unknown run is `invalid_event`, so a late event of an evicted run cannot start a phantom run at seq 1. Later events must carry the run's `conversationId`.
- **Delivery is synchronous** on the publisher's stack. A per-run `draining` flag implements re-entrancy: a publish from inside a listener only appends, and the drain loop already running delivers it, so every subscriber sees the same order and no event is delivered twice. Listeners must not block.
- **`subscribe(runId, listener, { afterSeq })`** returns:
  - `subscribed { replay, runEnded, subscription }`: `replay` is the buffered events after `afterSeq`, then live events follow with no gap and no duplicate (the subscriber's cursor starts at the last appended `seq`, so a subscribe inside a drain does not double-deliver). `runEnded` is true when the run already has its terminal event. Then the listener is never registered and `onClose` is not called, even when the replay is empty, so the caller ends its own stream after the replay.
  - `unknown-run`: never published, or evicted.
  - `gap { firstAvailableSeq }`: `afterSeq` is greater than the run's last `seq`, or the oldest buffered event is newer than `afterSeq + 1`. The client must reload the run from SQLite. `firstAvailableSeq` is null when nothing is buffered.
  - An invalid `afterSeq` (not a non-negative safe integer) throws `invalid_event`. It is a programmer error, because the SSE layer validates the header first.
- **Listener isolation.** A listener whose `onEvent` throws is removed, reported through `onListenerError(error, { runId, seq })`, and closed with `listener-failed`. The others are unaffected. A throwing `onClose` or a throwing hook is contained. The hook is the only place an error is dropped.
- **A terminal event closes all subscribers** with `run-ended`, after they have received everything queued before it. `close()` closes every subscriber with `bus-closed`, clears the runs, and makes later `publish` and `subscribe` throw `bus_closed`.
- **Eviction is lazy, with no timers.** Expiry is checked against the injected clock on `subscribe` and when a new run needs room. Live runs have no TTL and are never evicted.
- **Limits** (`event-bus-limits.ts`, overridable in tests, each a positive safe integer):

  | Constant                          | Value                 |
  | --------------------------------- | --------------------- |
  | `MAX_BUFFERED_EVENTS_PER_RUN`     | 8,192 events          |
  | `MAX_BUFFERED_BYTES_PER_RUN`      | 1,048,576 UTF-8 bytes |
  | `RUN_RETENTION_AFTER_TERMINAL_MS` | 300,000 (5 minutes)   |
  | `MAX_RETAINED_RUNS`               | 50                    |

  The byte count is the UTF-8 length of the event JSON (`Buffer.byteLength`), computed once at publish, because JavaScript string length undercounts non-ASCII text. The oldest events are dropped first and `seq` keeps counting. The newest event is always kept, even alone over the byte cap. With 50 runs the worst case is about 50 MiB of event JSON, which is bounded and acceptable for one personal server. When a new run finds 50 retained, expired runs go first, then the finished run with the earliest `terminalAt`. If all 50 are live, `publish` throws `run_limit`.

### SSE transport

`streamRunEvents(request, reply, dependencies, { runId })` streams one run and resolves when the response closes.

- **Frame.** `id: <seq>`, `event: <type>`, `data: <single-line JSON>`. The JSON has U+2028 and U+2029 escaped, and a raw line break in the JSON is an error. `type` and `seq` are written outside the JSON, so the formatter re-checks them. Model text appears only inside the JSON string, so it cannot forge a field.
- **Control lines.** `retry: 3000` first, then heartbeat comments (`: ping`) every 15,000 ms from an injected `IntervalScheduler` (the real one uses an unref'd `setInterval`). Comment text must match a safe pattern.
- **`Last-Event-ID`.** Absent means 0. Otherwise 1 to 15 plain decimal digits, or the response is `400 bad_request`. It is never guessed at.
- **Errors before streaming** use `sendErrorResponse` (same body as the error handler, with `x-request-id`): `400 bad_request`, `404 run_not_found` (unknown run), `410 replay_gap`, `503 sse_capacity`. Messages are fixed strings.
- **Capacity.** `SseConnectionRegistry` caps open streams at `MAX_SSE_CONNECTIONS` = 32. The slot is released only when the socket closes or errors, so the cap counts open sockets. Release is idempotent.
- **Hijack.** After a successful subscribe the reply is hijacked, and headers are written manually: `reply.getHeaders()` (so CORS and similar hooks still apply), `content-type: text/event-stream; charset=utf-8`, `cache-control: no-cache, no-transform`, `connection: keep-alive`, `x-accel-buffering: no`, and `x-request-id`, which Fastify's `onSend` would have added. The socket gets `setNoDelay(true)` and `setTimeout(0)`.
- **Backpressure.** The writer queues **live** frames only while the socket is blocked, up to `MAX_PENDING_WRITE_BYTES` = 262,144. Past that the response is destroyed and the client resumes with `Last-Event-ID`. **Replay frames are exempt** from the cap: they are already in memory and bounded by the bus caps. If the socket is still blocked on `MAX_BLOCKED_HEARTBEAT_TICKS` = 4 consecutive heartbeat ticks, the client is dropped (about a minute at the default interval).
- **Seq check.** Each written event must be exactly `lastEventId + 1`. A replay is checked as a whole before any of it is written. On a jump the connection is destroyed, so the client reconnects and gets `410 replay_gap` instead of a silent hole.
- **Terminal.** After the terminal event (or a `runEnded` replay) the subscription is dropped and the response ends once the queue is written. The heartbeat keeps running until `close`, so a client that never reads the tail is still dropped.
- **Cleanup** is idempotent and runs on `close` and `error`: unsubscribe, cancel the heartbeat, release the slot. A listener never throws into the publisher: a failed write destroys the response.
- **Shutdown.** `registerSseShutdown(app, registry)` adds a `preClose` hook that calls `registry.closeAll()`. `app.close()` would otherwise wait forever for streams that do not end by themselves.
- **Logging.** Only `runId` and the last event ID are logged (`event stream closed`, and warnings on seq jump, write failure, or a client that does not read). Event payloads are never logged.

Nothing is registered in `main.ts` and there is no route yet. P2-05 adds the route and the wiring. (Since P2-04, `main.ts` creates the bus through `createChatServices`, but no route uses it.)

## Alternatives

- **WebSockets.** Rejected: streaming is one direction, and SSE gives `Last-Event-ID` resume and proxy friendliness for free. WebSockets stay for live audio (`CLAUDE.md`).
- **Node `EventEmitter` or an event-bus library.** Rejected: no per-run replay, no re-entrancy order guarantee, no isolation of a throwing listener.
- **An external SSE library.** Rejected: the framing is a few lines, and the hardening (hijack headers, backpressure, `seq` checks) needs the same custom code anyway.
- **Redis, Kafka or another broker.** Forbidden without a measured need. One process, one user.
- **A queue per subscriber inside the bus.** Rejected: it multiplies memory with the subscriber count. The bus keeps one bounded buffer per run and the transport owns its own bounded write queue.
- **Timers for TTL eviction.** Rejected: timers keep the process alive and need teardown. Lazy eviction against the injected clock is deterministic in tests.
- **Types only in `shared`.** Rejected: `agent-runtime` could not import them.

## Consequences

- A client that reconnects after more than 8,192 events or 1 MiB of a run's events, or after the run was evicted, gets `410 replay_gap` and must reload the run from SQLite. A long run therefore needs a client path that reloads history (P2-07). The buffer is a convenience and not a source of truth.
- Events live in memory. A server restart loses them: open streams end, a client that reconnects gets `404 run_not_found`, and a run that was live during a restart has no terminal event (P2-04 or P3-01 must reconcile orphaned runs, as noted in ADR-0013).
- The bus and the transport are testable without a socket. `apps/server` has an integration test with a real HTTP SSE client.
- A single oversized event (up to 100,000 chars of text, which JSON may escape to more) is kept alone in the buffer even if it exceeds the byte cap.

### Obligations for later PRDs

P2-04 (send-message use case):

Fulfilled in P2-04 (ADR-0015): the `run.started` order, the terminal event in every path, safe error mapping, the `run` prefix and the one-run-per-conversation cap. Fulfilled in P2-05 (ADR-0016) apart from authorization. Still open: P5-06 below.

- Publish `run.started` synchronously before returning the `runId`.
- ALWAYS publish a terminal event in a `finally`. Live runs have no TTL, so 50 stuck runs mean `run_limit`.
- Map provider errors only through `safeRunError`. The schema alone does not stop forwarding upstream text: add a test that only `SAFE_RUN_ERROR_MESSAGES` values reach `run.failed`.
- Never put reasoning, tool arguments, secrets or prompts in events.
- Add `run` to `IdPrefix` and to `createTestIds` in the database contract suite.
- Cap runs per conversation (one active run).
- `runId`s are ULID capabilities until auth lands.

P2-05 (conversation API): fulfilled in P2-05 ([ADR-0016](0016-conversation-http-api.md)), except authorization:

- Only `GET`. Validate `:runId` with the schema pattern. Done: the route sets `exposeHeadRoute: false`, and `runIdSchema` is applied by `parseParams`.
- Authorize before streaming and return a uniform 404 for unknown and unauthorized runs. Deferred to P5-06: no identity exists yet, so there is nothing to authorize against. Unknown runs answer 404 `run_not_found`, and cancel answers `not_active` for unknown, finished and foreign runs alike.
- Do async work BEFORE `streamRunEvents`: it returns early on an already-destroyed response. Done.
- `await streamRunEvents(...); return reply`. Done.
- Call `registerSseShutdown` and wire the registry, bus and scheduler. Done in `buildApp` and `startServer`.
- Never put auth tokens in query strings. Open until P5-06 (there are no tokens yet).
- Bind loopback only. Done: `loadConfig` refuses any other `ANTON_HOST`.
- The app's `onListenerError` hook must log only the code, `runId` and `seq`. Done in `createChatServices` (P2-04).

P5-06 (auth):

- A per-identity connection cap, a Host and Origin allowlist (DNS rebinding), and auth before any non-loopback access.
