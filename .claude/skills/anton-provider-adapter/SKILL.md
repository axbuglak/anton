---
name: anton-provider-adapter
description: Builds or changes a model provider adapter for Anton, including the IBM gateway adapter, canonical types, error normalization, streaming and the shared conformance suite. Use when working on packages/model-providers, the gateway, streaming, tool-call mapping or provider tests.
---

# Anton provider adapter

The agent runtime depends only on the `ModelProvider` contract. Vendor request and response shapes stay inside the adapter and never leak out.

## Never invent the gateway contract

The IBM gateway base URL is `https://api.servicesessentials.ibm.com/` with bearer auth and a static key in `IBM_GATEWAY_API_KEY`. Everything else (protocol family, paths, model ID, streaming and tool-call format, limits, error body) is unknown until probed.

1. Read the user's `.env` through the app config, never the key itself in output.
2. Probe from the user's shell, with the key coming from the environment. Try OpenAI-style and Anthropic-style paths, and record what answers.
3. Save sanitized request and response samples as fixtures, with no key or personal data.
4. Write the findings in an ADR (PRD P1-03) before the adapter. Build the adapter family the ADR names.

## Structure

- Mappers are pure functions: canonical request to gateway request, gateway response to canonical response. Test them with the fixtures.
- HTTP goes through a small injected `HttpClient`, so tests use a mock server.
- A tiny factory picks the provider from `MODEL_PROVIDER`.
- Tool names: keep a reversible mapping if the gateway needs safe names. The runtime only sees internal IDs like `obsidian.search`.
- Report capabilities honestly (streaming, tools, parallel tools, structured output, images, cancellation). Unsupported means `false` and a typed `UnsupportedCapabilityError`, never a silent fallback.

## Errors

Normalize to the canonical hierarchy, each with a `retryable` flag: auth (401, 403), rate-limit (429, keep retry-after), timeout, invalid-request, unavailable (5xx), malformed-response, cancelled. Retry only retryable errors, with a small bound. A secret in an upstream error body must never reach logs or thrown messages. Log provider ID, model, status and latency only.

## Streaming and cancellation

- The stream parser is a pure transform, tested by splitting each fixture at every byte offset.
- Cancel through `AbortSignal`: abort the request, end the iterator, emit nothing afterwards.
- A truncated or malformed stream raises a typed error and is never a silent end.

## Conformance

Every adapter runs the shared suite from the contracts package: text, streaming, tool round trip, multiple tools, structured output, image input, timeout, rate limit, auth failure, usage, cancellation, malformed response. Cases the provider does not declare are skipped with a printed reason. The fake provider and a mock gateway run in normal CI. Live tests run only with `ANTON_LIVE_TESTS=1`.

## Check before finishing

`grep` shows no vendor SDK import in `domain`, `agent-runtime` or the contracts package, and no key appears in any log or fixture.
