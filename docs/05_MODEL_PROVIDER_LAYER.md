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

### 5.5.2 Original checklist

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
```

Do not commit real credentials. Do not print secrets during startup.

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

**Suite.** `runProviderConformanceSuite(name, factory)` registers the 12 cases above under one `describe`. The factory receives a `ConformanceScenario` (what the simulated upstream replies, in order, and an optional request timeout) and returns `{ provider, dispose? }`. A case whose capability the provider does not declare is reported as skipped with the reason, for example `provider does not declare the streaming capability`. It is never passed silently.

**Adding an adapter to the suite.**

1. In the adapter's test file, start a mock HTTP server per scenario (or one shared server that serves a different reply queue per scenario).
2. Translate each `ScenarioReply` to the gateway's wire format, using fixtures recorded in P1-03. The replies are `text`, `tool-calls`, `auth-failure`, `rate-limit`, `stall` and `malformed`.
3. Return the adapter pointed at the server, with `scenario.requestTimeoutMs` as its request timeout, and a `dispose` that closes the server.
4. Call `runProviderConformanceSuite("<adapter name>", factory)`.
5. Make the adapter declare its capabilities honestly. Every `false` flag skips the matching cases, and the skip shows in the test output.

The upstream error body in the `auth-failure` and `rate-limit` replies carries a canary string. An adapter that copies an upstream body into an error message fails the suite.

## 5.9 Privacy boundary

Prompts and context sent to the provider leave the local machine and pass through the IBM gateway. The application must:
- Send only the context required for the task.
- Avoid including secrets.
- Support configurable redaction.
- Make provider calls observable without logging sensitive payloads.
- Document the gateway's retention and data-processing behavior once verified.


---

