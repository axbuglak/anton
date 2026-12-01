# P1-04 — Gateway adapter: text and errors (done)

**Phase:** 1 · **Depends on:** P1-02, P1-03 · **Size:** M

## Goal
A working non-streaming `generate()` through the IBM gateway, with config validation and normalized errors.

## Scope
- `packages/model-providers/adapters/ibm-gateway`: HTTP client, request mapper (canonical to gateway), response mapper (gateway to canonical).
- Config: `IBM_GATEWAY_BASE_URL`, `IBM_GATEWAY_API_KEY`, `IBM_GATEWAY_MODEL`, `IBM_GATEWAY_TIMEOUT_MS`, validated at startup (extends P0-02 schema).
- Error normalization: 401/403 to auth, 429 to rate-limit (with retry-after), timeouts, 5xx to unavailable, bad payload to malformed-response.
- Bounded retry for retryable transient errors only (small, configurable).
- Capability reporting based on the P1-03 ADR.

## Out of scope
Streaming (P1-05), tool calling and usage detail (P1-06).

## Design
- **Adapter pattern:** mappers are pure functions, HTTP is behind a small injected `HttpClient` so tests use a mock server.
- Secrets never appear in thrown errors or logs; log only provider ID, model, status, latency.
- Provider selection is a tiny **Factory** keyed by `MODEL_PROVIDER`.

## Result
Built and tested against a local mock gateway that replays the P1-03 fixtures. Decisions, the error table, the retry policy and the deferred items are in [ADR-0008](../../adr/0008-ibm-gateway-adapter-text-and-errors.md). The real gateway has **not** been called yet.

Deviations, all recorded in the ADR:
- One extra variable, `IBM_GATEWAY_MAX_RETRIES` (0 to 5, default 2), for the "small, configurable" retry.
- Capabilities `streaming`, `toolCalling`, `parallelToolCalls`, `structuredOutput` and `imageInput` are reported as false, because the adapter does not map them yet (P1-05, P1-06). The gateway supports them (ADR-0007).
- Timeouts are not retried. 429, 5xx and the `Retry-After` format are unobserved and mapped by standard behavior.
- The conformance suite gained an `expectRequest` hook and a 13th case (refusal before sending), closing most of the gaps ADR-0006 left for this PRD.

## Tasks
- [x] Config schema and factory registration. Verified by `apps/server/src/config/load-config.test.ts` and `apps/server/src/providers/create-model-provider.test.ts`.
- [x] Mappers with unit tests built on the P1-03 fixtures. Verified by `request-mapper.test.ts` and `response-mapper.test.ts` in `packages/model-providers/src/adapters/ibm-gateway/`.
- [x] Error mapper with table-driven tests. Verified by `error-mapper.test.ts` (status table and `Retry-After` parsing) and `retry.test.ts` (retry policy).
- [x] Run the conformance suite (text, timeout, rate limit, auth, malformed cases) against a mock gateway server. Verified by `ibm-gateway.conformance.test.ts`, which also asserts the exact list of skipped cases. Retry against the mock server is covered by `ibm-gateway.http.test.ts`.

## Acceptance criteria
- [x] Applicable conformance cases pass. Verified by `ibm-gateway.conformance.test.ts`. Five cases are skipped on purpose (streaming text, tool call continuation, multiple tool calls, structured output, image input) because the adapter does not declare those capabilities.
- [x] Missing config fails startup clearly. Verified by `load-config.test.ts` ("names every missing variable when a provider is selected, without echoing values"), and `ibm-gateway-provider.test.ts` for the adapter's own `IbmGatewayConfigError` checks.
- [x] A secret planted in a mocked error body never reaches logs or thrown messages. Verified by `create-model-provider.test.ts` (logs and thrown errors), `ibm-gateway-provider.test.ts`, `error-mapper.test.ts` and the conformance auth and rate-limit canaries.

## Verification
- [x] Run the suite: `pnpm test` (27 files passed, 500 tests passed, 12 skipped at the time of writing).
- [ ] With the real credential, run P1-07's smoke CLI once it exists. **Not done: the live gateway was not called.** P1-07 does not exist yet.

Spec refs: FR-002, §5.5, §5.6, §5.9, §16.4.
