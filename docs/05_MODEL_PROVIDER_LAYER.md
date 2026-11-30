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

The exact IBM product and endpoint contract are not yet confirmed. The coding agent must request or inspect:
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

## 5.9 Privacy boundary

Prompts and context sent to the provider leave the local machine and pass through the IBM gateway. The application must:
- Send only the context required for the task.
- Avoid including secrets.
- Support configurable redaction.
- Make provider calls observable without logging sensitive payloads.
- Document the gateway's retention and data-processing behavior once verified.


---

