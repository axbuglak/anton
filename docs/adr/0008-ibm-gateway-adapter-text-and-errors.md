# ADR-0008: IBM gateway adapter, text and errors

- Status: Accepted
- Date: 2026-12-02

## Context

P1-04 builds the first real `ModelProvider`: non-streaming text through the IBM gateway, with validated config, normalized errors and bounded retry. The protocol and the observed facts are fixed by [ADR-0007](0007-ibm-gateway-contract.md), and the shared suite and its known gaps by [ADR-0006](0006-conformance-suite-and-fake-provider.md). ADR-0006 left several gaps for P1-04 to close or explain.

The gateway was **not called** while building P1-04. Everything is tested against a local mock server that replays the P1-03 fixtures. The first real call is the P1-07 smoke CLI.

## Decision

### Structure

`IbmGatewayProvider` (`packages/model-providers/src/adapters/ibm-gateway`) is an **Adapter** over the gateway's OpenAI chat-completions protocol. It only composes parts, so each part is testable alone:

- **Pure mappers:** `request-mapper` (canonical request to wire body), `response-mapper` (Zod-validated wire body to canonical response), `error-mapper` (HTTP status to `ProviderError`).
- **Injected `HttpClient`** (`http-client.ts`): one `post` method. Any HTTP status is a normal result, and only a failed exchange throws. `createFetchHttpClient({ fetch?, maxResponseBytes? })` is the real one on global `fetch`, with no vendor SDK. It takes an options object.
- **`withRetry`** (a function, not a class): bounded retry with jitter.
- **Factory keyed by `MODEL_PROVIDER`** in `apps/server/src/providers/create-model-provider.ts`, the only place that wires the concrete adapter. It returns no provider when `MODEL_PROVIDER` is unset, so the server still starts without a model.

```mermaid
flowchart LR
  Env["env: MODEL_PROVIDER, IBM_GATEWAY_*"] --> Config["loadConfig (Zod)"]
  Config --> Factory["createModelProvider (apps/server)"]
  Factory --> Provider["IbmGatewayProvider"]
  Provider --> Guard["assertRequestSupported"]
  Guard --> ReqMap["request-mapper"]
  ReqMap --> Retry["withRetry"]
  Retry --> Http["HttpClient (fetch, redirect manual, 16 MiB cap)"]
  Http --> Gateway[("IBM gateway")]
  Http --> Status{"HTTP 2xx?"}
  Status -- yes --> RespMap["response-mapper"]
  Status -- no --> ErrMap["error-mapper"]
  RespMap --> Out["ModelResponse"]
  ErrMap --> Err["ProviderError"]
  Err --> Retry
  Provider -. "onCall event: ids, status, latency" .-> Log["logger (apps/server)"]
```

`generate` refuses a request that needs a capability the adapter does not report, **before** anything is sent. That includes tool results or assistant tool calls in the history, which count as tool traffic.

### Error mapping

The error mapper receives only the status and the headers. It never receives the body, so it cannot copy the body into a message or `cause`. Messages are fixed strings built from the status code.

| Status or condition                      | Canonical error                                                           | Basis                                    |
| ---------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------- |
| 401, 403                                 | `AuthError`                                                               | observed (ADR-0007)                      |
| 400                                      | `InvalidRequestError`                                                     | observed (rejected `tool_choice`)        |
| 408                                      | `TimeoutError`                                                            | UNOBSERVED, standard meaning             |
| 429                                      | `RateLimitError`, with `retryAfterMs` when `Retry-After` is delta-seconds | UNOBSERVED, standard behavior            |
| any other 4xx (including 413, 422)       | `InvalidRequestError`                                                     | UNOBSERVED, by range                     |
| 5xx                                      | `UnavailableError`                                                        | UNOBSERVED, by range                     |
| 3xx and anything else non-2xx            | `MalformedResponseError`                                                  | by construction (redirects not followed) |
| client deadline passes                   | `TimeoutError`                                                            | by construction                          |
| caller aborts                            | `CancelledError`                                                          | by construction                          |
| connection refused, reset, DNS           | `UnavailableError`                                                        | by construction                          |
| body is not JSON or fails the Zod schema | `MalformedResponseError`                                                  | by construction                          |
| body larger than the cap                 | `MalformedResponseError`                                                  | by construction                          |

