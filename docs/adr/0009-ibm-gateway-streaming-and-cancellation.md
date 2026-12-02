# ADR-0009: IBM gateway adapter, streaming and cancellation

- Status: Accepted
- Date: 2026-12-02

## Context

P1-05 implements `stream()` on the IBM gateway adapter, with cancellation. The protocol facts are fixed by [ADR-0007](0007-ibm-gateway-contract.md): server-sent events of `chat.completion.chunk`, text in `choices[0].delta.content`, a last chunk with `finish_reason` and an empty delta, then `data: [DONE]`, and no usage chunk. [ADR-0008](0008-ibm-gateway-adapter-text-and-errors.md) left the `stream()` placeholder, the stream deadline and the stream usage question to this PRD, and [ADR-0006](0006-conformance-suite-and-fake-provider.md) left the report of skipped streaming halves.

The gateway was **not called** while building P1-05. Everything is tested against a local mock gateway that replays the P1-03 stream fixture and scripted faults. Nothing about streaming is newly verified live. The first real call is the P1-07 smoke CLI.

## Decision

### Structure

`IbmGatewayProvider.stream()` composes small parts, each testable alone:

- **`HttpClient.openStream`** (`http-client.ts`, `fetch-http-client.ts`): resolves when the response headers arrive, with the body as a lazy `AsyncIterable<Uint8Array>`. A non-2xx status is returned as a normal result with an empty body (the error mapper needs only status and headers, so the body is cancelled and never read). Leaving the body iteration early closes the socket.
- **`createSseParser`** (`sse-parser.ts`): a pure incremental parser, bytes in and messages out.
- **`createStreamMapper`** (`stream-mapper.ts`, with `stream-wire-schema.ts`): pure state over the data payloads, producing canonical events. It knows nothing about bytes or SSE framing.
- **`createAttemptGuard`** (`idle-watchdog.ts`): one abort signal per attempt that fires on the caller's abort, an idle timeout or a total timeout, and records which one fired.
- **`readStreamEvents` and `toStreamError`** (`stream-reader.ts`): the pull loop over the body and the normalization of whatever an attempt threw.
- **`IbmGatewayProvider.stream()`**: an async generator that opens the stream under `withRetry`, then delegates to the reader and turns any throw into the single terminal `error` event.

```mermaid
sequenceDiagram
  participant C as Consumer
  participant P as IbmGatewayProvider.stream
  participant R as withRetry
  participant H as HttpClient.openStream
  participant G as AttemptGuard
  participant S as readStreamEvents
  participant W as Gateway
  C->>P: next()
  P->>R: open, only this phase is retried
  R->>G: create guard (idle and total timers)
  R->>H: POST with stream:true, guard signal
  H->>W: request
  W-->>H: headers (2xx, text/event-stream)
  H-->>R: status, headers, lazy body
  R->>G: reset (headers are the first sign of life)
  P->>S: read body, pull based
  loop each body chunk
    W-->>S: bytes
    S->>G: reset
    S->>G: pause while the consumer holds an event
    S-->>C: text-delta
    C->>S: next()
    S->>G: reset
  end
  W-->>S: data: [DONE]
  S->>S: close body, dispose guard
  S-->>C: usage (only if observed), done
  Note over P,C: any failure becomes exactly one error event, and nothing follows it
```

### SSE parsing rules and limits

- Chunk boundaries may fall anywhere: inside a multi-byte character (a streaming `TextDecoder`), or between the CR and LF of a line end.
- Line ends are LF, CR and CRLF. A CR at the very end of a chunk makes the next chunk's leading LF be skipped.
- A leading BOM is dropped. Comment lines (starting with `:`) are ignored. One leading space after the colon is stripped. Multiple `data:` lines are joined with `\n`. `event` is reported and `id` and `retry` are ignored. An event without a blank line at the end of the stream is discarded.
- **Line limit:** 1 MiB (`MAX_SSE_LINE_CHARS`, counted in characters) per line, partial buffer included. Over it throws `SseLineTooLongError`, which carries no stream content, and maps to `MalformedResponseError`.
- **Total byte cap:** 16 MiB (`MAX_RESPONSE_BYTES`, the same cap as `generate`), counted by the HTTP client over every body byte, comments and keep-alives included, and checked against `content-length` first. Over it is `MalformedResponseError`.
- Fixture tests split the real stream sample at every byte offset and feed it one byte at a time, and expect identical messages.

### Terminal-event guarantee

A stream yields exactly one terminal event, `done` or `error`, and nothing after it. After the stream starts, it never throws. A refusal (an unsupported request) surfaces when iteration starts, as in the fake. How this is achieved:

