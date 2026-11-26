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