The caller's abort is checked before the deadline, because an aborted caller also aborts the combined signal and must not be reported as a timeout.

### Retry policy

- **What is retried:** only `rate-limit` and `unavailable` errors, which includes transport faults. `auth`, `invalid-request`, `malformed-response`, `cancelled` and `timeout` are never retried.
- **Defaults:** 2 retries (3 attempts), exponential full jitter with a window of 500 ms that doubles up to 8 s. `IBM_GATEWAY_MAX_RETRIES` accepts 0 to 5.
- **`Retry-After`:** parsed as delta-seconds only (decimals allowed). An HTTP-date is ignored, because the gateway's format is unobserved. The wait is at least the hint. A hint above 10 s ends retrying, and the `RateLimitError` goes to the caller to decide.
- **Timeouts are not retried.** A timeout already cost a full deadline (60 s by default). Repeating it turns one slow answer into minutes of waiting, and the request may still be running upstream. The caller decides whether to try again.
- **Per-attempt deadline:** each attempt gets its own `AbortSignal.timeout(IBM_GATEWAY_TIMEOUT_MS)`, combined with the caller's signal. The caller's abort also interrupts the wait between attempts.
- **Worst case:** about `(maxRetries + 1) x timeoutMs` plus the waits, but only when every attempt ends in a 429, 5xx or transport fault. With defaults that is roughly three minutes. With the maximums (600 s timeout, 5 retries) it is about an hour. See Open items.

### `requestTimeoutMs` and `IBM_GATEWAY_TIMEOUT_MS`

The conformance suite's `requestTimeoutMs` maps to `IBM_GATEWAY_TIMEOUT_MS`: the **total deadline of one attempt, including reading the body**. The deadline signal is passed to `fetch` and stays active while the body is read. This is the right meaning for `generate`. **P1-05 must decide** whether a stream keeps a total deadline, or uses a time-to-first-byte limit plus an idle limit between chunks, because a long answer legitimately streams for longer than a short deadline.

### Capabilities kept honest

The adapter reports `streaming`, `toolCalling`, `parallelToolCalls`, `structuredOutput` and `imageInput` all as **false**, `cancellation` as true and `contextLength` as 1,000,000. ADR-0007 verified that the gateway supports streaming, tools, structured output and images, but this adapter does not map them yet, and a `true` flag would let a request through that it cannot send. This is a deliberate reading of the PRD line "capability reporting based on the P1-03 ADR": the flags describe what the adapter does, and the ADR describes what the gateway can do. Streaming turns on in P1-05, and tools, parallel tools and structured output in P1-06. Image input has no assigned PRD yet and stays false until attachments exist.

### Config

`apps/server` validates the settings with Zod in `loadConfig`. `MODEL_PROVIDER` is an enum (`ibm-gateway`). When it is set, `IBM_GATEWAY_BASE_URL`, `IBM_GATEWAY_API_KEY` and `IBM_GATEWAY_MODEL` are required, and every missing one is named without echoing values. When it is unset, the gateway settings are ignored and the server runs without a model.

- **`IBM_GATEWAY_MAX_RETRIES`** (0 to 5, default 2) is a fifth variable beyond the four the PRD names (`BASE_URL`, `API_KEY`, `MODEL`, `TIMEOUT_MS`). The PRD asked for a "small, configurable" retry, and a number of retries is the smallest useful knob.
- `IBM_GATEWAY_TIMEOUT_MS`: 1 to 600000, default 60000.
- **Base URL rules:** `https` is required unless the host is `localhost`, `127.0.0.1` or `[::1]` (a bearer key must not travel in cleartext). No userinfo, query or fragment (`fetch` echoes the URL in its error message). No `/v1` suffix, because the adapter appends `/v1/chat/completions`.
- **Key rules:** visible ASCII only, no spaces or newlines (otherwise `fetch` rejects the header value and may quote it).
- The adapter repeats the base URL and key checks in its constructor and throws `IbmGatewayConfigError`, whose message names the setting and never its value. The rules live in the adapter package and the server schema reuses them, so there is one definition.

