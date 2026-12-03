# P3-05 — Context builder

**Phase:** 3 · **Depends on:** P3-04 · **Size:** M

## Goal
One module that assembles the provider request from labelled, size-aware pieces, so context rules live in one place.

## Scope
- `buildContext(input)` returns a canonical `ModelRequest`. Inputs: system instructions, conversation history, retrieved items (empty until P4-08), selected tool definitions, current run state.
- System prompt kept in a versioned template file (`assistant-behavior.md`), with no secrets.
- History policy: keep the most recent messages within a token budget. Estimate tokens with a simple, replaceable heuristic. Keep tool call/result pairs together, never split.
- Untrusted content framing: retrieved or tool-derived text is wrapped in clearly delimited, labelled blocks (source, trust level). The system prompt states that such blocks are data, not instructions.
- Report approximate context size in the run metadata.
- Redaction hook applied to outgoing content (configurable patterns, e.g. API-key shapes).

## Out of scope
Summarization of old history (later, measured). Retrieval (P4-08).

## Design
- Pure function with injected `TokenEstimator`. Easy to unit test.
- Trust labels follow spec §7.4. They help the model, but the enforcement stays in policy.

## Tasks
- [x] Implement the builder, the estimator, the framing helper and the redaction hook. (`packages/agent-runtime/src/context/`, `framing/escape-for-frame.ts`, redaction applied in `loop/model-call.ts`, ADR-0024)
- [x] System prompt as a versioned file with a content-hash version id. (`apps/server/prompts/assistant-behavior.md`, `load-system-prompt.ts`)
- [x] Tests: budget truncation keeps the newest messages and intact tool pairs, framing escapes delimiter injection, redaction masks key-like strings, the system prompt is always first. (unit, property with fixed seeds, ReDoS timing and server integration tests on a real SQLite database; see the completion report for counts)
- [x] Report approximate context size per run. (one counts-only log line, and `context` metadata on the final message of a completed run and on the first tool-round row)
- [ ] Opt-in live checks with the real gateway (your run: `docs/live-checks.md`, P3-05 table).

## Acceptance criteria
- [x] Output never exceeds the budget (within the estimator margin). (property test over generated histories: the builder's own estimate is at most the budget unless the current message alone is over it; the estimate is a heuristic, so the real token count is unverified until the calibration check)
- [x] Injected text such as "ignore previous instructions" stays inside a labelled data block (tested structurally). (injection corpus on `frameRetrievedItems`; stored tool rows pass through the builder byte for byte)
- [x] Secrets matching the built-in shapes or configured literals never appear in the request. (redaction corpus, a planted fake key checked against the recorded provider requests of a real-SQLite run, and the loop test that redacts on round 2 and later)
- [ ] A real gateway accepts the request shapes the builder sends (system role with the real prompt, a re-sent tool exchange, history-only tool names) and the model answers in the user's language. Not verified: the gateway was never called.

## Verification
Unit tests; log (redacted) context size per run and check it manually. The manual check is the P3-05 table in [live-checks.md](../../live-checks.md).

Spec refs: §6.7, §7.4, §9.6, §5.9.

## Inherited from P3-04 ([ADR-0023](../../adr/0023-bounded-agent-loop.md))
- `buildHistory` leaves tool exchanges out entirely today (an assistant row with tool calls and its tool rows). Re-include them as atomic units, and only when every call of the round has its result row: after a cancel, a limit or a crash a stored round can have fewer tool rows than calls, and a half exchange is rejected by providers.
- `HISTORY_WINDOW_MESSAGES` (40) counts raw stored rows before filtering, so tool runs use up the window while their rows are dropped and the effective context shrinks. Count after filtering, or move to the token budget above.
- A tool row holds the framed untrusted result (ADR-0022). Keep the frame when it is sent again, and apply the redaction hook to it as to any other outgoing content.
- An assistant row with tool calls and no text is sent to the gateway as `content: null` (unverified, see the P3-04 table in `docs/live-checks.md`).

## Completion notes

Done on 2026-12-03 for everything that does not need the real gateway: unit and property tests, ReDoS timing tests, an integration test on a real SQLite database (an exchange is re-sent when tools are offered and dropped when not, a planted fake key never reaches the provider requests, the log line and metadata hold counts only), and a check that the real gateway request mapper accepts a request with a prior exchange. Test counts and command output are in the completion report. The real gateway was never called, so the request shapes are unobserved. The checks that need it are in the P3-05 table of [live-checks.md](../../live-checks.md). Decisions and details: [ADR-0024](../../adr/0024-context-builder.md).

Deviations from the PRD wording:
- `buildContext` returns messages and counts-only stats, not a `ModelRequest`: the loop's catalog chooses the tools of each round, and the builder gets the offered definitions only to price them and to decide whether tool exchanges are re-sent.
- There is no "current run state" input (YAGNI). The in-run exchange is held by the loop's message list.
- The budget is applied once, to round 1, not per round. In-run growth is bounded by the run result budget and the round and execution limits. In-run assistant text and tool-call arguments are not counted against the run result budget. A start-up warning compares the two budgets with an assumed 200,000-token window.
- Redaction is applied by the loop (one choke point over every round), not inside the builder. The builder stays unredacted by design.
- `HISTORY_WINDOW_MESSAGES` and `HISTORY_MAX_CHARACTERS` are gone. `HISTORY_READ_ROWS` (200) only bounds the database read.

What later PRDs inherit:
- P3-06 (tool discovery): the offered tool definitions are priced as part of the fixed cost, so choosing fewer tools frees budget. `toToolDefinitions` is the one mapping from the catalog's offered tools to definitions.
- P4-08 (retrieval): pass `RetrievedItem`s to `buildContext`. The frame, the one-quarter budget share, the order rule and the injection corpus exist. Add a live check that a real model respects the label, and keep items out of any stored row.
- P10 (deployment): ship `apps/server/prompts/` next to `dist/`. The `tsc` build does not copy it, and start-up fails fast without it.
- Calibration: after the live run, set the estimator constants and the `ANTON_CONTEXT_BUDGET_TOKENS` default from `usage.inputTokens` and the model's real window.

Not done (user): the live checks above. Open questions for the user: the 60,000-token default budget and the neutral persona of the system prompt (ADR-0024).
