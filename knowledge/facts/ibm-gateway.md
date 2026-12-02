---
type: Fact
title: IBM gateway (first model route)
description: The gateway is a LiteLLM proxy over Bedrock that speaks OpenAI Chat Completions with bearer auth; Sonnet is claude-sonnet-5-5.
tags: [gateway, ibm, claude, litellm]
generated: { by: agent/mcp, at: "2026-12-02T03:03:20Z" }
status: stable
---

Verified by the probe on 2026-12-01. Full record: `docs/adr/0007-ibm-gateway-contract.md`. Sanitized samples: `packages/model-providers/src/adapters/ibm-gateway/fixtures/`. Probe tooling: `docs/gateway-probe.md`. Adapter status: P1-04 built the text and errors adapter (`docs/adr/0008-ibm-gateway-adapter-text-and-errors.md`), P1-05 added streaming and cancellation (`docs/adr/0009-ibm-gateway-streaming-and-cancellation.md`) and P1-06 added tool calling and structured output (`docs/adr/0010-ibm-gateway-tool-calling-and-structured-output.md`). P1-07 added the smoke CLI, the opt-in live tests and the probe extras (`docs/adr/0011-provider-smoke-cli-and-live-tests.md`, run guide `docs/live-checks.md`). All are tested against a mock gateway only. The real gateway has NOT been called by the adapter, the CLI or the live tests: the first live call is the user's run. Nothing new was live-verified in P1-04 to P1-07: the only live-verified facts are the ones below from the 2026-12-01 probe.

## Facts
- Base URL https://api.servicesessentials.ibm.com/. Auth is `Authorization: Bearer <key>`, the key starts with `sk-`. The key lives only in IBM_GATEWAY_API_KEY in a local .env and must never appear in chat, files, logs or shell history.
- A LiteLLM proxy (version 1.105.0) behind Cloudflare, in front of AWS Bedrock. `GET /v1/models` lists 28 models for this key. The Sonnet entry is `claude-sonnet-5-5` with 1,000,000 input and 128,000 output tokens.
- Adapter family: OpenAI Chat Completions, `POST /v1/chat/completions`. Verified by the probe: text, streaming (SSE ending in `[DONE]`), tool calls and results, parallel tool calls, structured output through `response_format` json_schema, image input as base64 data URLs. The adapter maps text, streaming, tool calls (including parallel ones) and structured output. Images are not mapped (no resolver for a canonical image reference yet).
- Tool call arguments are a JSON string and must be parsed with validation. Tool names: the adapter always encodes `.` as `__`, so it does not depend on the gateway accepting dots (never tested live).
- Usage is in non-streaming replies. Cost comes from the `x-litellm-response-cost` header (decimal, exponent form such as 7.999999999999999e-05 occurs) and is absent on streams. Streams carry no usage chunk unless asked, and the adapter does not ask (`stream_options` is not sent), so stream usage comes from `generate`.
- Errors observed: 400 rejected tool choice, 401 bad key (`auth_error`), 403 model not available to the key (`team_model_access_denied`). 401 and 403 map to AuthError. Error bodies echo a masked key, so they never go into messages or logs.
- The Anthropic Messages path (`/v1/messages`) also works but rejects forced `tool_choice` on this model, and it stays unused. The adapter never sends `tool_choice`, `parallel_tool_calls` or `stream_options`.

## Verified by mocks only, not live
The adapter's streaming behavior (SSE parsing, idle and total timeouts, mid-stream errors, cancellation, the content type of the stream response, a mid-stream error chunk, a usage chunk if one were sent), the error mapping for 429 and 5xx, all tool-call behavior, the smoke CLI and the live suite (dry run against a fake provider only). Only synchronous tool calls, a tool result continuation, parallel calls and one flat structured-output schema were observed live (P1-03). The STREAMED tool-call fixtures and mock replies are SYNTHETIC: the shape of `delta.tool_calls` follows the OpenAI convention and was never seen from the gateway. The live stream sample in the fixtures (text only) is the only observed stream.

## Live-check items and where results will be recorded
Eight items are open and have tooling since P1-07: echo tool round trip, streamed tool-call chunk shape, tool history with no declared tools, nested strict schema, system role with `max_tokens`, `include_usage` on streams, abort and upstream billing, auth failure. They are run with `pnpm provider:ask`, `ANTON_LIVE_TESTS=1 pnpm test:live` and `probe-gateway.mjs --extras-only`. Results go into the results table of `docs/live-checks.md` (empty until the user runs them), and then into amendments of ADR-0007 to ADR-0010 and this concept. Raw extras output stays in gitignored `storage/gateway-probe/` and becomes a fixture only after human review.

## Still unknown, with a plan in the ADR
Rate limits and the 429 shape and Retry-After format, 5xx shapes (all mapped by standard behavior in the adapter, unobserved, and a live run must not provoke them), the key's budget, whether `stream_options.include_usage` is accepted (not sent, extras check ready), structured output with a nested schema (`strict: true` is mapped, only a flat schema was verified), the streamed tool-call chunk shape, tool history sent with no declared tools (Bedrock or Anthropic may reject it), image input limits, system-role messages and default max_tokens (not in fixtures), whether aborting a stream stops upstream billing (manual check only), the real time to first byte and gaps between chunks (the 60 s idle default is unmeasured), data retention policy. Tool names with dots stopped being an unknown in P1-06 because the adapter always encodes them.

## Probe hygiene
The probe once saved the key's account spend from a response header. It now drops any header with `spend` in its name. Raw probe output stays in the gitignored `storage/`, and only curated fixtures are committed. The extras print the base URL origin only, quote gateway text as inline code, strip terminal controls and scan every output file for the key, also after a failure.

# Related Concepts
- [IBM gateway adapter: text and errors (P1-04)](../decisions/gateway-adapter-text-and-errors.md): The adapter built on these facts
- [IBM gateway adapter: streaming and cancellation (P1-05)](../decisions/gateway-adapter-streaming.md): Streaming built on these facts, mock-verified only
- [IBM gateway adapter: tool calling and structured output (P1-06)](../decisions/gateway-adapter-tool-calling.md): Tools and structured output built on these facts, mock-verified only, streamed tool calls synthetic
- [Provider smoke CLI and opt-in live tests (P1-07)](../decisions/provider-smoke-cli-and-live-tests.md): Tooling to verify these facts live, not run yet
