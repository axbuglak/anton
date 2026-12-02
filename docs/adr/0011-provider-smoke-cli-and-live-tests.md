# ADR-0011: Provider smoke CLI and opt-in live tests

- Status: Accepted
- Date: 2026-12-02

## Context

P1-07 is the Phase 1 gate: prove that a real Claude Sonnet request works through the IBM gateway, repeatably, without secrets in CI. P1-04 to P1-06 built the adapter against a local mock gateway only. ADR-0008, ADR-0009 and ADR-0010 each ended with live checks that need the user's key: an echo tool round trip, the shape of streamed tool-call chunks (the fixtures are synthetic), tool history with no declared tools, a nested strict schema, `stream_options.include_usage`, a system-role message with a token cap, and whether aborting a stream stops billing.

**The real gateway has never been called by this work.** The CLI, the live tests and the probe extras are built and tested against mocks and scripted fakes. Running them is a step only the user can take (`docs/live-checks.md`). This ADR records design decisions, not gateway behavior.

Constraints: CI must need no network and no secrets, a live run must be small and countable, and a failing live run may be pasted into a ticket, so it must not carry model output or the key.

## Decision

### Structure

```mermaid
flowchart TD
  subgraph server["apps/server (composition root)"]
    Entry["cli/provider-ask.ts (entry, SIGINT, exit code)"] --> Run["run-provider-ask.ts"]
    Run --> Args["parse-ask-args.ts"]
    Run --> Fmt["format-ask-output.ts"]
    Run --> Cfg["loadConfig"]
    Run --> Fac["createModelProvider"]
  end
  subgraph pkg["packages/model-providers"]
    Cases["CONFORMANCE_CASES (scripted verify, optional liveVerify)"]
    Live["live-verifications.ts, live-only-checks.ts, live-assertions.ts"]
    Budget["BudgetedProvider and live-gateway.ts"]
    Test["ibm-gateway.live.test.ts"]
    Cases --> Live
    Test --> Cases
    Test --> Budget
  end
  Fac --> Adapter["IbmGatewayProvider"]
  Budget --> Adapter
  Extras["infrastructure/scripts/probe-gateway.mjs --extras"] -. "raw HTTP, bypasses the adapter" .-> Gateway[("IBM gateway")]
  Adapter --> Gateway
```

### (a) The smoke CLI lives in `apps/server`

- `pnpm provider:ask` (root script, forwarded to the `@anton/server` script `provider:ask`, which runs `tsx --env-file-if-exists=../../.env src/cli/provider-ask.ts`).
- The CLI is a thin consumer: `loadConfig` for settings, `createModelProvider` for the provider, one user message with `limits.maxOutputTokens`. It has no business logic. `apps/server` is the composition root and the only place allowed to wire concrete implementations, so the CLI belongs there.
- Files: `parse-ask-args.ts` (pure, `node:util` `parseArgs`, never throws on user input), `format-ask-output.ts` (pure formatting, masking, control stripping), `run-provider-ask.ts` (the use case: returns an exit code and never exits), `provider-ask.ts` (entry point only, untested because it only reads process globals).
- **Output contract.** stdout holds the answer and nothing else, so it can be piped. stderr holds provider id, model, finish reason, latency, time to first delta (streams), token counts, an optional cost, and errors. No URL, key, header or body is printed. An error prints the kind, the retryable flag and the adapter's fixed message, plus the class name only for an unknown error. A `cause` is never read.
- **Exit codes.** 0 success or `--help`. 1 provider failure, or a stream that ended with no terminal event (the contract promises one, so reaching the end without it is a failure). 2 usage error, invalid config or no provider selected. 130 cancelled. A `pnpm` wrapper reports any failing script as 1, so the exact code is visible only when the entry point is run directly.
- **`process.exitCode` instead of `process.exit`**, so piped output that is still being flushed is not cut. The one hard exit is the second Ctrl-C, which means "stop waiting".
- **Retries are forced to 0** in the smoke CLI (`{ ...gateway, maxRetries: 0 }`). A smoke test shows raw gateway behavior, and a retry would be a second billed request the user did not ask for. The server keeps its configured retries.
- **Terminal safety.** When stdout is a TTY, C0 and C1 control characters except newline and tab are stripped from the answer, so model text cannot drive the terminal (title, cursor or clipboard sequences). Piped output stays byte-exact. The stripping works one code point at a time, so an escape sequence split across stream deltas loses its ESC either way.
- **Key masking is best effort.** The key is replaced in every write to stdout and stderr, but a key split across two stream deltas is not caught. The adapter and the logger never put the key in any output, so the mask is a backstop, and buffering the stream to improve it would delay the first delta.

