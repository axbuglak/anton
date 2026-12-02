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
- Usage is in non-streaming replies. Cost comes from the `x-litellm-response-cost` header and is absent on streams. Stream usage was left open for P1-05, which resolved it as absent (ADR-0009).
- Errors: 401 for a bad key, 403 for a model the key cannot use, both mapped to `AuthError`. 429 and 5xx were not observed.
- Unknowns (retention policy, rate limits, nested schemas) are listed with a plan in the ADR. Tool names with dots stopped being an unknown in P1-06, because the adapter always encodes them (ADR-0010).

### 5.5.2 Adapter as built (P1-04)

Decisions, the error table, the retry policy and the deferred items are in [ADR-0008](adr/0008-ibm-gateway-adapter-text-and-errors.md). Code lives in `packages/model-providers/src/adapters/ibm-gateway`, and the factory in `apps/server/src/providers`. The real gateway has not been called by the adapter: everything is tested against a mock server that replays the P1-03 fixtures. The tooling for the first live call exists since P1-07 (section 5.5.2.3) and waits for the user's run.

- **Scope:** `generate()` for plain text (P1-04), `stream()` for plain text (P1-05, see below), and tool calls, parallel tool calls and structured output in both modes (P1-06, see 5.5.2.2).
- **Structure:** `IbmGatewayProvider` composes pure mappers (request, response, error), an injected `HttpClient` (the real one is `createFetchHttpClient` on global `fetch`) and `withRetry`. `createModelProvider` in `apps/server` picks the adapter by `MODEL_PROVIDER` and returns no provider when it is unset.
- **Capabilities:** `streaming` (since P1-05), `toolCalling`, `parallelToolCalls`, `structuredOutput` (since P1-06) and `cancellation` are true, and `contextLength` is 1,000,000. `imageInput` is false even though the gateway supports images, because a canonical image part carries only a reference and nothing can resolve it to bytes yet (see 5.5.2.2). Audio is false. A request that needs a false capability is refused with `UnsupportedCapabilityError` before anything is sent.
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

### 5.5.2.2 Tool calling and structured output as built (P1-06)

Decisions, the obligations for the runtime and the open live checks are in [ADR-0010](adr/0010-ibm-gateway-tool-calling-and-structured-output.md). **Everything here is verified against the mock gateway only.** The real gateway has not been called. Only synchronous tool calls, a tool-result continuation, parallel calls and one flat structured-output schema were observed live (ADR-0007). The **streamed tool-call fixtures are synthetic**: they follow the OpenAI chat-completions convention and were never captured from the gateway.

- **Tool name mapping.** The runtime sees internal IDs such as `obsidian.search`. The adapter builds a per-request table (`createToolNameTable`) and always encodes `.` as `__` (`obsidian__search`), so it does not depend on the gateway accepting dots. A wire name must match `[A-Za-z0-9._-]` and be at most 64 characters after encoding, otherwise the request fails with `InvalidRequestError`. Offered tools map both ways, and two offered tools that collide after encoding are refused. Names that only appear in assistant history map one way. A returned name that was not offered but looks valid is surfaced as-is for the runtime to reject, and one that fails the allowlist or length is a `MalformedResponseError`.
- **Arguments.** The gateway sends them as JSON text. The adapter parses them with caps (1 MiB per call, 4 MiB per turn, 32 calls, nesting depth 32 checked iteratively) and rejects non-finite numbers and integers beyond the safe range, because approvals are bound to a hash of the arguments and the executed value must equal the hashed one. Empty text becomes `{}`. Invalid text is a `MalformedResponseError`: the canonical `ToolCall` has no invalid flag.
- **Streamed calls.** Fragments are accumulated by wire `index` and emitted as `tool-call-delta` events, which are unvalidated display data. The validated `tool-call-complete` events are buffered and released only at `[DONE]`, before `usage` and `done`. A second finish chunk, or content after the finish reason, is a `MalformedResponseError`. Act on a call only after `done` with finish reason `tool_calls`.
- **Continuation.** A result is sent as `{role: "tool", tool_call_id, content}` and is never merged into system or user text. A failed tool (`isError`) is marked by the prefix `Error: ` in the text, because the wire has no error flag. The request is refused when a result answers no earlier call, answers a call twice, when a call id repeats in the history, or when a tool is defined twice. `tool_choice`, `parallel_tool_calls` and `stream_options` are never sent.
- **Structured output.** `response_format` with `json_schema` (`name: "anton_response"`, `strict: true`). Verified live only on one flat `additionalProperties: false` schema, so a nested schema is an open check. The model's JSON is untrusted and must be validated by the runtime.
- **Usage.** `generate` returns token counts and, when the gateway header `x-litellm-response-cost` is a plain decimal, a cost. Streams carry no usage chunk and `stream_options.include_usage` is not sent, so stream usage is absent in practice. The PRD line "usage in both modes" is therefore met as "on `generate`, and on streams only if the gateway emits it" (deliberate deviation, ADR-0010). A live probe of `include_usage` is possible with the P1-07 extras and still waits for the user's run.
- **Image input** stays false until an injected image resolver, size caps and a media-type allowlist exist (a later PRD).

