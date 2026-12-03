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
- [ ] Implement the builder, the estimator, the framing helper and the redaction hook.
- [ ] Tests: budget truncation keeps the newest messages and intact tool pairs, framing escapes delimiter injection, redaction masks key-like strings, the system prompt is always first.

## Acceptance criteria
- Output never exceeds the budget (within the estimator margin).
- Injected text such as "ignore previous instructions" stays inside a labelled data block (tested structurally).
- Secrets matching configured patterns never appear in the request.

## Verification
Unit tests; log (redacted) context size per run and check it manually.

Spec refs: §6.7, §7.4, §9.6, §5.9.

## Inherited from P3-04 ([ADR-0023](../../adr/0023-bounded-agent-loop.md))
- `buildHistory` leaves tool exchanges out entirely today (an assistant row with tool calls and its tool rows). Re-include them as atomic units, and only when every call of the round has its result row: after a cancel, a limit or a crash a stored round can have fewer tool rows than calls, and a half exchange is rejected by providers.
- `HISTORY_WINDOW_MESSAGES` (40) counts raw stored rows before filtering, so tool runs use up the window while their rows are dropped and the effective context shrinks. Count after filtering, or move to the token budget above.
- A tool row holds the framed untrusted result (ADR-0022). Keep the frame when it is sent again, and apply the redaction hook to it as to any other outgoing content.
- An assistant row with tool calls and no text is sent to the gateway as `content: null` (unverified, see the P3-04 table in `docs/live-checks.md`).
