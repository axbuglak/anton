---
type: Decision
title: Provider-agnostic model layer
description: The runtime depends on a small ModelProvider contract; vendor shapes stay inside adapters.
tags: [provider, adapter, contract]
generated: { by: agent/mcp, at: "2026-12-01T19:30:21Z" }
status: stable
---

The agent core never imports IBM, Anthropic, OpenAI or any vendor SDK. It uses canonical types for messages, tool calls, tool results, usage, stream events and errors.

Implemented in P1-01 and P1-02. Full records: `docs/adr/0005-provider-contract.md` and `docs/adr/0006-conformance-suite-and-fake-provider.md`. Documented in `docs/05_MODEL_PROVIDER_LAYER.md` sections 5.2.1 and 5.8.1.

## Contract
id, getCapabilities, generate, stream, optional cancel. Cancellation uses AbortSignal. Canonical message types live in `packages/domain` (no dependencies, no Zod). The contract, errors, capability guards and the Zod request schema live in `packages/model-providers/src/contracts`.

## Rules
- Capabilities are explicit booleans (streaming, tools, parallel tools, structured output, image input, audio in and out, cancellation) plus `contextLength` (number or null). `assertRequestSupported` runs before sending and throws `UnsupportedCapabilityError`. An unsupported feature is never silently faked.
- Errors are normalized with a retryable flag. Retryable: rate-limit, timeout, unavailable. Not retryable: auth, invalid-request, malformed-response, cancelled.
- `generate` throws a `ProviderError`. A `stream` never throws after it starts: it ends with a terminal `error` event.
- A lint rule (`no-restricted-imports`) forbids known vendor SDK packages in `domain`, `agent-runtime` and `contracts`. It is a deny list, so new vendor packages need an entry.
- No automatic multi-model routing in the first release. Make one provider reliable first.
- Send only the context needed, support configurable redaction, and never log full prompts.

## Fake provider and conformance suite (P1-02)
- `FakeProvider` (`packages/model-providers/src/fake`, exported) is scripted per request with stream events plus `delay` and `stall` steps. It refuses unsupported requests, ends failures with an `error` event and builds `generate` from the same playback as `stream`. Phases 2 and 3 run against it while the gateway is unknown.
- The suite (`src/testing`, not exported, excluded from the build because it imports Vitest) has the 12 cases of spec 5.8. `runProviderConformanceSuite(name, factory)` takes a factory from a scenario (the simulated upstream's replies) to a provider. A real adapter serves the same scenarios from an HTTP mock server.
- A case whose capability is not declared is skipped with a printed reason, never passed silently.
- Auth and rate-limit scenarios plant a canary string in the upstream body. An adapter that copies an upstream body into an error message fails the suite.
- Negative tests run the cases against deliberately broken providers (swallows errors, silent stream end, leaks the body, drops usage, ignores the abort signal, drops a tool call) and match the failure reason.
- Mock gateway runs in CI. Live gateway tests are opt-in with ANTON_LIVE_TESTS=1.

## Workspace resolution
Package `exports.types` point at `src/index.ts` and Vitest aliases `@anton/*` to source, so packages import each other with no prior build. `main` still points at `dist`.

# Related Concepts
- [IBM gateway (first model route)](../facts/ibm-gateway.md): first adapter targets this gateway
- [Gateway adapter family: OpenAI Chat Completions](gateway-adapter-family.md): First adapter: OpenAI Chat Completions against the IBM gateway
