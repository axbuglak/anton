---
type: Decision
title: Provider smoke CLI and opt-in live tests (P1-07)
description: "The smoke CLI lives in apps/server with retries forced to 0, live tests reuse the conformance case list through property-only liveVerify checks under a 20-request budget, and none of it has been run against the real gateway."
tags: [gateway, p1-07, live-tests, cli, testing, security, phase-1-gate]
generated: { by: agent/mcp, at: "2026-12-02T03:03:32Z" }
status: stable
---

Decided 2026-12-02 in `docs/adr/0011-provider-smoke-cli-and-live-tests.md`. Run guide: `docs/live-checks.md`. The real gateway has NEVER been called by this work. The CLI, the live tests and the probe extras are tested against mocks and scripted fakes only. The Phase 1 gate is NOT passed: it needs the user's live run.

## Decisions
- CLI: `pnpm provider:ask [--stream] [--max-output-tokens n] "<prompt>"` lives in `apps/server/src/cli` (composition root), reuses `loadConfig` and `createModelProvider`, and forces `maxRetries` to 0. stdout holds only the answer, stderr holds provider, model, finish reason, latency, tokens and cost. Exit codes 0, 1 (provider failure or stream with no terminal event), 2 (usage or config), 130 (cancelled). It sets `process.exitCode` and never calls `process.exit` except on a second Ctrl-C. On a TTY it strips control characters from the answer. Key masking is best effort (a key split across stream deltas is not caught).
- Live tests: the shared conformance suite is SCRIPTED, so "no duplicate assertions" holds for invariants only. Cases that can run live carry an optional `liveVerify` that asserts properties, never exact values. `LIVE_EXCLUDED_CASES` lists five cases without one (timeout, rate limit, malformed response, refusal of unsupported requests, image input), and a default-CI test requires every case to have exactly one of the two. Live-only checks: nested strict schema, tool history with no declared tools, system role with a token cap.
- The dry run against `FakeProvider` in default CI proves only that the live assertions are not vacuous, not that the adapter or gateway is correct.
- Gating: `*.live.test.ts` is excluded from `vitest.config.ts`, `pnpm test:live` uses `vitest.live.config.ts`, flag `ANTON_LIVE_TESTS`: "1" runs, unset or empty or "0" skips with a notice, any other value throws at config load. A requested run never skips silently.
- Budget (`BudgetedProvider`): at most 20 requests, 200 output tokens per request, retries 0, timeouts capped at 60 s, stream total 60 s, counts-only summary. No default host.
- Live failures carry lengths, counts and kinds only, never model output.
- One shared https-or-loopback base URL rule in `findBaseUrlProblem` for `loadConfig`, the live config and the provider constructor.
- Probe `--extras` and `--extras-only` capture raw wire samples (at most 12 requests) because the adapter hides the bytes of a surprise. Origin-only printing, userinfo, query and fragment rejected, terminal-control and markdown-injection stripping, key scan also on failure.

## Alternatives rejected
CLI as plain `.mjs` in infrastructure/scripts (cannot import TS config and factory), running the scripted suite live, a subpath export of the testing helpers (import-rule reasons), tolerating `ANTON_LIVE_TESTS=true`, retries on in the CLI.

## Open, conditional on the user's live results
If `include_usage` is accepted, send it and set `streamUsage` back to required. If the streamed tool-call shape differs, fix the stream mapper and synthetic fixtures, then capture real fixtures after review. Unobserved: 429 and 5xx shapes, Retry-After format, upstream billing on abort.

# Related Concepts
- [IBM gateway adapter: tool calling and structured output (P1-06)](gateway-adapter-tool-calling.md): Provides the tooling for the live checks that P1-06 left open
- [IBM gateway adapter: streaming and cancellation (P1-05)](gateway-adapter-streaming.md): Provides the tooling for the live streaming and abort checks that P1-05 left open
- [Provider-agnostic model layer](provider-agnostic-models.md): Adds a live half to the shared conformance suite
- [IBM gateway (first model route)](../facts/ibm-gateway.md): Targets the unverified gateway facts, not run yet
- [Testing strategy](../requirements/testing-strategy.md): Implements the opt-in real gateway test rule
- [PRD roadmap and open items](../plan/prd-roadmap.md): P1-07 tooling is done, the Phase 1 gate waits for the user's live run