### Security decisions from review

- **No upstream body in messages or causes.** LiteLLM error bodies echo a masked key. The error mapper never receives the body, and a body that is not JSON gives a fixed message with no `cause` (a `SyntaxError` quotes a slice of the body). Zod failures report field paths only, never values.
- **Transport `cause` is a whitelist.** `HttpTransportError.cause` holds only `{ name, code }`, where `code` is a short uppercase system code such as `ECONNRESET`. The runtime's own message and stack can quote the URL or a rejected header value, so they are dropped. An unexpected throw from an injected client becomes a `MalformedResponseError` with a fixed message and no cause.
- **`redirect: "manual"`.** The request carries the bearer key, so a redirect is never followed. With `"manual"` the 3xx comes back as a result and the error mapper turns it into `MalformedResponseError` with a fixed message. `"error"` was rejected because it throws a generic network failure that looks like a retryable transport fault, which would retry a request that can never succeed and hide the cause.
- **Response body cap of 16 MiB**, checked against `content-length` first and then while reading chunks. The value is injectable so a test does not stream 16 MiB. An oversized body is a `MalformedResponseError`.
- **Strict cost-header regex.** `x-litellm-response-cost` is accepted only as a non-negative decimal with an optional negative exponent (`/^\d+(\.\d+)?(e-\d+)?$/i`). The exponent form is needed because the gateway sends values like `7.999999999999999e-05` (seen in the fixture). `Number()` alone would also accept `0x10` and `1e3`. Anything else leaves `costUsd` absent. Cost is never estimated locally.
- **`finish_reason` lookup through a `Map`**, so a value such as `constructor` cannot resolve through the object prototype. Only `stop` and `length` are accepted in this PRD. `tool_calls` finish reasons, and tool calls in a reply that did not ask for tools, are `MalformedResponseError`.
- **`onCall` failures are swallowed on purpose.** The adapter reports one event per attempt (provider ID, model, status, error kind, latency, attempt number), never a body, prompt or key. A throwing callback must not turn a good answer into an error or hide the real error, and its own error could quote anything. This is the only deliberate swallow in the adapter. `apps/server` binds the event to the logger field by field (`log-provider-call.ts`).

### Conformance suite changes (ADR-0006 gaps)

Closed:

- **`expectRequest` hook** on the scenario, with `RequestFacts` (user texts, tool names, tool result IDs, schema flag, image count) and an optional `sentRequests` on `ProviderUnderTest`. A case that uses the hook fails when the provider cannot report what it sent. The IBM adapter derives the facts from the HTTP body its mock server received.
- **Case 13, "refuses unsupported requests before sending".** It checks that a provider declaring a capability as false throws `UnsupportedCapabilityError` and sends nothing. A new `skipWhen` field on the case skips it when the provider declares every capability. The suite now has **13 cases**: the 12 of spec 5.8 plus this one.
- **Mock `dispose` calls `closeAllConnections()`**, so a stalled reply cannot hold the run open.
- **`requestTimeoutMs` mapping** is defined above.
- `FakeProvider.requests` now records a request only after the support check passes, so a refused request is not listed. The conformance suite relies on that.

Not closed, with the reason and a plan:

- **Split of the malformed reply into "truncated" and "garbage".** The adapter maps a body that is not JSON to `MalformedResponseError` and a cut connection to `UnavailableError` (retryable), which is reasonable but not verified against the real gateway. Split the scenario once real gateway behavior on truncation is observed (P1-07 or later).
- **`Retry-After` format.** The suite uses whole seconds, the standard header. The gateway's own format is unobserved, so the adapter accepts delta-seconds only. Revisit on the first real 429.
- **The report does not show the skipped streaming half of a passed case.** A case without a capability requirement skips its streaming half when `streaming` is false and still reports as passed. This adapter has no streaming at all, so the report is accurate today. Revisit in P1-05, when a provider with partial streaming support appears.

