# 5. Model Provider Layer

## 5.1 Objective

The application must be AI-provider-agnostic. The agent runtime should depend on an internal provider contract and must not import IBM, Anthropic, OpenAI or other vendor SDKs directly.

Initial provider: Claude Sonnet through the user's IBM gateway.

## 5.2 Provider contract

A conceptual contract:

```ts
export interface ModelProvider {
  readonly id: string;

  getCapabilities(): Promise<ModelCapabilities>;

  generate(
    request: ModelRequest,
    options?: GenerateOptions
  ): Promise<ModelResponse>;

  stream(
    request: ModelRequest,
    options?: GenerateOptions
  ): AsyncIterable<ModelStreamEvent>;

  cancel?(requestId: string): Promise<void>;
}
```

The exact signatures should be refined during implementation. Keep the contract small. Do not expose provider SDK request objects through it.

### 5.2.1 Implemented contract (P1-01)

Decisions are in [ADR-0005](adr/0005-provider-contract.md). Code lives in `packages/domain` (messages, tool calls, usage) and `packages/model-providers/src/contracts`.

```ts
interface ModelProvider {
  readonly id: string;
  getCapabilities(): Promise<ModelCapabilities>;
  generate(request: ModelRequest, options?: GenerateOptions): Promise<ModelResponse>;
  stream(request: ModelRequest, options?: GenerateOptions): AsyncIterable<ModelStreamEvent>;
  cancel?(requestId: string): Promise<void>;
}
```

- **Messages:** `system`, `user` (text and image-reference parts), `assistant` (text and tool calls), `tool` (result with `toolCallId` and `isError`). Tool names are internal IDs such as `obsidian.search`.
- **Request and response:** `ModelRequest` has messages, optional tools, an optional JSON Schema for structured output and optional limits. `ModelResponse` has the assistant message, a `finishReason` (`stop`, `tool_calls`, `length`) and `Usage`. `Usage` has input and output tokens, and cost only when the provider reports it.
- **Stream events:** `text-delta`, `tool-call-delta`, `tool-call-complete`, `usage`, `done` and `error`. A stream never throws after it starts. A failure is a terminal `error` event.
- **Cancellation:** `GenerateOptions.signal` (an `AbortSignal`) is the primary mechanism. `cancel(requestId)` is optional.
- **Capabilities:** `streaming`, `toolCalling`, `parallelToolCalls`, `structuredOutput`, `imageInput`, `audioInput`, `audioOutput`, `cancellation` (all booleans) and `contextLength` (`number | null`). `assertRequestSupported` runs before a request is sent and throws `UnsupportedCapabilityError` when the request needs something the provider lacks.
- **Errors:** every failure is a `ProviderError` subclass with a `kind` and a `retryable` flag.

| Error                    | Kind                 | Retryable |
| ------------------------ | -------------------- | --------- |
| `AuthError`              | `auth`               | no        |
| `RateLimitError`         | `rate-limit`         | yes       |
| `TimeoutError`           | `timeout`            | yes       |
| `InvalidRequestError`    | `invalid-request`    | no        |
| `UnavailableError`       | `unavailable`        | yes       |
| `MalformedResponseError` | `malformed-response` | no        |
| `CancelledError`         | `cancelled`          | no        |

Error messages never contain secrets or prompt text.

## 5.3 Internal canonical types

Define provider-neutral representations for:
- System instruction.
- User message.
- Assistant message.
- Tool call.
- Tool result.
- Text content.
- Image or other supported media references.
- Structured output request.
- Model capability information.
- Usage metrics.
- Stream events.
- Provider errors.

Do not assume every provider supports every content type or feature.

## 5.4 Capabilities

Represent capabilities explicitly, for example:
- Streaming.
- Tool calling.
- Parallel tool calls.
- Structured output / JSON schema.
- Image input.
- Audio input/output.
- Context length if known.
- Cancellation.
- Provider-specific extensions.

The runtime must gracefully handle unsupported capabilities. It must not silently pretend a feature is supported.

## 5.5 IBM gateway adapter

### 5.5.1 Verified contract (P1-03)

