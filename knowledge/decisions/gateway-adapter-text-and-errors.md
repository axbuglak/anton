---
type: Decision
title: "IBM gateway adapter: text and errors (P1-04)"
description: "The IBM adapter is a pure-mapper Adapter with an injected HttpClient, bounded retry that never retries timeouts, capabilities reported false until mapped, and no upstream body in any error."
tags: [gateway, adapter, p1-04, errors, retry, security]
generated: { by: agent/mcp, at: "2026-12-02T00:33:09Z" }
status: stable
---

Decided 2026-12-02 in `docs/adr/0008-ibm-gateway-adapter-text-and-errors.md`. Built and tested against a mock gateway that replays the P1-03 fixtures. The real gateway has NOT been called yet: the first live call is the P1-07 smoke CLI. Streaming was added in P1-05, see `decisions/gateway-adapter-streaming` (ADR-0009).

## Structure
`IbmGatewayProvider` (`packages/model-providers/src/adapters/ibm-gateway`) composes pure mappers (request, response, error), an injected `HttpClient` (`createFetchHttpClient` on global fetch, options object; gained `openStream` in P1-05) and `withRetry` (a function, not a Strategy class). `createModelProvider` in `apps/server/src/providers` is the Factory keyed by `MODEL_PROVIDER`, and returns no provider when it is unset.

## Rules
- Capabilities: toolCalling, parallelToolCalls, structuredOutput and imageInput are false although the gateway supports them (ADR-0007). They turn on where mapped: tools and structured output in P1-06. `streaming` turned true in P1-05. Unsupported requests are refused before sending.
- Errors: 401, 403 AuthError; 400 and other 4xx InvalidRequestError; 408 and the client deadline TimeoutError; 429 RateLimitError (Retry-After as delta-seconds only); 5xx and transport faults UnavailableError; 3xx, non-JSON, schema failure and bodies over 16 MiB MalformedResponseError. Only 400, 401 and 403 were observed.
- The error mapper never receives the response body. Transport `cause` is whitelisted to name and code. Redirects are not followed (`redirect: "manual"`).
- Retry: only rate-limit and unavailable, default 2 retries, full jitter 500 ms to 8 s, Retry-After above 10 s is not waited out. Timeouts are never retried. The deadline is per attempt.
- `IBM_GATEWAY_TIMEOUT_MS` is the total deadline of one attempt including the body read for `generate` (conformance `requestTimeoutMs`). For streams P1-05 decided: it is the idle limit (ADR-0009).
- Config: `MODEL_PROVIDER` enum, the three required variables when set, `IBM_GATEWAY_MAX_RETRIES` (0 to 5, default 2) added, https required except loopback, no userinfo, query, fragment or `/v1` suffix in the base URL.
- Cost header accepted only as a strict decimal (exponent form allowed). `onCall` log callback failures are swallowed on purpose (the one allowed swallow).
- Conformance suite: 13 cases (12 of spec 5.8 plus refusal before sending), `expectRequest` hook, `skipWhen`, mock dispose closes connections. The report of skipped streaming halves was closed in P1-05. Not closed: truncated versus garbage split, Retry-After format.

## Open items
No total deadline across retries (worst case about an hour at maximum settings). Transport errors on a POST are retried although it may have been billed. 429 and 5xx shapes unobserved. System messages and default max_tokens not covered by fixtures. The `stream()` placeholder was replaced in P1-05.

# Related Concepts
- [Gateway adapter family: OpenAI Chat Completions](gateway-adapter-family.md): Implements the adapter family chosen in ADR-0007 for text and errors
- [Provider-agnostic model layer](provider-agnostic-models.md): First real adapter run through the ADR-0006 conformance suite, which it extended
- [IBM gateway (first model route)](../facts/ibm-gateway.md): Maps the observed gateway facts and marks which error statuses are still unobserved
