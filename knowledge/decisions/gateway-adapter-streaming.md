---
type: Decision
title: "IBM gateway adapter: streaming and cancellation (P1-05)"
description: "Streaming is a pull-based SSE reader with one terminal event, an idle limit equal to IBM_GATEWAY_TIMEOUT_MS plus a 10 minute total limit, retry only before the headers, and no stream usage because stream_options is not sent."
tags: [gateway, adapter, p1-05, streaming, sse, cancellation, timeouts, conformance]
generated: { by: agent/mcp, at: "2026-12-02T01:21:29Z" }
status: stable
---

Decided 2026-12-02 in `docs/adr/0009-ibm-gateway-streaming-and-cancellation.md`. Built and tested against a mock gateway (P1-03 stream fixture plus scripted faults). The real gateway has NOT been called: nothing about streaming is newly live-verified. The first live check is the P1-07 smoke CLI.

Update (P1-06, ADR-0010): `toolCalling`, `parallelToolCalls` and `structuredOutput` are now true and streamed tool calls are accumulated and released at `[DONE]` (see `decisions/gateway-adapter-tool-calling`). The stream usage decision below is unchanged, and the IBM adapter now skips only the image input case.

## Structure
`HttpClient.openStream` returns headers and a lazy body. A pure SSE parser (`sse-parser.ts`), a pure stream mapper (`stream-mapper.ts`), an attempt guard (`idle-watchdog.ts`) and `stream-reader.ts` (pull loop and error normalization) are composed by `IbmGatewayProvider.stream()`. Pull-based backpressure: a chunk is read only when the consumer asks.

## Rules
- SSE: any chunk boundary, comments ignored, line limit 1 MiB, total body cap 16 MiB counting every byte.
- One terminal event (`done` or `error`), nothing after it. The body is closed and the guard disposed BEFORE `done` is yielded. `terminalYielded` is defence in depth. A failure to close after a complete answer is reported in the `onCall` event as `cleanupFailed`, never as a second terminal event.
- Stream errors: transport reset (open or mid-stream) is UnavailableError. Clean end without `[DONE]`, bad chunk, wrong content type, oversize is MalformedResponseError. Idle or total timeout is TimeoutError. Abort is CancelledError, delivered as a terminal `error` event (the contract has no separate cancelled outcome). This resolves the PRD wording "truncated stream = malformed" against ADR-0008 "cut connection = unavailable".
- Timeouts: idle limit = `IBM_GATEWAY_TIMEOUT_MS` (time to first byte and between chunks, reset on every byte including comments, paused while the consumer holds an event). Total limit 10 minutes (`maxStreamDurationMs`, no env var), never retried. No new environment variable was added.
- Retry only in the open phase, never after 2xx headers.
- Usage: no usage chunk observed (ADR-0007) and `stream_options.include_usage` is deliberately not sent until a live probe verifies it. Stream usage is absent in practice, so the runtime takes usage from `generate`.
- Capabilities at P1-05: `streaming` true, the tool and structured output flags false. Since P1-06 the tool, parallel tool and structured output flags are true and only imageInput is false.
- Conformance: `streamUsage: "required" | "optional"` on ProviderUnderTest (default required, IBM opts in to optional citing ADR-0007), timeout case has a stream half, skipped halves are printed as warnings. At P1-05 the IBM adapter skipped four cases. Since P1-06 it skips only image input.
- Security: validation messages capped (5 paths, 200 chars), usage counts bounded at 100,000,000, redirect manual, canary tests on chunks and headers.

## Open items
- A mid-stream UnavailableError is marked retryable but text may already be emitted: the P2 runtime must NOT retry after the first text-delta (P2-04 send-message or a future contract marker).
- Whether aborting the socket stops upstream billing is unknown (P1-07).
- Live SSE content type, mid-stream error chunk shape and usage chunk are covered by mocks only.
- The 16 MiB cap is about 65,000 tokens: revisit if maxOutputTokens exceeds about 50,000. The 60 s idle default is unmeasured.
- Still open from ADR-0008: total deadline across retries, transport retry after possible billing.

# Related Concepts
- [IBM gateway adapter: text and errors (P1-04)](gateway-adapter-text-and-errors.md): Builds on the P1-04 adapter: replaces the stream() placeholder and resolves the stream deadline it left open
- [Provider-agnostic model layer](provider-agnostic-models.md): Extends the conformance suite (streamUsage opt-in, timeout stream half, skipped-half reporting)
- [IBM gateway (first model route)](../facts/ibm-gateway.md): Maps the observed stream format (SSE, no usage chunk) and marks what is mock-verified only
- [IBM gateway adapter: tool calling and structured output (P1-06)](gateway-adapter-tool-calling.md): Adds streamed tool calls on top of this reader
