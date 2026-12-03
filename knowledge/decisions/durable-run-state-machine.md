---
type: Decision
title: Durable run state machine and startup reconciliation (P3-01)
description: "Runs are persisted with a pure domain transition table (11 statuses, 33 legal edges), a distinct terminal status interrupted set by startup reconciliation and the orphan self-heal, a runs and run_transitions schema with one active run per conversation, and GET /api/v1/runs/:id."
tags: [runs, state-machine, p3-01, sqlite, reconciliation, recovery, interrupted, api]
generated: { by: agent/mcp, at: "2026-12-03T06:53:27Z" }
status: stable
---

Full record: docs/adr/0020-durable-run-state-machine-and-startup-reconciliation.md. Code: packages/domain/src/run.ts (statuses, RUN_TRANSITIONS, reasons, IllegalRunTransitionError), packages/domain/src/run-repository.ts (port), packages/database/migrations/0002_runs.sql and packages/database/src/chat/sqlite-run-repository.ts, packages/domain/src/testing/in-memory-run-repository.ts, packages/shared/src/api/responses.ts (runDtoSchema, runStatusSchema), apps/server/src/application (send-message, settle-run, run-tracker, reconcile-interrupted-runs).

## Decisions
- `interrupted` is a distinct terminal status (the 11th status, the 4th terminal one), not `failed` plus a code: RunErrorCode is a client contract and no event can be published after a crash. The reason lives in run_transitions.reason (server_restart, orphaned_active_run). No run.interrupted event exists.
- A pure transition table in domain with 33 legal edges, self-transitions illegal. Tool states are defined now and exercised from P3-04. continuing_model means the model is called again with tool results (tool loop: continuing_model to tool_policy_check). awaiting_approval is reconciled to interrupted until P5-03.
- Schema: runs (partial unique index allows one transient run per conversation, awaiting_approval included; usage as three nullable columns, allowed on any terminal status, both token counts or neither, cost only with tokens; a failed transition requires an error; finish_reason only with completed; message links must have the right role and conversation) and run_transitions (sequence from 1, from_status NULL only at 1, reason length-checked and not enumerated so a new reason needs no rebuild). Migration 0002 was edited in place before its first commit.
- runs joins ChatRepositories (no separate factory). ActiveRuns stays in apps/server as the in-process abort handle, slot and cap.
- Settle order: message compare-and-set, then run transition (retried once, error log if it still fails), then publish. Residual window: the message can be final while the run row stays non-terminal until the next send self-heals it or a restart reconciles it, as interrupted (withTransaction cannot nest).
- Self-heal: sendMessage, when create throws run_already_active and the run is not in ActiveRuns, marks it interrupted (orphaned_active_run) and retries once.
- Startup: runs.interruptUnfinished("server_restart") then messages.failInterruptedStreaming(), called by reconcileInterruptedRuns and KEPT as an orphan sweep. This amends the ADR-0013 and ADR-0015 wording that P3-01 replaces it. Graceful shutdown still yields cancelled. interrupted comes from startup reconciliation and the orphan self-heal, not only from a crash. After kill -9 the assistant message is failed with EMPTY text (streamed text lives only in memory).
- GET /api/v1/runs/:id returns RunDto: no prompts, bodies, provider or model ids, no transition list; unknown id answers 404 run_not_found. runDtoSchema enforces status coherence (completedAt iff terminal, error only for failed with the fixed text, finishReason only for completed).
- modelId is recorded only when main.ts builds the real gateway provider (config.gateway.model); injected and dev-fake providers record null. IBM_GATEWAY_MODEL length is validated at config load. No new dependencies.
- Rejected: failed plus a code, a class per state, one cross-repository transaction, run-first settle order, a separate RunRepositories factory, an enumerated reason CHECK, a run.interrupted event.

## Extension in P3-03 (ADR-0022)
- Startup reconciliation now runs three steps in this order: `toolExecutions.interruptRunning()` (every `tool_executions` row still `running` becomes `interrupted`), then `runs.interruptUnfinished("server_restart")`, then `messages.failInterruptedStreaming()`. Tool calls go first so no call stays `running` under a run that is already closed. `reconcileInterruptedRuns` returns and logs `{ interruptedToolExecutions, interruptedRuns, failedMessages }` (counts only).
- A running row after a crash means the tool's effects are unknown, so nothing is ever replayed.
- Rows of runs healed by the `orphaned_active_run` self-heal are not touched by that path and stay `running` until the next startup. Accepted.
- Retention deletion order is now tool_executions, run_transitions, runs, messages, conversations.

## Extension in P3-04 (ADR-0023)
- The loop exercises the tool states: per round model_running (or continuing_model) -> tool_policy_check (reason tool_calls_requested) -> tool_running (tools_started) -> continuing_model (tools_finished). No edge was added to the table (still 33). tool_policy_check is a pass-through until P5, where it can branch to awaiting_approval.
- Closed reason list gains tool_calls_requested, tools_started, tools_finished and limit_reached. A limit stop ends the run completed with reason limit_reached and finish reason stop (answer_complete is the other completed reason). The loop never writes a terminal state: settle does. See decisions/bounded-agent-loop.
- Crash windows added by the loop (mid-round, between rounds, mid-model-call) are covered by the existing startup reconciliation with no change. Rows of the in-flight round may be partial: a complete assistant row with tool calls can have fewer tool rows than calls.

## Known risks
- Single process: a second server process on the same SQLite file runs reconcile at start and marks the first process's live runs interrupted. No lock or pidfile exists. Run one server per database file. A lock is a later hardening item (for example P10-03).
- Retention: deleting conversations or messages must remove tool_executions, then run_transitions, then runs, then messages, then conversations (RESTRICT foreign keys). This belongs in the retention PRD.

## Known unverified
Nothing was run against a real killed process or the real gateway. The crash is simulated in automated tests by seeding rows and restarting the services. The manual check is pending (user) in docs/live-checks.md. The api-client getRun is deferred.

## Obligations for later PRDs
- P3-04 exercises the tool states and the loop transitions.
- P5-03 resumes awaiting_approval instead of interrupting it.
- P5-06 adds authorization for GET /api/v1/runs/:id.
- Retention PRD: delete run history before conversations.
- P10-03 (or similar hardening): single-server lock on the database file.

# Related Concepts
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): Makes the runs of this use case durable: run created first, settle order message CAS then run transition, ActiveRuns kept as the in-process handle.
- [Chat repositories contract (P2-02)](chat-repositories.md): Adds RunRepository to ChatRepositories and keeps failInterruptedStreaming as an orphan sweep; withTransaction cannot nest, which shapes the settle order.
- [Conversation HTTP API, access policy and dev fake model (P2-05)](conversation-http-api.md): Adds GET /api/v1/runs/:id (RunDto) and the run error mappings to the HTTP API.
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): RunErrorCode stays unchanged: interrupted is a status of the run record, and no run.interrupted event exists.
- [Tool execution pipeline](../architecture/tool-execution-pipeline.md): Defines the tool states (tool_policy_check, awaiting_approval, tool_running, continuing_model) that the pipeline and the loop exercise from P3-04.
- [Tool execution pipeline (P3-03)](tool-execution-pipeline.md): Adds tool_executions to startup reconciliation: running rows become interrupted and are never replayed.
