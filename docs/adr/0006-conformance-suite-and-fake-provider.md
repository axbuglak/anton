# ADR-0006: Conformance suite and fake provider

- Status: Accepted
- Date: 2026-11-30

## Context

P1-02 adds the shared test suite every provider adapter must pass (spec §5.8) and a scriptable `FakeProvider`. Phases 2 and 3 need the fake while the gateway is unknown (P1-03 is blocked on the user), and P1-04 onward need the suite to run against an HTTP mock. The suite uses Vitest, but `model-providers` is a runtime package that gets built.

## Decision

- **Scenarios, not provider objects.** A case declares a `ConformanceScenario` (the simulated upstream's replies, in order, and an optional request timeout). The suite calls `factory(scenario)` and gets a provider back. The fake turns replies into scripts. A real adapter turns the same replies into HTTP responses from a mock server. One case definition therefore serves both.
- **Cases are data plus a `verify` function.** Registration with Vitest (`runProviderConformanceSuite`) is separate from execution (`runConformanceCase`), so the negative tests can run a case against a deliberately broken provider and assert that it fails. Each negative test also matches the failure message, so a case cannot pass by failing for an unrelated reason.
- **Skips are decided from declared capabilities.** A case names the capability it needs. If the provider reports `false`, the case is skipped through `context.skip(reason)`, which prints the reason. The cases that need no capability (basic text, timeout, rate limit, auth, usage, malformed) always run.
- **Leak canary.** The auth and rate-limit scenarios put a known string in the simulated upstream body. The cases assert it never appears in the thrown message, which turns the rule "upstream bodies stay out of errors" into a tested property.
- **One playback path in the fake.** `generate` folds the events of the same playback `stream` yields, so the two cannot disagree. The fake enforces `assertRequestSupported` like an adapter must.
- **Placement.** `FakeProvider` is in `src/fake` and exported from the package, because other packages' tests use it. The suite is in `src/testing`, is not exported from the index and is excluded in `tsconfig.build.json`, because it imports Vitest. Adapter tests in this package import it by relative path.
- **Timing is simulated, not mocked.** Timeout and cancellation cases use short real timers (tens of milliseconds) and a bounded wait, so a provider that ignores the abort signal fails with a clear message instead of hanging the run.

## Alternatives

- **Fake timers (`vi.useFakeTimers`).** Real adapters run an HTTP client with its own timers, so fake time would only suit the fake provider. Short real timers work for both.
- **Cases that take a prepared provider instead of a scenario.** The case could not tell an adapter what the upstream should say, so each adapter would duplicate the upstream behavior per case.
- **A separate `@anton/testing` package.** More workspace plumbing for a single consumer package. Revisit if another package needs the suite.
- **Export the suite from the package index.** Would pull Vitest into the runtime import graph of the server.

## Consequences

- P1-04 to P1-06 each add a mock-server factory and one `runProviderConformanceSuite` call. If the gateway cannot express a scenario (for example a stalled upstream), the adapter test says so and the case is adjusted by ADR, not skipped quietly.
- The cancellation and timeout cases take about 100 ms of real time each.
- The streaming-failure rule (exactly one terminal event, last, and an `error` event for any failure) is enforced for cancellation and malformed responses only. Other stream failures are covered when an adapter adds its own cases.
- An independent review found gaps that need a real mock server, so they are left to P1-04 and recorded here. P1-04 must close them or record why not:
  - No case inspects the outgoing request, so a provider that drops the tool result, `tools`, `responseSchema` or an image part still passes. Add an optional `expectRequest` hook to the scenario.
  - No case checks that a provider declaring a capability as `false` refuses the matching request with `UnsupportedCapabilityError`. Today only the fake's own tests cover it.
  - The `malformed` reply covers one case. A truncated body and a garbage body may deserve different errors (a closed connection can reasonably be `unavailable`). Split the reply once the gateway's behavior is known.
  - The retry-after hint is a whole number of seconds, matching the standard header. The header format is decided in P1-03.
  - `requestTimeoutMs` means a total deadline. An adapter with idle or per-chunk timeouts must say how it maps.
  - A mock server's `dispose` must call `closeAllConnections()`, because a stalled reply keeps its socket open and `close()` waits for it.
  - Cases without a capability requirement skip their streaming half when `streaming` is false and still report as passed. The non-streaming half did run, so this is accepted for now, but the report does not show the skipped half. Surface it when an adapter without streaming exists. **Closed in P1-05, see Amendments.**
- `src/testing` is a second place that needs Vitest at typecheck time. Both are dev-only, and the build excludes it.

## Amendments

- **P1-05 ([ADR-0009](0009-ibm-gateway-streaming-and-cancellation.md)), skipped halves are reported.** A case that passes but skips its streaming half now returns `skippedHalves`, and the runner annotates each reason as a warning in the Vitest report. This closes the last bullet of the review list above.
- **P1-05, the stream usage rule has an explicit opt-in.** The usage case requires a stream to carry exactly one usage event unless the provider's `ProviderUnderTest` sets `streamUsage: "optional"` (default `"required"`). The IBM adapter opts in, citing ADR-0007 (no usage chunk is observed and `stream_options` is not sent). What a stream does report is checked in both modes.
- **P1-05, the timeout case has a stream half.** A stalled stream must end with a retryable `TimeoutError` within a bounded wait. The scenario now holds two stalled replies, one per half. `requestTimeoutMs` for a stream maps to the idle limit (`IBM_GATEWAY_TIMEOUT_MS`), which answers the earlier note about idle and per-chunk timeouts.
- **The fake provider is unchanged.** It still declares streaming and passes every half.
- **P1-06 ([ADR-0010](0010-ibm-gateway-tool-calling-and-structured-output.md)), case 14 "streamed tool calls".** The spec has no case for tool calls that arrive as a stream, which is where an adapter reassembles partial JSON. The case requires `toolCalling` and `streaming`, and is skipped when `streaming` is false. It sends one request per half: a single streamed call, then two parallel streamed calls. It checks that the argument fragments add up to the scripted arguments, that each call completes exactly once and after its last fragment, that no call completes that the upstream did not send, and that the stream ends with one `done` with finish reason `tool_calls`. The parallel half runs only when `parallelToolCalls` is declared. When it is off, the case still passes and reports the skipped half (`parallel half skipped: provider does not declare the parallelToolCalls capability`). The suite now has **14 cases**: the 12 of spec 5.8, the refusal case (P1-04) and the streamed tool calls case.
- **P1-06, what the IBM adapter skips.** Only "image input" (`imageInput` is false, ADR-0010). Tool call continuation, multiple tool calls and structured output now run against the mock gateway, and the test asserts the skipped list is exactly `["image input"]` and that no passing case has a skipped half.
- **P1-07 ([ADR-0011](0011-provider-smoke-cli-and-live-tests.md)), a live half of the suite.** The suite is scripted, so the same `verify` cannot run against a real model. A case may now carry an optional `liveVerify` that asserts the same invariant as a property, and `LIVE_EXCLUDED_CASES` lists the five cases with no live check (image input, timeout, rate limit, malformed response, refusal of unsupported requests), each with a reason. A default-CI test requires every case to have exactly one of the two. The live run is opt-in (`ANTON_LIVE_TESTS=1`, `pnpm test:live`, see [docs/live-checks.md](../live-checks.md)) and has not been run against the real gateway.