Decisions and the full table of facts are in [ADR-0007](adr/0007-ibm-gateway-contract.md). Sanitized samples are in `packages/model-providers/src/adapters/ibm-gateway/fixtures/`. Summary:

- The gateway is a LiteLLM proxy in front of AWS Bedrock. Base URL `https://api.servicesessentials.ibm.com/`, auth `Authorization: Bearer <key>`.
- Model ID `claude-sonnet-5-5` (context 1,000,000 tokens, up to 128,000 output tokens).
- **Adapter family: OpenAI Chat Completions** (`POST /v1/chat/completions`). Verified: text, streaming (SSE ending in `[DONE]`), tool calls and results, parallel tool calls, structured output through `response_format`, image input as base64 data URLs.
- The Anthropic Messages path also works and stays unused. Forced `tool_choice` is rejected on this model.
- Usage is in non-streaming replies. Cost comes from the `x-litellm-response-cost` header and is absent on streams. Stream usage is an open question for P1-05.
- Errors: 401 for a bad key, 403 for a model the key cannot use, both mapped to `AuthError`. 429 and 5xx were not observed.
- Unknowns (retention policy, rate limits, tool names with dots, nested schemas) are listed with a plan in the ADR.

### 5.5.2 Adapter as built (P1-04)

Decisions, the error table, the retry policy and the deferred items are in [ADR-0008](adr/0008-ibm-gateway-adapter-text-and-errors.md). Code lives in `packages/model-providers/src/adapters/ibm-gateway`, and the factory in `apps/server/src/providers`. The real gateway has not been called yet: everything is tested against a mock server that replays the P1-03 fixtures, and the first live call is the P1-07 smoke CLI.

- **Scope:** `generate()` for plain text (P1-04) and `stream()` for plain text (P1-05, see below). Tools and structured output come in P1-06.
- **Structure:** `IbmGatewayProvider` composes pure mappers (request, response, error), an injected `HttpClient` (the real one is `createFetchHttpClient` on global `fetch`) and `withRetry`. `createModelProvider` in `apps/server` picks the adapter by `MODEL_PROVIDER` and returns no provider when it is unset.
- **Capabilities:** `streaming` (since P1-05) and `cancellation` are true, and `contextLength` is 1,000,000. Tool calling, parallel tool calls, structured output and image input are false even though the gateway supports them, because the adapter does not map them yet. A request that needs one is refused with `UnsupportedCapabilityError` before anything is sent.
- **Errors:** 401 and 403 are `AuthError`, 400 and other 4xx are `InvalidRequestError`, 429 is `RateLimitError` (with `Retry-After` when it is delta-seconds), 408 and a client deadline are `TimeoutError`, 5xx and transport faults are `UnavailableError`, and a 3xx, a body that is not valid, or a body over 16 MiB is `MalformedResponseError`. Only 400, 401 and 403 were observed. The rest follow standard behavior. Upstream bodies never reach messages or causes.
- **Retry:** only rate-limit and unavailable errors, 2 retries by default, exponential full jitter, never a timeout. A `Retry-After` above 10 s is not waited out.
- **Redirects** are not followed, because the request carries the key.

Configuration (all read by `apps/server` and validated at startup):

| Variable                  | Rule                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `MODEL_PROVIDER`          | Optional. `ibm-gateway` selects the adapter. When set, the three below are required.   |
| `IBM_GATEWAY_BASE_URL`    | https (plain http only for localhost). No credentials, query, fragment or `/v1` suffix. |
| `IBM_GATEWAY_API_KEY`     | Printable ASCII, no spaces. Never logged.                                              |
| `IBM_GATEWAY_MODEL`       | Required, for example `claude-sonnet-5-5`.                                             |
| `IBM_GATEWAY_TIMEOUT_MS`  | 1 to 600000, default 60000. `generate`: total deadline of one attempt, including reading the body. `stream`: idle limit (time to first byte and between chunks). |
| `IBM_GATEWAY_MAX_RETRIES` | 0 to 5, default 2. Extra attempts after a rate-limit or unavailable error.             |

P1-05 added no environment variable. The stream's total limit (10 minutes) is the `maxStreamDurationMs` field of the adapter config, not a setting.

### 5.5.2.1 Streaming as built (P1-05)