### (b) Live tests: one suite, property assertions

- **The shared conformance suite is scripted.** Its cases carry a scenario (the simulated upstream's replies) and an exact `verify`. A real model's wording, tool calls and usage cannot be scripted, so running the same `verify` live is impossible. The PRD line "live tests share the same conformance suite, so no duplicate assertions" is therefore met **for the invariants only**: each case that can run live carries an optional `liveVerify` that asserts the same invariant as a property (finish reason, shape, unique IDs, tokens above zero, calls naming an offered tool and fitting its schema), never an exact value. The invariants are written once per case, next to the scripted version, and the live run is driven by the same `CONFORMANCE_CASES` list and the same capability-based skip rule.
- **`LIVE_EXCLUDED_CASES`** lists the cases that have no live check, each with a reason: timeout (needs an upstream that stalls), rate limit (a live run must not provoke 429), malformed or truncated response (needs a broken body), refusal of unsupported requests (never reaches the network), and image input (the adapter declares `imageInput` false). A default-CI test (`live-conformance.test.ts`) requires every case to have exactly one of `liveVerify` or an exclusion with a non-empty reason, and the exact excluded set is asserted, so a new case cannot silently lack a live check.
- **Live-only checks** (`live-only-checks.ts`) have no scripted counterpart because they answer open items that only the real gateway can settle: nested strict schema, tool history with no declared tools, and system role with a token cap. The streamed tool call shape, another open item, is covered by the shared case "streamed tool calls". Tool history with no declared tools records either outcome (accepted, or rejected as an invalid request) instead of failing, so the report can update the ADR. A rejected nested schema is reported as the ADR-0010 open item.
- **The dry run proves only that the assertions are not vacuous.** `live-conformance.test.ts` runs every live check in default CI against a `FakeProvider` scripted with a plausible answer, and runs negative cases (empty answer, wrong tool name, duplicate call IDs, non-JSON structured answer, zero tokens, a stream ending in `done` instead of `CancelledError`, a gateway that accepts the fake key). This shows the assertions can fail and can pass. It says nothing about whether the adapter or the real gateway behaves correctly.
- **A streamed tool-call failure points at the fixture.** The streamed fixtures are synthetic (ADR-0010), so a `MalformedResponseError` on that live check is reported as "synthetic streamed fixture may be wrong" with a pointer to `docs/live-checks.md`.
- **Failures carry lengths, counts and kinds only.** `live-assertions.ts` throws fixed texts and does not use `expect(...)`, because a runner prints the received value of a failed matcher. A canary test checks that model text, tool call IDs and arguments never reach a failure message or its `inspect` output.

### (c) Gating and budget

- **Gating.** `*.live.test.ts` files are excluded from `vitest.config.ts` (the default `pnpm test`). `pnpm test:live` runs `vitest.live.config.ts`, which includes only those files, runs files one at a time, and loads `.env` without overriding variables already set. The test file skips itself unless `ANTON_LIVE_TESTS` is exactly `"1"`.
- **Flag parsing** (`infrastructure/scripts/live-flag.mjs`, plain `.mjs` so the unit test run shares it): `"1"` runs, unset, empty and `"0"` skip and print `live tests NOT run (set ANTON_LIVE_TESTS=1)`, and any other value throws at config load. A requested run never skips silently: with the flag set, a missing or invalid variable fails the run once, naming the variables and never a value.
- **Budget** (`BudgetedProvider`, a Decorator, plus `live-gateway.ts`): at most 20 requests per run, refused before sending, at most 200 output tokens per request (larger or missing limits are clamped), retries 0, request timeout capped at 60 s (default 30 s), stream total limit 60 s. The provider built with a fake key shares the same budget. At the end the run prints counts only: requests, tokens, and reported cost with the number of answers that carried one.
- **No default host** in the live config: `IBM_GATEWAY_BASE_URL`, `IBM_GATEWAY_API_KEY` and `IBM_GATEWAY_MODEL` are all required, so a live run reaches only a host the user named.
- **One URL rule.** The "https unless loopback" rule moved into `findBaseUrlProblem` in the adapter config (`plainHttpOffLoopback`). `loadConfig`, the live config and the provider constructor all use it. Before, `loadConfig` had its own copy, which could drift.

### (d) Probe extras: raw capture

- `probe-gateway.mjs --extras` (after the normal probe) and `--extras-only` (needs a model) send at most 12 tiny requests with `max_tokens` 200: a streamed tool call with the dotted name and with the encoded name, `stream_options.include_usage`, tool history with no declared tools, a nested strict schema, and a stream aborted by the client after the first chunk.
- **Why not the adapter.** The adapter converts a surprise into a `MalformedResponseError` and hides the bytes. To learn what the gateway really sends, the raw status, safe headers and every SSE data line must be kept, so the extras use plain HTTP and reuse the probe's recorder, redactor and request budget.
- **Hygiene.** The summary prints the base URL origin only. A base URL with userinfo, a query or a fragment is rejected with a fixed message. Stored request URLs keep origin and path only. Every gateway string in the summary is quoted as one line of inline code (no newlines, no backticks, no markdown structure) and the final text is stripped of terminal control characters. Gateway text is data and is never followed as an instruction. The key (raw, URL-encoded, base64 and base64url) is searched for in every output file, and the scan also runs when a check throws, so a failure cannot leave a leaked file unnoticed (`KeyLeakError`). The redactor stays a safety net and the scan is independent of it.
- **Not observable.** Whether aborting a stream stops upstream billing cannot be seen by a script. The summary says so and `docs/live-checks.md` describes a manual check.
- Samples reach `packages/model-providers/src/adapters/ibm-gateway/fixtures/` only after a human review.

## Alternatives

- **The CLI in `infrastructure/scripts` as plain `.mjs`.** Rejected: it could not import the TypeScript config loader and provider factory, so it would have to duplicate them, and the point of the smoke test is to exercise the same path the server uses.
- **Run the scripted conformance suite against the real gateway.** Rejected: the scenarios and exact `verify` functions assume replies the gateway cannot be told to produce, and exact text cannot be asserted from a real model.
- **A separate live suite with its own assertions.** Rejected as the main design: invariants would be written twice and drift. The shared case list plus `liveVerify` keeps one list of cases and one skip rule. The live-only checks are the part with no scripted counterpart.
- **A subpath export of the testing helpers** so the live test could live in `apps/server`. Rejected: it would put Vitest-dependent code in the package's public surface and break the import rules (ADR-0006 keeps the suite unexported). The live test lives next to the adapter and imports the suite by relative path.
- **Tolerate `ANTON_LIVE_TESTS=true`.** Rejected: a typo would end in a green run with every test skipped. It fails at config load instead.
- **Retries on in the smoke CLI.** Rejected: hides the raw behavior and bills twice.
- **Buffer stream output to mask a key split across deltas.** Rejected: it delays the stream, and the key never reaches the output anyway.

## Consequences

- Default `pnpm test` needs no network and no secret: the live file is excluded, and `pnpm test:live` without the flag skips (17 tests reported skipped when last run). The live code is still typechecked and dry-run against a fake provider in default CI.
- The adapter, the CLI and the probe extras remain **mock-verified only**. Nothing in Phase 1 is live-verified beyond what ADR-0007 recorded from the P1-03 probe.
- The Phase 1 gate (PRD acceptance criteria) is **not passed**. It needs the user's live run (`docs/live-checks.md`). Phase 2 can start on the fake provider in the meantime.

### Follow-ups, conditional on the live results

- If `include_usage` is accepted: send it, and set the conformance `streamUsage` opt-in back to `"required"` (ADR-0010 f).
- If the streamed tool-call shape differs from the synthetic one: fix the stream mapper and the synthetic fixtures, then capture real fixtures after review.
- Reviewed, sanitized extras samples become fixtures.
- If a nested strict schema or tool history without tools is rejected: record it and adjust the adapter or the runtime accordingly.

### Unobserved, stays open

- The 429 and 5xx shapes and the `Retry-After` format (a live run must not provoke them).
- Whether aborting a stream stops upstream billing.
- A key split across stream deltas is not masked by the CLI.
- A flagged invalid tool call in the canonical contract (P3), image input (a later PRD), the total deadline across retries.
