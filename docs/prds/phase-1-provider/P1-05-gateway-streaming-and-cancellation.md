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

## Tasks
- [ ] Stream parser with fixture-driven tests, including chunk-boundary fuzz (split every fixture at every byte offset).
- [ ] Abort handling and a test that no further events are emitted after abort.
- [ ] Conformance cases: streaming text, cancellation, malformed stream.

## Acceptance criteria
- Streamed text equals the non-streamed text for the same prompt (fixture-based).
- Abort stops the network request and ends the iterator promptly.
- Truncated stream raises a typed error.

## Verification
Smoke CLI streaming mode against the real gateway; Ctrl-C mid-stream.

Spec refs: FR-003, §5.8, §6.10.