- **Body closed and guard disposed before `done` is yielded.** `readStreamEvents` remembers the `done` event, leaves the read loop (which closes the body), disposes the guard, and only then yields `done`. Otherwise the generator would sit at that yield with the connection open and the timers running, and a timeout or an abort while the consumer is away would surface as a second terminal event.
- **`terminalYielded` in `stream()`** is defence in depth: if something still throws after `done` was yielded, no `error` event is added.
- **Manual iteration, not `for await`,** over the inner generator, so a consumer `return()` at a yield reaches only `finally`. With `for await`, closing the inner stream could throw into the `catch` and yield an `error` after the consumer asked to stop.
- **A failure to close the body after a complete answer is non-fatal.** It is recorded as `cleanupFailed: true` on the end `onCall` event, `done` is still delivered, and it never becomes a second terminal event. The same holds when closing fails on the consumer's early `return()`.
- The stream's end is reported once through `onCall` whichever path ends it first (`#endStream`), and the guard's timers and listener are released before the consumer sees the terminal event.

### Error mapping for streams

The caller's abort wins over a timeout, as in ADR-0008. `toStreamError` uses the guard's flags (`callerAborted`, `timedOut`), which is more reliable than matching error names. Every message is fixed or path-only, and no upstream content is kept as a cause.

| Condition                                                  | Phase     | Canonical error          | Retried                         |
| ---------------------------------------------------------- | --------- | ------------------------ | ------------------------------- |
| Non-2xx status                                             | open      | as in ADR-0008           | per ADR-0008 (429 and 5xx only) |
| 2xx with a content type other than `text/event-stream`     | open      | `MalformedResponseError` | no                              |
| Reset, DNS or refused connection before the headers        | open      | `UnavailableError`       | yes                             |
| No headers within the idle limit                           | open      | `TimeoutError`           | no                              |
| Caller aborts                                              | any       | `CancelledError`         | no                              |
| Reset of the connection after the headers                  | mid-event | `UnavailableError`       | no                              |
| Clean end of the body without `[DONE]`                     | mid-event | `MalformedResponseError` | no                              |
| Chunk is not JSON, fails the Zod schema, or has tool calls | mid-event | `MalformedResponseError` | no                              |
| `[DONE]` without a finish reason, or an unsupported reason | mid-event | `MalformedResponseError` | no                              |
| Line over 1 MiB, or body over 16 MiB                       | mid-event | `MalformedResponseError` | no                              |
| Idle limit passes with the consumer waiting on the gateway | mid-event | `TimeoutError`           | no                              |
| Total limit passes                                         | mid-event | `TimeoutError`           | no                              |
| Unknown error thrown by the body                           | mid-event | `MalformedResponseError` | no                              |

Retry covers only the open phase and never applies after 2xx headers arrive, because text may already be on its way to the caller. A timeout is never retried (ADR-0008).

**Conflicts with the PRD wording, resolved:**

- The PRD says a "truncated stream" is `malformed-response`. ADR-0008 says a cut connection is `UnavailableError`. Resolution: a **clean end** of the body without `[DONE]`, or a **bad chunk**, is `MalformedResponseError`, and a **socket reset** is `UnavailableError`. The first says the gateway answered wrongly. The second says the network failed.
- The PRD says the iterator ends with a "cancelled outcome". The provider contract (ADR-0005) defines no outcome other than a terminal `error` event. Resolution: follow the contract, so cancellation is a terminal `error` event carrying `CancelledError`. A stream that is already aborted yields that one event and sends nothing.

### Timeouts

`IBM_GATEWAY_TIMEOUT_MS` (default 60000) keeps its name and acquires a second meaning for streams, so no new environment variable was added.

- **Idle limit = `IBM_GATEWAY_TIMEOUT_MS`.** It is the time to the first byte (the headers) and then the time between chunks. It is reset on every received byte, comment lines included (keep-alives prove the gateway is alive). It is **paused while the consumer holds an event**, so a slow consumer is never reported as a gateway timeout, and restarts when the consumer asks for the next event.
- **Total limit = `DEFAULT_MAX_STREAM_DURATION_MS`** (10 minutes), config field `maxStreamDurationMs`, optional and with **no environment variable**. It is never reset or paused, and it stops a gateway that sends a keep-alive just often enough to defeat the idle limit. It applies to the attempt that got the headers, since only the open phase is retried. It is never retried.
- **Pull-based backpressure.** The next chunk is read only when the consumer asks for the next event, so memory stays bounded by one chunk, one line (1 MiB) and the 16 MiB cap.

### Usage on streams

No usage chunk was observed (ADR-0007), and `stream_options.include_usage` is **deliberately not sent**. No live probe has shown that the gateway accepts it, and an unsupported parameter could turn every stream into a 400. So stream usage is absent in practice, and the runtime must take usage from `generate`, or from an estimate marked as one. The mapper still handles a usage chunk if one ever arrives: it holds it until `[DONE]` and yields `usage` before `done`, with no cost (the cost header is absent on streams). Token counts are bounded at 100,000,000 (`MAX_TOKEN_COUNT`), as in `generate`.

### Conformance suite changes

