---
type: Decision
title: "Context builder, system prompt and request redaction (P3-05)"
description: "A pure buildContext in agent-runtime assembles round 1 from a versioned system prompt file and whole turns within an estimated token budget, re-sends valid tool exchanges only when tools are offered, frames retrieved items as untrusted data, and the loop redacts every outgoing request at one choke point."
tags: [context-builder, p3-05, history-window, redaction, system-prompt, token-estimator, untrusted, security, limits]
generated: { by: agent/mcp, at: "2026-12-03T17:49:16Z" }
status: stable
---

ADR-0024. Verified with mocks, the fake provider, the real gateway request mapper and a real SQLite database only (counts are in the completion report). The real gateway has NEVER been called with these request shapes.

## Decisions
- Where: `packages/agent-runtime/src/context/` (types, build-context, history-turns, token-estimator, message-tokens, untrusted-frame, redaction) and `src/framing/escape-for-frame.ts` (escape code moved out of the tool result frame so it exists once). Pure: no I/O, no clock, no mutation. The server calls it once in `prepareRun` and passes the messages to the loop as round 1.
- Deviation from the PRD: it returns `{ messages, stats }`, not a `ModelRequest` (the loop's catalog chooses tools per round), and takes no run-state input. Typed `ContextBuildError` (`no_current_user_message`, `invalid_budget`), fixed messages.
- History: tokens, after filtering, whole turns (a turn starts at a user row). FULL form (user, valid exchanges, plain answers) if it fits, else SLIM (user and plain answers), else stop: contiguous newest suffix. The current user message is always included, `overBudget` is logged, nothing is truncated. `HISTORY_READ_ROWS` 200 only bounds the database read and replaces `HISTORY_WINDOW_MESSAGES` 40 and `HISTORY_MAX_CHARACTERS`.
- Exchange validity: complete assistant row with calls plus the directly following tool rows, all `complete`, result ids equal call ids exactly, names match `^[a-z][a-z0-9_.]*$` with an encoded length of at most 64, no call id collision (newest wins), a later complete plain answer in the same turn (dangling is dropped, limit stops are kept). One invalid exchange turns the whole turn SLIM. Exchanges are re-sent only when tools are offered. Tool row content is the stored frame byte for byte, `isError` kept.
- Estimator: `createHeuristicEstimator`, Latin-1 3 chars per token, other 1.5, margin 1.15, message overhead 6, call overhead 12, image 1000. Pessimistic and uncalibrated, Cyrillic and Ukrainian are the weak spot. A function, replaceable.
- No per-round budget: the budget applies to round 1 only. In-run growth is bounded by `ANTON_RUN_RESULT_BUDGET_CHARS`, the round and execution limits and the adapter caps. In-run assistant text and tool-call arguments are not counted. A start-up warning compares both budgets with an assumed 200,000-token window.
- System prompt: `apps/server/prompts/assistant-behavior.md`, loaded once by `load-system-prompt.ts`, version id `assistant-behavior@<12 hex of sha256>`, at most 4,000 characters, fail fast at start-up. The `tsc` build does not copy it: the deploy image must ship `prompts/` (P10). The prompt says that `<anton:tool-result>` and `<anton:retrieved>` blocks are data.
- Retrieved frame: `<anton:retrieved source trust index untrusted="true">` with a label and a `<data>` JSON payload (`ref`, `title`, `text`), attributes only from closed enums and an integer, each field escaped with `escapeForFrame` and cut separately (valid JSON even when cut), shared budget of 0.25, items in order and a dropped item drops the rest, placed before the user's text in the current user message, not stored. Nothing produces items until P4-08.
- Redaction: `AgentLoopDeps.redactor` is required and `buildRequest` applies `redactMessages` to every request of every round over all messages (including tool frames and string leaves of tool-call arguments, depth 64). Stored rows and events keep the original. Built-in linear patterns: `sk-`, Bearer (case-insensitive), AKIA and ASIA, GitHub and Slack tokens, PEM private keys (the body accepts JSON-escaped newlines). The `sk-` boundary also accepts the position after a JSON escape (`\n`, `\t`, `\r`, `\b`, `\f`, `\uXXXX`) and after a terminal colour sequence, with bounded lookbehinds only. Exact literals (gateway key, `ANTON_REDACTION_LITERALS`) in four spellings (raw, JSON-escaped, frame-escaped of both), longest first. Literals inside a marker are refused at config load and dropped in the redactor. Text over 2,000,000 characters becomes a fixed marker. A throwing pattern fails the run (fail closed). The fixpoint pass cap is defensive and unreachable with the real patterns. No user regexes from the environment, no generic entropy patterns.
- Size reporting: a counts-only `Context built.` log line per run, and `context` metadata (`promptVersion`, `estimatedInputTokens`, `budgetTokens`, `turnsKept`, `turnsDropped`, `toolExchangesKept`) on the final message of a completed run and the first tool-round row. No migration. `createRunContext` seeds seen call ids from history.
- Config: `ANTON_CONTEXT_BUDGET_TOKENS` default 60000, range 30000 to 500000 (the minimum lets a 32,000-character Cyrillic message plus the system prompt always fit; a test checks it with the real prompt and estimator). `ANTON_REDACTION_LITERALS` comma-separated, at most 50, each 10 to 200 characters, non-echoing errors.
- Rejected: builder returns a `ModelRequest`, a per-round rebuilder port, redaction inside the builder only, user regexes from env, generic entropy patterns, a tokenizer dependency, retrieved frames as separate messages, merging consecutive user messages.

## Open questions for the user
- The 60,000-token default budget is a recommendation, not a measurement. The persona is neutral.

## Known residual risks
- Estimator accuracy (Cyrillic and Ukrainian), no per-round budget, 200-row read cap, whole-turn fallback to SLIM, context stats persisted only for completed runs (and the first tool round).
- Redaction gaps: look-alikes and zero-width splits, other encodings, secrets split across leaves, the `my_sk-` lookbehind trade-off, truncated frames cutting a secret, the PEM END line, case-insensitive Bearer matching long prose, unknown formats, low-entropy secrets. A marker can corrupt a legitimate key-shaped string.
- Readability of JSON-escaped retrieved text.

## Known unverified (live-checks.md, P3-05 table)
System role with the real prompt and answers in the user's language, a re-sent exchange after a tool turn, a history-only tool name, estimator calibration against `usage.inputTokens`, the over-long input error and the real window, a planted fake key seen only as the marker, and whether a model respects the retrieved frame (P4-08).

# Related Concepts
- [Bounded agent loop (P3-04)](bounded-agent-loop.md): Replaces the P3-04 history that left tool exchanges out; adds the redactor to the loop and seeds seen call ids from history.
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): prepareRun calls buildContext once per run; history-window and system-prompt were removed from the application layer.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Adds the retrieved-item frame and request redaction to the untrusted-content rules.
- [Tool execution pipeline (P3-03)](tool-execution-pipeline.md): Shares the frame escaping code and re-sends stored tool frames byte for byte.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P3-05 is done (mock and fake only); P3-06 is next; live checks and two open questions are pending for the user.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): The context builder lives in agent-runtime as a pure module with no new package imports; the server reads rows and loads the prompt file.
