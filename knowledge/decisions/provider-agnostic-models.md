---
type: Decision
title: Provider-agnostic model layer
description: The runtime depends on a small ModelProvider contract; vendor shapes stay inside adapters.
tags: [provider, adapter, contract]
generated: { by: agent/mcp, at: "2026-11-30T18:58:08Z" }
status: stable
---

The agent core never imports IBM, Anthropic, OpenAI or any vendor SDK. It uses canonical types for messages, tool calls, tool results, usage, stream events and errors.

Implemented in P1-01. Full record: `docs/adr/0005-provider-contract.md`. Documented in `docs/05_MODEL_PROVIDER_LAYER.md` section 5.2.1.

## Contract
id, getCapabilities, generate, stream, optional cancel. Cancellation uses AbortSignal. Canonical message types live in `packages/domain` (no dependencies, no Zod). The contract, errors, capability guards and the Zod request schema live in `packages/model-providers/src/contracts`.

## Rules
- Capabilities are explicit booleans (streaming, tools, parallel tools, structured output, image input, audio in and out, cancellation) plus `contextLength` (number or null). `assertRequestSupported` runs before sending and throws `UnsupportedCapabilityError`. An unsupported feature is never silently faked.
- Errors are normalized with a retryable flag. Retryable: rate-limit, timeout, unavailable. Not retryable: auth, invalid-request, malformed-response, cancelled.
- `generate` throws a `ProviderError`. A `stream` never throws after it starts: it ends with a terminal `error` event.
- A lint rule (`no-restricted-imports`) forbids known vendor SDK packages in `domain`, `agent-runtime` and `contracts`. It is a deny list, so new vendor packages need an entry.
- Every adapter passes one shared conformance suite of 12 cases (built in P1-02). A fake provider and a mock gateway run in CI. Live gateway tests are opt-in with ANTON_LIVE_TESTS=1.
- No automatic multi-model routing in the first release. Make one provider reliable first.
- Send only the context needed, support configurable redaction, and never log full prompts.

## Workspace resolution
Package `exports.types` point at `src/index.ts` and Vitest aliases `@anton/*` to source, so packages import each other with no prior build. `main` still points at `dist`.

# Related Concepts
- [IBM gateway (first model route)](../facts/ibm-gateway.md): first adapter targets this gateway