Decisions, the stream error table, the timeout rules and the open items are in [ADR-0009](adr/0009-ibm-gateway-streaming-and-cancellation.md). Streaming is tested against the mock gateway only (the P1-03 stream fixture and scripted faults). The real gateway has not been called, so nothing here is newly live-verified.

- **Structure:** `HttpClient.openStream` returns the headers and a lazy body. A pure SSE parser (`sse-parser.ts`) and a pure stream mapper (`stream-mapper.ts`) turn bytes into canonical events. An attempt guard (`idle-watchdog.ts`) owns the timers and the abort signal, and `stream-reader.ts` reads the body one chunk per consumer pull (backpressure).
- **SSE rules:** any chunk boundary (inside a multi-byte character, between CR and LF), comment lines ignored, a line limit of 1 MiB, and a total body cap of 16 MiB that counts every byte.
- **Terminal event:** exactly one `done` or `error`, nothing after it. The body is closed and the timers are released before `done` is delivered. A failure to close after a complete answer is reported through the `onCall` event (`cleanupFailed`), never as a second terminal event.
- **Errors:** open phase as for `generate`, plus a 2xx with a content type other than `text/event-stream` as `MalformedResponseError`. Mid-stream: a socket reset is `UnavailableError`, a clean end without `[DONE]`, a bad chunk, a line or body over the cap are `MalformedResponseError`, the idle or total limit is `TimeoutError`, and an abort is `CancelledError` (as a terminal `error` event). Retry applies only to the open phase, never after 2xx headers.
- **Timeouts:** the idle limit (`IBM_GATEWAY_TIMEOUT_MS`) restarts on every received byte, including comment lines, and is paused while the consumer holds an event. A total limit of 10 minutes is never reset and never retried.
- **Usage:** none was observed on streams (ADR-0007) and `stream_options` is not sent, so a stream has no `usage` event in practice. The runtime takes usage from `generate`. A usage chunk, if one ever arrives, is emitted before `done`, without cost.
- **Caution for the runtime:** a mid-stream `UnavailableError` is marked retryable, but text may already have been delivered. Do not retry after the first `text-delta`.

### 5.5.3 Original checklist

The probe in [gateway-probe.md](gateway-probe.md) answered these questions, and the list is kept as the record of what had to be established. The coding agent had to request or inspect:
- Gateway product name.
- Base URL.
- Authentication method and token lifecycle.
- API protocol compatibility.
- Required headers.
- Model identifier for Claude Sonnet.
- Streaming format.
- Tool-call request and response format.
- Structured output support.
- Image support.
- Rate limits and error format.
- Usage and billing fields.
- Gateway timeout behavior.

Do not invent endpoint paths or request formats.

If the gateway is OpenAI-compatible, use the appropriate OpenAI-compatible adapter. If Anthropic Messages-compatible, use an adapter that matches that protocol. If proprietary, implement a small HTTP adapter. The application-level contract stays the same.

## 5.6 Adapter configuration

Example placeholders only:

```dotenv
MODEL_PROVIDER=ibm-gateway
IBM_GATEWAY_BASE_URL=
IBM_GATEWAY_API_KEY=
IBM_GATEWAY_MODEL=
IBM_GATEWAY_TIMEOUT_MS=60000
IBM_GATEWAY_MAX_RETRIES=2
```

The rules for each variable are in the table in section 5.5.2. Do not commit real credentials. Do not print secrets during startup.

## 5.7 Model selection

Eventually allow configuration per task:
- Main conversation model.
- Lightweight summarization model.
- Embedding model.
- Speech-to-text model.
- Text-to-speech model.

Do not implement automatic multi-model routing in the first milestone. First make one provider reliable.

## 5.8 Provider conformance tests

Every provider adapter must pass a shared test suite:
1. Basic text request.
2. Streaming text.
3. Tool-call request and tool-result continuation.
4. Multiple tool calls if supported.
5. Structured output if supported.
6. Image input if supported.
7. Timeout handling.
8. Rate-limit handling.
9. Authentication failure.
10. Usage normalization.
11. Cancellation behavior.
12. Malformed or unexpected response handling.

Use mocked responses for deterministic unit tests and a separate opt-in integration test for the real gateway.

