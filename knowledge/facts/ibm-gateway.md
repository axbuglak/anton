---
type: Fact
title: IBM gateway (first model route)
description: The gateway is a LiteLLM proxy over Bedrock that speaks OpenAI Chat Completions with bearer auth; Sonnet is claude-sonnet-5-5.
tags: [gateway, ibm, claude, litellm]
generated: { by: agent/mcp, at: "2026-12-01T19:30:14Z" }
status: stable
---

Verified by the probe on 2026-12-01. Full record: `docs/adr/0007-ibm-gateway-contract.md`. Sanitized samples: `packages/model-providers/src/adapters/ibm-gateway/fixtures/`. Probe tooling: `docs/gateway-probe.md`.

## Facts
- Base URL https://api.servicesessentials.ibm.com/. Auth is `Authorization: Bearer <key>`, the key starts with `sk-`. The key lives only in IBM_GATEWAY_API_KEY in a local .env and must never appear in chat, files, logs or shell history.
- A LiteLLM proxy (version 1.105.0) behind Cloudflare, in front of AWS Bedrock. `GET /v1/models` lists 28 models for this key. The Sonnet entry is `claude-sonnet-5-5` with 1,000,000 input and 128,000 output tokens.
- Adapter family: OpenAI Chat Completions, `POST /v1/chat/completions`. Verified: text, streaming (SSE ending in `[DONE]`), tool calls and results, parallel tool calls, structured output through `response_format` json_schema, image input as base64 data URLs.
- Tool call arguments are a JSON string and must be parsed with validation.
- Usage is in non-streaming replies. Cost comes from the `x-litellm-response-cost` header and is absent on streams. Streams carry no usage unless asked.
- Errors: 401 bad key (`auth_error`), 403 model not available to the key (`team_model_access_denied`), both map to AuthError. Error bodies echo a masked key, so they never go into messages or logs.
- The Anthropic Messages path (`/v1/messages`) also works but rejects forced `tool_choice` on this model, and it stays unused.

## Still unknown, with a plan in the ADR
Rate limits and the 429 shape, the key's budget, stream usage (try `stream_options.include_usage` in P1-05), tool names with dots (P1-06), nested structured schemas, upstream cancellation billing, data retention policy.

## Probe hygiene
The probe once saved the key's account spend from a response header. It now drops any header with `spend` in its name. Raw probe output stays in the gitignored `storage/`, and only curated fixtures are committed.
