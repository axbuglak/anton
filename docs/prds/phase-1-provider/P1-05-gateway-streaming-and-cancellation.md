# P1-05 — Gateway adapter: streaming and cancellation

**Phase:** 1 · **Depends on:** P1-04 · **Size:** M

## Goal
Implement `stream()` as an `AsyncIterable<ModelStreamEvent>` with correct cancellation, if the gateway supports streaming (per the P1-03 ADR).

## Scope
- Parse the gateway's streaming format (likely SSE) into canonical `ModelStreamEvent`s.
- Handle partial chunks, split UTF-8 boundaries, keep-alives and the terminal event.
- Cancellation through `AbortSignal`: the HTTP request is aborted and the iterator ends with a `cancelled` outcome.
- Malformed or truncated streams surface as a `malformed-response` error, not a silent end.
- If the gateway lacks streaming: declare `streaming: false`, and `stream()` falls back to `generate()` as a single delta, clearly flagged in capabilities.

## Out of scope
Tool-call deltas (P1-06).

## Design
- Stream parser is a pure transform (bytes in, events out), tested without a network.
- No unbounded buffering; backpressure via the async iterator.

## Result
Built and tested against a local mock gateway that replays the P1-03 stream fixture and scripted faults. Decisions, the stream error table, the timeout rules and the open items are in [ADR-0009](../../adr/0009-ibm-gateway-streaming-and-cancellation.md). The real gateway has **not** been called, so nothing about streaming is newly live-verified.

Deviations, all recorded in the ADR:
- A truncated stream is not always `malformed-response`: a clean end without `[DONE]` or a bad chunk is, and a socket reset is `UnavailableError` (ADR-0008 treats a cut connection as unavailable).
- Cancellation ends the stream with a terminal `error` event carrying `CancelledError`, because the provider contract (ADR-0005) has no separate "cancelled outcome".
- `IBM_GATEWAY_TIMEOUT_MS` is the idle limit for a stream, plus a total limit of 10 minutes (`maxStreamDurationMs`, no environment variable). No new variable was added.
- `stream_options.include_usage` is not sent, so streams carry no usage event in practice. The conformance usage rule was relaxed through an explicit `streamUsage: "optional"` opt-in.
- The conformance suite gained a stream half for the timeout case and prints skipped halves (closes the last open item of ADR-0006).

## Tasks
- [x] Stream parser with fixture-driven tests, including chunk-boundary fuzz (split every fixture at every byte offset). Verified by `sse-parser.test.ts` (the P1-03 stream fixture split at every byte offset and fed one byte at a time, plus CRLF, CR, BOM and split multi-byte cases) and `stream-mapper.test.ts` in `packages/model-providers/src/adapters/ibm-gateway/`.
- [x] Abort handling and a test that no further events are emitted after abort. Verified by `ibm-gateway-provider.stream.test.ts` ("ends with a CancelledError event right after an abort, with no delta after it" and the "nothing follows a terminal event" group) and `ibm-gateway.http.test.ts` ("aborts mid-stream: last event is a CancelledError, nothing follows, the socket closes").
- [x] Conformance cases: streaming text, cancellation, malformed stream. Verified by `ibm-gateway.conformance.test.ts` (the suite plus the exact list of four skipped cases) and `packages/model-providers/src/testing/conformance.test.ts` (negative tests, `streamUsage` opt-in, skipped-half report).

## Acceptance criteria
- [x] Streamed text equals the non-streamed text for the same prompt (fixture-based). Verified by `ibm-gateway.http.test.ts` ("streams the same text that generate returns for the same prompt") and `stream-mapper.test.ts` on the P1-03 fixture.
- [x] Abort stops the network request and ends the iterator promptly. Verified by `ibm-gateway.http.test.ts` (the abort case checks the socket closes) and the cancellation case in `ibm-gateway.conformance.test.ts` (bounded wait).
- [x] Truncated stream raises a typed error. Verified by `ibm-gateway-provider.stream.test.ts` and `ibm-gateway.http.test.ts` (a stream that ends without `[DONE]` is `MalformedResponseError`, a reset mid-stream is `UnavailableError`).

## Verification
- [x] `pnpm test` (33 files passed, 696 tests passed, 11 skipped at the time of writing).
- [ ] Smoke CLI streaming mode against the real gateway; Ctrl-C mid-stream. **Not done: the live gateway was not called.** The check moves to P1-07 (smoke CLI and opt-in live tests).

Spec refs: FR-003, §5.8, §6.10.
