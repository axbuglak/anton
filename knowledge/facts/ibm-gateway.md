---
type: Fact
title: IBM gateway (first model route)
description: The gateway is a LiteLLM proxy over Bedrock that speaks OpenAI Chat Completions with bearer auth; Sonnet is claude-sonnet-5-5.
tags: [gateway, ibm, claude, litellm]
generated: { by: agent/mcp, at: "2026-12-02T00:33:10Z" }
status: stable
---

Verified by the probe on 2026-12-01. Full record: `docs/adr/0007-ibm-gateway-contract.md`. Sanitized samples: `packages/model-providers/src/adapters/ibm-gateway/fixtures/`. Probe tooling: `docs/gateway-probe.md`. Adapter status: P1-04 built the text and errors adapter (`docs/adr/0008-ibm-gateway-adapter-text-and-errors.md`) and P1-05 added streaming and cancellation (`docs/adr/0009-ibm-gateway-streaming-and-cancellation.md`). Both are tested against a mock gateway only. The real gateway has not been called by the adapter yet (first live call: P1-07). Nothing new was live-verified in P1-04 or P1-05: the only live-verified facts are the ones below from the 2026-12-01 probe.

## Facts
- Base URL https://api.servicesessentials.ibm.com/. Auth is `Authorization: Bearer <key>`, the key starts with `sk-`. The key lives only in IBM_GATEWAY_API_KEY in a local .env and must never appear in chat, files, logs or shell history.
- A LiteLLM proxy (version 1.105.0) behind Cloudflare, in front of AWS Bedrock. `GET /v1/models` lists 28 models for this key. The Sonnet entry is `claude-sonnet-5-5` with 1,000,000 input and 128,000 output tokens.
- Adapter family: OpenAI Chat Completions, `POST /v1/chat/completions`. Verified by the probe: text, streaming (SSE ending in `[DONE]`), tool calls and results, parallel tool calls, structured output through `response_format` json_schema, image input as base64 data URLs. The adapter maps text, with and without streaming. Tools, structured output and images are not mapped yet.
- Tool call arguments are a JSON string and must be parsed with validation.
- Usage is in non-streaming replies. Cost comes from the `x-litellm-response-cost` header (decimal, exponent form such as 7.999999999999999e-05 occurs) and is absent on streams. Streams carry no usage chunk unless asked, and the adapter does not ask (`stream_options` is not sent), so stream usage comes from `generate`.
- Errors observed: 400 rejected tool choice, 401 bad key (`auth_error`), 403 model not available to the key (`team_model_access_denied`). 401 and 403 map to AuthError. Error bodies echo a masked key, so they never go into messages or logs.
- The Anthropic Messages path (`/v1/messages`) also works but rejects forced `tool_choice` on this model, and it stays unused.

## Verified by mocks only, not live
The adapter's streaming behavior (SSE parsing, idle and total timeouts, mid-stream errors, cancellation, the content type of the stream response, a mid-stream error chunk, a usage chunk if one were sent) and the error mapping for 429 and 5xx. The live stream sample in the fixtures is the only observed stream.

## Still unknown, with a plan in the ADR
Rate limits and the 429 shape and Retry-After format, 5xx shapes (all mapped by standard behavior in the adapter, unobserved), the key's budget, whether `stream_options.include_usage` is accepted (not sent, needs a live probe), tool names with dots (P1-06), nested structured schemas, system-role messages and default max_tokens (not in fixtures), whether aborting a stream stops upstream billing (P1-07), the real time to first byte and gaps between chunks (the 60 s idle default is unmeasured), data retention policy.

## Probe hygiene
The probe once saved the key's account spend from a response header. It now drops any header with `spend` in its name. Raw probe output stays in the gitignored `storage/`, and only curated fixtures are committed.

# Related Concepts
- [IBM gateway adapter: text and errors (P1-04)](../decisions/gateway-adapter-text-and-errors.md): The adapter built on these facts
- [IBM gateway adapter: streaming and cancellation (P1-05)](../decisions/gateway-adapter-streaming.md): Streaming built on these facts, mock-verified only
