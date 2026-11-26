# P1-02 — Fake provider and conformance suite

**Phase:** 1 · **Depends on:** P1-01 · **Size:** M

## Goal
A scriptable in-memory provider plus a shared test suite that every real adapter must pass. This unblocks Phases 2 and 3 while the gateway details are still unknown.

## Scope
- `FakeProvider` implementing `ModelProvider`, driven by scripted responses (text, stream chunks, tool calls, errors, delays).
- `runProviderConformanceSuite(factory)` covering the 12 cases in spec §5.8: text, streaming, tool-call round trip, multiple tool calls, structured output, image input, timeout, rate limit, auth failure, usage, cancellation, malformed response. Cases the provider does not declare in its capabilities are skipped explicitly, not silently passed.
- The suite runs against `FakeProvider` first.

## Out of scope
Real network adapters.

## Design
- The suite takes a factory `(scenario) => ModelProvider`. Real adapters supply an HTTP mock server per scenario; the live adapter supplies a real client (opt-in).
- Skips are reported with the reason (capability absent).

## Tasks
- [ ] Implement `FakeProvider` with a small scripting API.
- [ ] Implement the suite with the 12 cases and capability-aware skipping.
- [ ] Run the suite against `FakeProvider`; add negative tests proving the suite fails a deliberately broken provider.
- [ ] Document how to add a new adapter to the suite.

## Acceptance criteria
- `FakeProvider` passes every applicable conformance case.
- A broken provider (e.g. one that swallows errors) fails the suite.
- Skipped cases are listed in the test output with reasons.

## Verification
`pnpm test` in the contracts package; inspect the skip report.

Spec refs: §5.8, §16.7, §18.1.