The adapter test runs the suite against the mock gateway and asserts the exact list of skipped cases (streaming text, tool call continuation, multiple tool calls, structured output, image input). Turning a capability on in a later PRD fails that test until the list is updated.

## Alternatives

- **A vendor SDK (`openai`).** Rejected, as in ADR-0007. The gateway deviates in small ways, the lint deny list forbids it in the contracts, and plain `fetch` with Zod-validated responses is smaller.
- **Retrying timeouts.** Rejected: one stalled request would cost `(retries + 1)` full deadlines, and the upstream call may still be running.
- **`redirect: "error"`.** Rejected, see above.
- **A `RetryStrategy` class.** Rejected in favor of one function (`withRetry`) with a plain policy object. There is one policy and nothing to vary, so a Strategy class would add indirection without a real problem to solve.
- **Report the gateway's verified capabilities as true now.** Rejected: it would make `assertRequestSupported` pass requests the adapter cannot map.

## Consequences

- P1-05 replaces the placeholder `stream()` (today an async generator that only refuses unsupported requests and yields nothing), turns `streaming` on, decides the stream deadline, handles `data: [DONE]` and resolves stream usage.
- P1-06 turns on tools, parallel tools and structured output, adds the dotted tool name mapping and verifies it live.
- `createModelProvider` is built in `main.ts` and logs `model provider ready`, but nothing consumes the provider yet (P1-07 and Phase 2 will).
- The gateway key never reaches logs: `main.ts` registers it as a secret value for the logger, and a test plants a key in a mocked error body and checks logs and thrown messages.

### Open items (deferred, with a plan)

- **Total deadline across retries.** There is no overall limit, only a per-attempt one. The worst case with a 600 s timeout and 5 retries is about an hour. Add a total deadline option if a caller needs one (likely in the Phase 3 agent loop, which has run limits of its own).
- **Retrying transport errors on a POST that may already have been billed.** A connection reset after the request was sent may mean the gateway processed it. The adapter retries it anyway, because the request is a pure text completion with no side effects other than cost. Revisit with an idempotency key if the gateway supports one, and before tool calls, where a repeat could matter.
- **429 and 5xx shapes and the `Retry-After` format are unobserved.** Add fixtures on the first real occurrence and tighten the table above.
- **System-role messages and the default `max_tokens` are not covered by fixtures.** The mapper sends `system` messages as `{ role: "system" }` and `max_tokens` only when `limits.maxOutputTokens` is set. Both are standard but not verified against the gateway. The P1-07 live test should cover them.
- ~~**`stream()` is a placeholder** until P1-05.~~ **Resolved in P1-05 ([ADR-0009](0009-ibm-gateway-streaming-and-cancellation.md)):** `stream()` is implemented and `streaming` is true. `HttpClient` gained `openStream`, and `createFetchHttpClient` implements it.
- **No live call has been made.** The P1-07 smoke CLI with the real key is the first one. This still holds after P1-05.

### Amendments

- **P1-05 resolved the stream deadline question** in the section "`requestTimeoutMs` and `IBM_GATEWAY_TIMEOUT_MS`": for a stream, `IBM_GATEWAY_TIMEOUT_MS` is the idle limit (time to first byte and between chunks), plus a total limit of 10 minutes that has no environment variable. See ADR-0009.
- **P1-05 closed "the report does not show the skipped streaming half"** from the not-closed list above, and resolved the stream usage question for the adapter (absent, `stream_options` not sent). The conformance suite's skipped list is now four cases (tool call continuation, multiple tool calls, structured output, image input), because streaming text is no longer skipped.
- **P1-06 turned on `toolCalling`, `parallelToolCalls` and `structuredOutput`** and accepts the `tool_calls` finish reason ([ADR-0010](0010-ibm-gateway-tool-calling-and-structured-output.md)). `imageInput` stays false. The retry reasoning is unchanged for tool-call requests, because the application executes tools and the gateway never does.
- Still open from this ADR after P1-05: the total deadline across retries, retrying transport errors on a POST that may have been billed, the unobserved 429 and 5xx shapes, and system-role and `max_tokens` fixtures.
