# P1-07 — Smoke CLI and opt-in live tests

**Phase:** 1 · **Depends on:** P1-04 (P1-05/06 for the full set) · **Size:** S

## Goal
Prove the first real Claude Sonnet request works through the gateway, repeatably, without putting secrets in CI.

## Scope
- `pnpm provider:ask "<prompt>"`: a small CLI that loads config, builds the configured provider, sends a prompt, and prints the answer, usage and latency. `--stream` prints deltas.
- Live conformance run gated by `ANTON_LIVE_TESTS=1`; skipped by default.
- Doc section: how to run the live checks safely.

## Out of scope
Any HTTP route. Persistence.

## Design
- The CLI is a thin consumer of the factory from P1-04, with no business logic.
- Live tests share the same conformance suite, so no duplicate assertions.

## Result
Tooling built and tested against local mocks and scripted fakes. Decisions are in [ADR-0011](../../adr/0011-provider-smoke-cli-and-live-tests.md), and the safe run order with an empty results table is in [live-checks.md](../../live-checks.md). **The real gateway has never been called by this work. The Phase 1 gate is not passed**: it needs the user's live run.

What exists:
- `pnpm provider:ask [--stream] [--max-output-tokens <n>] "<prompt>"` in `apps/server/src/cli`, on top of `loadConfig` and `createModelProvider`, with retries forced to 0. Answer on stdout, summary and errors on stderr. Exit codes 0, 1, 2 and 130.
- `ANTON_LIVE_TESTS=1 pnpm test:live` (`vitest.live.config.ts`): the live half of the conformance suite (`liveVerify` per case, `LIVE_EXCLUDED_CASES` for five cases) plus three live-only checks, with a budget of 20 requests, 200 output tokens per request, no retries and timeouts capped at 60 s.
- `probe-gateway.mjs --extras` and `--extras-only`: raw wire samples for the streamed tool call, `include_usage`, tool history without tools, a nested strict schema and a client abort.

Deviations, all recorded in the ADR:
- **"Live tests share the same conformance suite, no duplicate assertions"** is met for the invariants only. The shared suite is scripted and cannot run against a real model, so each case has an optional `liveVerify` that asserts the same invariant as a property. Live-only checks have no scripted counterpart.
- **The dry run against `FakeProvider`** proves only that the live assertions can pass and can fail. It is not evidence about the adapter or the gateway.
- **The CLI forces zero retries.** The server keeps its configured retries.
- **Key masking in the CLI is best effort** (a key split across stream deltas is not caught).
- **The extras bypass the adapter on purpose**, because the adapter hides the bytes of a surprise.
- **The "https unless loopback" rule** moved into the adapter's `findBaseUrlProblem`, shared by `loadConfig`, the live config and the provider constructor.

## Tasks
- [x] Implement the CLI with the P0-02 config loader. Verified by `apps/server/src/cli/parse-ask-args.test.ts`, `format-ask-output.test.ts`, `run-provider-ask.test.ts` and `run-provider-ask.incomplete-stream.test.ts` (the CLI is driven through `loadConfig` and the real factory against an injected fake HTTP client, so no network is used). `provider-ask.ts` is the entry point and has no test.
- [x] Gate live tests by env flag and exclude them from default CI. Verified by: `vitest.config.ts` excludes `**/*.live.test.ts` and `pnpm vitest list --filesOnly` lists no `.live.test.ts` file; `pnpm test:live` without the flag prints `live tests NOT run (set ANTON_LIVE_TESTS=1)` and skips the file (1 file, 17 tests skipped); `infrastructure/scripts/live-flag.test.mjs` covers the flag rule; `ibm-gateway/testing/live-gateway.test.ts` and `budgeted-provider.test.ts` cover the config and the budget; `packages/model-providers/src/testing/live-conformance.test.ts` covers case coverage and the dry run of every live check.
- [x] Document the manual checklist. Written in [live-checks.md](../../live-checks.md) (preconditions, commands, budget, review checklist, results table). Documented, not run.
- [x] Update README and phase notes. README commands table and status line, `CLAUDE.md` status, `docs/05_MODEL_PROVIDER_LAYER.md` section 5.5.2.3, ADR index and amendments of ADR-0006, 0009 and 0010.

## Acceptance criteria (phase 1 gate)
- [ ] A real Sonnet request succeeds through the gateway. **Not done: needs the user's run** of `pnpm provider:ask` with the real key (see live-checks.md).
- [ ] Streaming works, or its absence is recorded in the ADR. **Not done live.** Streaming is verified against the mock gateway only (ADR-0009). `pnpm provider:ask --stream` and the live streaming checks are ready and have not been run.
- [ ] Errors and usage are normalized. **Mock-verified only.** The error mapping and `generate` usage are tested against mocks and fixtures. Stream usage is open: the adapter does not send `include_usage`, and the live probe of it has not been run (ADR-0010 f).
- [x] Default `pnpm test` needs no network or secrets. Verified: `vitest.config.ts` excludes `**/*.live.test.ts`, the list of test files from `pnpm vitest list --filesOnly` has no live file, and every default test uses mocks, fakes or injected HTTP clients. `pnpm test:live` without the flag makes no request.
- [x] `grep` shows no vendor SDK imports in `agent-runtime`, `domain` or `contracts`. Verified by `pnpm lint` (the `no-restricted-imports` rule `VENDOR_SDK_FREE_FILES` in `eslint.config.js` covers `packages/domain`, `packages/agent-runtime` and `packages/model-providers/src/contracts`; lint passed with no output) and by the manual grep below. `packages/agent-runtime` does not exist yet, so the rule is vacuous there until Phase 3.

Manual grep (prints nothing when the rule holds):

```bash
grep -rnE "from \"(openai|@anthropic-ai|@aws-sdk|@azure|langchain|@langchain|@ai-sdk|ai)[\"/]" packages/domain packages/model-providers/src/contracts
```

## Verification
- [ ] Run the CLI with the real key once; confirm the output, and confirm no key appears in logs. **Not done: the real gateway was not called.** Steps are in [live-checks.md](../../live-checks.md).

Spec refs: §5.8, §15 Phase 1, §16.7.
