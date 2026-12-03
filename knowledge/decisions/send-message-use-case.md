---
type: Decision
title: Send-message use case and run lifecycle (P2-04)
description: "A synchronous sendMessage returns a runId after run.started is published, one run per conversation, exactly one terminal event per run, fixed safe errors, a total run deadline and startup recovery of orphaned streaming messages; closure factories in apps/server/src/application. Since P3-01 the run state is durable (see decisions/durable-run-state-machine)."
tags: [send-message, runs, p2-04, streaming, cancellation, security, limits, recovery]
generated: { by: agent/mcp, at: "2026-12-03T00:55:40Z" }
status: stable
---

Full record: docs/adr/0015-send-message-use-case-and-run-lifecycle.md. Code: apps/server/src/application (send-message, settle-run, run-tracker, run-stream, run-event-publisher, active-runs, history-window, validate-user-text, map-provider-error, normalize-usage, reconcile-interrupted-runs, create-chat-services), apps/server/src/lifecycle/create-services-closer.ts, wiring in apps/server/src/start-server.ts (called by main.ts and the dev entry). The P2 file recover-interrupted-messages was replaced by reconcile-interrupted-runs in P3-01. agent-runtime does not exist yet; P3-04 moves the model loop (consumeStream), while persistence, publishing and settling stay in the application layer.

P3-01 update (ADR-0020, decisions/durable-run-state-machine): runs are now durable. sendMessage creates the run first and drives it through the transition table; ActiveRuns remains only as the in-process abort handle, slot and cap; settle order is message CAS, run transition (retried once), publish; an orphaned active run is self-healed to interrupted and the create is retried once. Where this concept says "P3-01 replaces" something, read the ADR-0020 outcome below.

## Decisions
- Closure factories over injected dependencies, no Strategy or Command classes. Only ModelProvider, ModelRequest, ModelStreamEvent, ProviderError and ProviderErrorKind are imported from model-providers.
- `sendMessage({ conversationId, text })` is synchronous and returns `{ runId }`. Repositories and bus are synchronous, so the slot claim, rows and run.started are atomic. Order: shutting-down check, validate text, conversation exists and not archived, claim slot, user message, history, assistant placeholder (streaming), publish run.started, return, background run. If the bus refuses run.started the placeholder is failed and the send is rejected.
- SendMessageError codes with fixed messages: invalid_text, conversation_not_found, conversation_archived (rejected, unarchive exists), conversation_busy, capacity_exceeded, shutting_down.
- Limits: MAX_USER_TEXT_LENGTH 32,000, HISTORY_WINDOW_MESSAGES 40, HISTORY_MAX_CHARACTERS 200,000, MAX_CONCURRENT_RUNS 8 (below the bus cap of 50), MAX_RUN_DURATION_MS 11 minutes (just above the adapter's 10 minute stream cap).
- User text: trimmed, no controls except newline, CR and tab, no Cf except ZWNJ and ZWJ, no tag block, no lone surrogates; U+2028 and U+2029 allowed.
- History: user rows of any status, assistant rows complete and non-empty, starts with a user message, character cap from the newest backwards, newest always kept. Consecutive user messages are NOT merged. That the gateway accepts them is UNVERIFIED (live check in docs/live-checks.md).
- Stream: abort checked first and raced against iterator.next() so a provider that ignores abort cannot hang cancel or shutdown. Deltas are published, then accumulated. Surrogate carry across chunks. 100,000 cap gives finishReason length. Only stop and length complete a run; tool_calls and unknown finish reasons give failed malformed-response; tool-call events are ignored; an empty answer is malformed-response.
- Settle: exactly one terminal event, persist then publish. Completed publishes assistant.message then run.completed. Failed keeps partial text and publishes no assistant.message. Cancelled keeps partial text. An invalid_event refusal falls back to a fixed run.failed(internal); only a bus_closed terminal publish is merely logged. The slot is released after the terminal publish. Settle is idempotent. A deadline gives failed timeout (retryable). A cancel racing completion keeps completed.
- Errors: toRunError only through safeRunError, table keyed by ProviderErrorKind with compile-time exhaustiveness, unknown kinds give internal. Usage normalized (invalid counts 0, no usage 0 and 0).
- cancelRun returns cancel_requested or not_active (no enumeration). Shutdown order: HTTP close, chat shutdown (abort runs, await idle), bus close, database close, via createServicesCloser and createShutdownCloser.
- Startup recovery: reconcileInterruptedRuns (replaced the P2 recoverInterruptedMessages wrapper) runs runs.interruptUnfinished("server_restart") and then calls MessageRepository.failInterruptedStreaming() directly, once at startup before listen, with no change to content or updatedAt. failInterruptedStreaming is kept as an orphan sweep for streaming rows with no run (ADR-0020). After a kill the assistant message is failed with EMPTY text, because streamed text lives only in memory. The user message row stays when a later step throws (repositories have no delete).
- IdPrefix gained `run`. Logging: ids, kinds, codes, counts, durations only (describeError).
- Rejected: async sendMessage, Strategy and Command classes, a durable run table now (P3-01, since done), client-supplied run ids, merging consecutive user messages, a DB transaction around user message and placeholder (repositories do not nest).

## Obligations for later PRDs
- P2-05: FULFILLED (ADR-0016) except authorization. Done: explicit bodyLimit 256 KiB, strict Zod bodies, JSON content type (415 otherwise), SendMessageError and RepositoryError mapped to fixed responses in exhaustive tables, request.body never logged, services wired through startServer into buildApp, 503 model_unavailable when chat is undefined, GET-only SSE route. Authorizing the conversation and runId before cancel or stream is deferred to P5-06 because no identity exists; unknown ids answer alike. OPEN: idempotency key for sends, rate limiting (P5-06).
- P3-01: FULFILLED (ADR-0020) with one change. The runs table holds state and the provider and model per run; ActiveRuns stays only as the in-process abort handle, slot and cap; reconciliation (runs.interruptUnfinished) runs before failInterruptedStreaming, which is kept as an orphan sweep instead of being replaced.
- P3-04: tool_calls finish and tool-call events move into the loop.
- P3-05: the context builder replaces SYSTEM_PROMPT and the history window, with untrusted-content framing.

# Related Concepts
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): Fulfils the P2-04 obligations of the event contract: run.started before the runId, one terminal event, safe errors, run prefix.
- [Chat repositories contract (P2-02)](chat-repositories.md): Uses the repositories (compare-and-swap status transitions) and adds failInterruptedStreaming; rejects appends to archived conversations.
- [SQLite foundation on node:sqlite (P2-01)](sqlite-foundation.md): Wired in main.ts after the database starts; shutdown closes the database last.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P2-04 is done and recorded here; P2-05 is done; P3-01, P3-04 and P3-05 inherit the obligations.
- [Package boundaries and dependency rules](../architecture/package-boundaries.md): The use case lives in apps/server/src/application until agent-runtime exists (P3-04); it imports only provider contract types.
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md): No tools are offered in P2-04: tool_calls finishes fail and tool-call events are ignored until the loop and pipeline arrive in Phase 3.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): User text is validated strictly, provider errors become fixed messages, and prompts, answers and error text are never logged.
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): Exposes sendMessage and cancelRun over HTTP and fulfils the P2-05 obligations.