### 5.5.2.3 Smoke CLI and live checks as built (P1-07)

Decisions are in [ADR-0011](adr/0011-provider-smoke-cli-and-live-tests.md). How to run everything safely, with a results table to fill in, is in [live-checks.md](live-checks.md). **Status: the tooling is built and tested against mocks and fakes. The real gateway has never been called by it, and the Phase 1 gate waits for the user's live run.**

- **Smoke CLI.** `pnpm provider:ask [--stream] [--max-output-tokens <n>] "<prompt>"` lives in `apps/server/src/cli`. It reuses `loadConfig` and `createModelProvider`, sends one user message and forces retries to 0. The answer goes to stdout, everything else (provider, model, finish reason, latency, tokens, cost) to stderr. Exit codes: 0 success, 1 provider failure, 2 usage or configuration error, 130 cancelled (Ctrl-C).
- **Live suite.** `ANTON_LIVE_TESTS=1 pnpm test:live` runs `*.live.test.ts` through `vitest.live.config.ts`. The default `pnpm test` excludes them, and `pnpm test:live` without the flag skips with a notice. Each shared conformance case that can run live carries a `liveVerify` that asserts properties of a real answer, and five cases are excluded with a reason (`LIVE_EXCLUDED_CASES`). Three live-only checks cover a nested strict schema, tool history with no declared tools, and a system message with a token cap.
- **Budget.** At most 20 requests per run, 200 output tokens per request, no retries, timeouts capped at 60 s. The run prints counts only.
- **Probe extras.** `node --env-file=.env infrastructure/scripts/probe-gateway.mjs --extras-only --model <id>` keeps raw samples of what the adapter would turn into an error: a streamed tool call, `include_usage`, and others.
- **Dry run.** Default CI runs every live check against a scripted `FakeProvider`. That shows the assertions are not vacuous. It says nothing about the real gateway.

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

**Suite.** `runProviderConformanceSuite(name, factory)` registers the cases above under one `describe` (12 when P1-02 was written, 13 since P1-04, 14 since P1-06). The factory receives a `ConformanceScenario` (what the simulated upstream replies, in order, and an optional request timeout) and returns `{ provider, dispose? }`. A case whose capability the provider does not declare is reported as skipped with the reason, for example `provider does not declare the streaming capability`. It is never passed silently.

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

**Changes in P1-06** ([ADR-0010](adr/0010-ibm-gateway-tool-calling-and-structured-output.md), ADR-0006 Amendments). The suite now has **14 cases**: the 12 of spec 5.8, the refusal case (P1-04) and case 14, "streamed tool calls". Case 14 requires `toolCalling` and `streaming`, sends a single streamed call and then two parallel streamed calls, and checks that the fragments add up to the scripted arguments, that each call completes once after its last fragment, and that the stream ends with one `done` with finish reason `tool_calls`. The parallel half is reported as a skipped half when `parallelToolCalls` is off. The IBM adapter skips only "image input", and its test asserts that list and that no passing case has a skipped half.

**Changes in P1-04** ([ADR-0008](adr/0008-ibm-gateway-adapter-text-and-errors.md)). The suite now has 13 cases: the 12 above plus "refuses unsupported requests before sending", which checks that a capability reported as false is refused and nothing is sent. A scenario may set `expectRequest` to check what the provider sent, and a factory then returns `sentRequests` (the request facts the mock server received). A case may set `skipWhen` for a condition other than a capability. A mock server's `dispose` must call `closeAllConnections()`. `requestTimeoutMs` is the total deadline of one attempt. `FakeProvider.requests` lists only requests that passed the support check.

## 5.9 Privacy boundary

Prompts and context sent to the provider leave the local machine and pass through the IBM gateway. The application must:
- Send only the context required for the task.
- Avoid including secrets.
- Support configurable redaction.
- Make provider calls observable without logging sensitive payloads.
- Document the gateway's retention and data-processing behavior once verified.


---