- **`streamUsage: "required" | "optional"`** on `ProviderUnderTest`, default `"required"`. In the usage case a required stream must carry exactly one usage event. The IBM adapter's factory opts in with `"optional"`, citing ADR-0007. The relaxation is an explicit opt-in, so it is not vacuous: a provider that does not opt in still fails when it drops stream usage. What a stream reports is checked in both modes (at most one usage event, the right counts, no cost, one terminal event last).
- **The timeout case got a stream half.** A stalled stream must end with a retryable `TimeoutError`, bounded so a stream that never gives up fails with a message instead of hanging the run.
- **Skipped halves are printed.** A case that passes but skips its streaming half (provider without streaming) now returns `skippedHalves`, and the runner annotates each as a warning in the report. This closes the last consequence bullet of ADR-0006. The fake provider is unchanged.
- The conformance factory for the IBM adapter now runs the streaming cases, and the test asserts that only four cases are skipped: tool call continuation, multiple tool calls, structured output and image input.

### Capabilities

`streaming` is now **true**. `toolCalling`, `parallelToolCalls`, `structuredOutput` and `imageInput` stay **false** until P1-06 and later. A stream request that needs one of them is refused before anything is sent, and a stream chunk that carries tool calls is a `MalformedResponseError`.

> **Amendment (P1-06, [ADR-0010](0010-ibm-gateway-tool-calling-and-structured-output.md)):** `toolCalling`, `parallelToolCalls` and `structuredOutput` are now true, and streamed tool calls are accumulated and released at `[DONE]`. `imageInput` stays false. The stream usage decision above is unchanged.

### Security decisions from review

- **Validation messages are capped** (`describeIssuePaths`): at most 5 unique paths, array indices collapsed to `[]`, 200 characters in total. A hostile chunk can break the schema in very many places.
- **Usage token counts are bounded** (100,000,000).
- **`redirect: "manual"`** applies to streams too, because the request carries the key.
- **Canary tests** plant a secret in a chunk, in a schema-failing chunk, in an error body and in an error response header, and check that it appears in no event, error, cause or `onCall` event.
- The stream's `onCall` events carry ids, status, error kind, latency and attempt, never content. A throwing callback is swallowed, as in ADR-0008.

## Alternatives

- **WebSocket or another transport.** Not applicable: the gateway streams over SSE.
- **A queue-based push stream** (a reader pushes events into a buffer). Rejected for the pull-based generator: a buffer needs its own bound and a slow consumer would grow it, while pulling gives backpressure for free.
- **A total deadline only, as in `generate`.** Rejected: a long answer legitimately streams for longer than a short deadline, so the deadline would have to be large and would not catch a stalled stream quickly. Idle limit plus a large total limit catches both.
- **Idle limit only.** Rejected: a keep-alive-only stream would never end.
- **A separate environment variable for the idle limit.** Rejected: reuse `IBM_GATEWAY_TIMEOUT_MS`, one knob for "how long may the gateway be silent".
- **Sending `stream_options.include_usage` now.** Rejected until a live probe verifies it (see Usage on streams).
- **Letting the idle timer run while the consumer holds an event.** Rejected: a slow consumer would be reported as a gateway timeout.

## Consequences

- The P2 runtime consumes `stream()` and takes usage from `generate`, until a live probe changes that.
- Streaming is verified against mocks only. The first live check is the P1-07 smoke CLI.

### Open items (deferred, with a plan)

- **A mid-stream `UnavailableError` is marked retryable, but partial text may already be emitted.** The P2 runtime must NOT retry after the first `text-delta`. A future contract change may add a "partial output delivered" marker. Assign this to the P2-04 send-message use case or to a provider contract change.
- **Does aborting the socket stop upstream billing?** Unknown, and it needs a live call (P1-07). ADR-0007 listed it as an open question and it stays open.
- **The live SSE content type, the shape of a mid-stream error chunk and a usage chunk** are covered by mock fixtures only. A chunk that fails the schema is `MalformedResponseError`, whatever it meant to say.
- **The 16 MiB cap** is about 65,000 tokens of one answer. Revisit it if `maxOutputTokens` goes above about 50,000.
- **The idle limit default of 60 seconds is unmeasured.** Measure time to first byte and the gaps on the live gateway.
- **From ADR-0008, still open:** the total deadline across retries, and retrying transport errors on a POST that may already have been billed.
- **The live streaming check moved to P1-07** (smoke CLI, Ctrl-C mid-stream).

## Amendments

- **P1-07 ([ADR-0011](0011-provider-smoke-cli-and-live-tests.md)), the live streaming checks have tooling, and are still not run.** The open items "does aborting the socket stop upstream billing", "the live SSE content type, the shape of a mid-stream error chunk and a usage chunk" and "the real time to first byte and gaps between chunks" are covered by `pnpm provider:ask --stream` (Ctrl-C), the live cancellation and usage checks, and the probe extras (`--extras-only`, a client-side abort and an `include_usage` stream). Upstream billing after an abort stays a manual observation. Steps and a results table are in [docs/live-checks.md](../live-checks.md). The real gateway has not been called, so nothing about streaming is newly verified.