### 5.8.1 Implemented suite (P1-02)

Decisions are in [ADR-0006](adr/0006-conformance-suite-and-fake-provider.md). Code lives in `packages/model-providers/src/fake` (the `FakeProvider`, exported from the package) and `packages/model-providers/src/testing` (the suite, which imports Vitest and is excluded from the build).

**FakeProvider.** An in-memory `ModelProvider` driven by scripts. Queue one script per expected request with `enqueue`. A script is a list of stream events plus two timing steps, `delay` and `stall`. It refuses unsupported requests like a real adapter, ends a failed stream with an `error` event, turns a script with no terminal event into a `MalformedResponseError`, and builds `generate` from the same playback as `stream`. `requestTimeoutMs` simulates an adapter timeout. Phases 2 and 3 use it while the gateway is still unknown.

**Suite.** `runProviderConformanceSuite(name, factory)` registers the cases above under one `describe` (12 when P1-02 was written, 13 since P1-04). The factory receives a `ConformanceScenario` (what the simulated upstream replies, in order, and an optional request timeout) and returns `{ provider, dispose? }`. A case whose capability the provider does not declare is reported as skipped with the reason, for example `provider does not declare the streaming capability`. It is never passed silently.

**Adding an adapter to the suite.**

1. In the adapter's test file, start a mock HTTP server per scenario (or one shared server that serves a different reply queue per scenario).
2. Translate each `ScenarioReply` to the gateway's wire format, using fixtures recorded in P1-03. The replies are `text`, `tool-calls`, `auth-failure`, `rate-limit`, `stall` and `malformed`.
3. Return the adapter pointed at the server, with `scenario.requestTimeoutMs` as its request timeout, and a `dispose` that closes the server.
4. Call `runProviderConformanceSuite("<adapter name>", factory)`.
5. Make the adapter declare its capabilities honestly. Every `false` flag skips the matching cases, and the skip shows in the test output.

The upstream error body in the `auth-failure` and `rate-limit` replies carries a canary string. An adapter that copies an upstream body into an error message fails the suite.

**Case semantics for streaming (P1-05, [ADR-0009](adr/0009-ibm-gateway-streaming-and-cancellation.md)).** Cases without a capability requirement run a generate half and, when the provider declares `streaming`, a stream half. A stream always ends with exactly one `done` or `error` event, last. Timeout: a stalled stream must end with a retryable `TimeoutError` within a bounded wait. Rate limit and auth: the stream half expects the same error types, without the upstream body. Cancellation: an abort ends the stream with a single `CancelledError` event. Malformed: a broken stream ends with a `MalformedResponseError` event.

**`streamUsage` opt-in.** `ProviderUnderTest.streamUsage` is `"required"` (the default) or `"optional"`. By default a stream must carry exactly one usage event with the upstream's counts and no cost. A provider whose upstream sends no stream usage opts in with `"optional"`, which then allows zero usage events, and the counts of any usage event it does emit are still checked. The IBM adapter opts in, citing ADR-0007.

**Skipped halves are reported.** When a case passes but skips its streaming half because the provider does not declare streaming, the runner annotates the reason as a warning (`streaming half skipped: provider does not declare the streaming capability`) instead of passing silently.

**Changes in P1-04** ([ADR-0008](adr/0008-ibm-gateway-adapter-text-and-errors.md)). The suite now has 13 cases: the 12 above plus "refuses unsupported requests before sending", which checks that a capability reported as false is refused and nothing is sent. A scenario may set `expectRequest` to check what the provider sent, and a factory then returns `sentRequests` (the request facts the mock server received). A case may set `skipWhen` for a condition other than a capability. A mock server's `dispose` must call `closeAllConnections()`. `requestTimeoutMs` is the total deadline of one attempt. `FakeProvider.requests` lists only requests that passed the support check.

## 5.9 Privacy boundary

Prompts and context sent to the provider leave the local machine and pass through the IBM gateway. The application must:
- Send only the context required for the task.
- Avoid including secrets.
- Support configurable redaction.
- Make provider calls observable without logging sensitive payloads.
- Document the gateway's retention and data-processing behavior once verified.


---

