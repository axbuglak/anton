# P1-04 — Gateway adapter: text and errors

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

## Tasks
- [ ] Config schema and factory registration.
- [ ] Mappers with unit tests built on the P1-03 fixtures.
- [ ] Error mapper with table-driven tests.
- [ ] Run the conformance suite (text, timeout, rate limit, auth, malformed cases) against a mock gateway server.

## Acceptance criteria
- Applicable conformance cases pass.
- Missing config fails startup clearly.
- A secret planted in a mocked error body never reaches logs or thrown messages.

## Verification
Run the suite; with the real credential, run P1-07's smoke CLI once it exists.

Spec refs: FR-002, §5.5, §5.6, §5.9, §16.4.
