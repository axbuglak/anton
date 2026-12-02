---
type: Decision
title: Provider-agnostic model layer
description: The runtime depends on a small ModelProvider contract; vendor shapes stay inside adapters.
tags: [provider, adapter, contract]
generated: { by: agent/mcp, at: "2026-12-02T03:03:20Z" }
status: stable
---

The agent core never imports IBM, Anthropic, OpenAI or any vendor SDK. It uses canonical types for messages, tool calls, tool results, usage, stream events and errors.

Implemented in P1-01, P1-02, P1-04, P1-05, P1-06 and P1-07 (tooling). Full records: `docs/adr/0005-provider-contract.md`, `docs/adr/0006-conformance-suite-and-fake-provider.md`, `docs/adr/0008-ibm-gateway-adapter-text-and-errors.md`, `docs/adr/0009-ibm-gateway-streaming-and-cancellation.md`, `docs/adr/0010-ibm-gateway-tool-calling-and-structured-output.md` and `docs/adr/0011-provider-smoke-cli-and-live-tests.md`. Documented in `docs/05_MODEL_PROVIDER_LAYER.md` sections 5.2.1, 5.5.2, 5.5.2.1, 5.5.2.2, 5.5.2.3 and 5.8.1.

## Contract
id, getCapabilities, generate, stream, optional cancel. Cancellation uses AbortSignal. Canonical message types live in `packages/domain` (no dependencies, no Zod). The contract, errors, capability guards and the Zod request schema live in `packages/model-providers/src/contracts`.

## Rules
- Capabilities are explicit booleans (streaming, tools, parallel tools, structured output, image input, audio in and out, cancellation) plus `contextLength` (number or null). `assertRequestSupported` runs before sending and throws `UnsupportedCapabilityError`. An unsupported feature is never silently faked.
- Errors are normalized with a retryable flag. Retryable: rate-limit, timeout, unavailable. Not retryable: auth, invalid-request, malformed-response, cancelled.
- `generate` throws a `ProviderError`. A `stream` never throws after it starts: it ends with exactly one terminal event, `done` or `error`, and cancellation is a terminal `error` event with `CancelledError`.
- A lint rule (`no-restricted-imports`, `VENDOR_SDK_FREE_FILES`) forbids known vendor SDK packages in `domain`, `agent-runtime` and `contracts`. It is a deny list, so new vendor packages need an entry. `packages/agent-runtime` does not exist yet, so the rule is vacuous there until Phase 3.
- No automatic multi-model routing in the first release. Make one provider reliable first.
- Send only the context needed, support configurable redaction, and never log full prompts.

## Fake provider and conformance suite (P1-02, extended in P1-04, P1-05, P1-06 and P1-07)
- `FakeProvider` (`packages/model-providers/src/fake`, exported) is scripted per request with stream events plus `delay` and `stall` steps. It refuses unsupported requests, ends failures with an `error` event and builds `generate` from the same playback as `stream`. Since P1-04 its `requests` list holds only requests that passed the support check. Phases 2 and 3 run against it while the gateway is unknown. Unchanged in P1-05, P1-06 and P1-07.
- The suite (`src/testing`, not exported, excluded from the build because it imports Vitest) has 14 cases: the 12 of spec 5.8, "refuses unsupported requests before sending" (P1-04) and "streamed tool calls" (P1-06, case 14). Case 14 requires toolCalling and streaming, sends one streamed call and then two parallel streamed calls, checks that fragments add up to the scripted arguments and that each call completes once after its last fragment, and reports the parallel half as a skipped half when parallelToolCalls is off. `runProviderConformanceSuite(name, factory)` takes a factory from a scenario (the simulated upstream's replies) to a provider. A real adapter serves the same scenarios from an HTTP mock server.
- A scenario may set `expectRequest` to check what the provider sent, and the factory then returns `sentRequests`. A case may set `skipWhen`. A mock server's `dispose` must call `closeAllConnections()`. `requestTimeoutMs` means the total deadline of one `generate` attempt and the idle limit of a stream.
- P1-05: `ProviderUnderTest.streamUsage` is `"required"` (default) or `"optional"`. Required means a stream carries exactly one usage event. IBM opts in to optional citing ADR-0007, so the relaxation is explicit. What a stream reports is checked either way (at most one usage event, correct counts, no cost). The timeout case has a stream half. A case that passes but skips its streaming half returns `skippedHalves`, printed as warnings.
- A case whose capability is not declared is skipped with a printed reason, never passed silently.
- Auth and rate-limit scenarios plant a canary string in the upstream body. An adapter that copies an upstream body into an error message fails the suite.
- Negative tests run the cases against deliberately broken providers (swallows errors, silent stream end, leaks the body, drops usage, ignores the abort signal, drops a tool call) and match the failure reason.
- Mock gateway runs in CI.

## Live suite semantics (P1-07)
- The suite is scripted, so live tests share the CASE LIST and the capability skip rule, and the invariants only, not the assertions. A case may carry an optional `liveVerify` that asserts properties of a real answer (finish reason, shape, unique IDs, tokens above zero), never exact values. `LIVE_EXCLUDED_CASES` names the five cases with no live check (image input, timeout, rate limit, malformed response, refusal of unsupported requests), and a default-CI test requires exactly one of the two per case.
- Live runs are opt-in: `ANTON_LIVE_TESTS=1 pnpm test:live` (`vitest.live.config.ts`), skipped by default, a value other than 1, 0 or empty throws. Budget of 20 requests, 200 output tokens each, no retries, counts-only summary (`BudgetedProvider`). Live failures carry lengths, counts and kinds only.
- A dry run of every live check against `FakeProvider` runs in default CI and proves only that the assertions are not vacuous. The live suite has not been run against the real gateway.
- Still open from ADR-0006: split the malformed reply into truncated and garbage once real gateway behavior is observed, and the Retry-After format.

## First real adapter (P1-04, P1-05, P1-06)
`IbmGatewayProvider` passes the suite against a mock gateway. Capabilities: streaming (P1-05), toolCalling, parallelToolCalls and structuredOutput (P1-06) are true, imageInput is false (no byte resolver for a canonical image reference yet), so the only skipped case is "image input", and a test asserts that list. See `decisions/gateway-adapter-text-and-errors`, `decisions/gateway-adapter-streaming` and `decisions/gateway-adapter-tool-calling`. Everything is mock-verified only.

## Workspace resolution
Package `exports.types` point at `src/index.ts` and Vitest aliases `@anton/*` to source, so packages import each other with no prior build. `main` still points at `dist`.

# Related Concepts
- [IBM gateway (first model route)](../facts/ibm-gateway.md): first adapter targets this gateway
- [Gateway adapter family: OpenAI Chat Completions](gateway-adapter-family.md): First adapter: OpenAI Chat Completions against the IBM gateway
- [IBM gateway adapter: text and errors (P1-04)](gateway-adapter-text-and-errors.md): The built adapter: errors, retry, config and security decisions
- [IBM gateway adapter: tool calling and structured output (P1-06)](gateway-adapter-tool-calling.md): Tools, parallel tools and structured output on the adapter, conformance case 14
- [Provider smoke CLI and opt-in live tests (P1-07)](provider-smoke-cli-and-live-tests.md): Live half of the suite, smoke CLI and budget, not run against the real gateway
