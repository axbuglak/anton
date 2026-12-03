# ADR-0020: Durable run state machine and startup reconciliation

- Status: Accepted
- Date: 2026-12-03

## Context

Until P3-01 a run lived only in memory. `ActiveRuns` held the abort handle and the one-run-per-conversation slot, the assistant message status (`streaming`, `complete`, `failed`, `cancelled`) was the only persisted trace, and a restart marked orphaned `streaming` rows `failed` ([ADR-0015](0015-send-message-use-case-and-run-lifecycle.md), [ADR-0013](0013-chat-repositories.md)). A client could not ask the server what happened to a run after a restart, and nothing recorded when a run changed state. Spec section 6.4 requires explicit, validated, persisted transitions and reconciliation of runs left in transient states. P3-04 (the bounded agent loop) will add tool states, so the state model must exist before the loop does.

Constraints from earlier decisions:

- `RunErrorCode` is part of the client contract ([ADR-0014](0014-event-contract-and-sse-transport.md)): `run.failed` carries it, and the web client maps each code to a fixed text. A new code is a breaking change for every client.
- After a crash no event can be published, so a run that died with the process has no honest terminal event.
- The repositories are synchronous and `withTransaction` cannot nest ([ADR-0013](0013-chat-repositories.md)). A transaction wraps one repository operation, not a use case.
- Stored text is personal data. Audit-like rows hold ids, enums and timestamps only. Error messages and API bodies carry no prompts, bodies or provider text.
- No new dependency.

## Decision

### Statuses and the transition table

Eleven statuses (`interrupted` is the 11th). Seven are transient (`received`, `context_building`, `model_running`, `tool_policy_check`, `awaiting_approval`, `tool_running`, `continuing_model`) and four are terminal (`completed`, `failed`, `cancelled`, `interrupted`).

`interrupted` is a distinct terminal status, not `failed` with a code. It means the run did not finish and no process is driving it. Reasons: adding an error code changes the client contract, and no `run.failed` event can be published for a crash anyway, so there is nothing to attach a code to. The reason for an interruption is stored in `run_transitions.reason` (`server_restart`, `orphaned_active_run`), which is internal history and not part of any event.

The table is a pure `Record<RunStatus, readonly RunStatus[]>` in `packages/domain/src/run.ts` (`RUN_TRANSITIONS`). It has 33 legal edges. Self-transitions are illegal. `assertRunTransition` throws `IllegalRunTransitionError` (a `RepositoryError` with code `illegal_run_transition`, carrying only the two enum values).

```mermaid
stateDiagram-v2
  [*] --> received
  received --> context_building
  context_building --> model_running
  model_running --> tool_policy_check
  model_running --> completed
  tool_policy_check --> awaiting_approval
  tool_policy_check --> tool_running
  tool_policy_check --> continuing_model
  awaiting_approval --> tool_running
  awaiting_approval --> continuing_model
  tool_running --> continuing_model
  continuing_model --> tool_policy_check
  continuing_model --> completed
  completed --> [*]
  failed --> [*]
  cancelled --> [*]
  interrupted --> [*]
```

Every transient status also has an edge to `failed`, `cancelled` and `interrupted`. They are left out of the diagram to keep it readable: 7 transient statuses times 3 targets is 21 edges, plus the 12 shown (with `[*]` excluded) is 33.

Meaning of the tool states, defined now and exercised from P3-04:

- `continuing_model` means the model is called again with tool results. The tool loop is `model_running` -> `tool_policy_check` -> (`awaiting_approval`) -> `tool_running` -> `continuing_model` -> `tool_policy_check` -> ... until the model answers without a tool call and the run goes to `completed`.
- A denied tool also goes `tool_policy_check` -> `continuing_model`: the denial is returned to the model as the tool result.
- `awaiting_approval` cannot be resumed until P5-03. Until then reconciliation turns it into `interrupted` like any other transient status.

Allowed reasons are a closed list in the domain (`RUN_TRANSITION_REASONS`: `accepted`, `input_stored`, `request_sent`, `answer_complete`, `provider_error`, `deadline_exceeded`, `persist_failed`, `bus_refused`, `internal_error`, `user_cancel`, `server_shutdown`, `server_restart`, `orphaned_active_run`). History rows therefore carry no free text.

### Schema (migration `0002_runs.sql`)

`runs`:

- Columns: `id` (`run_` prefix), `conversation_id`, `status`, `provider_id`, `model_id` (nullable), `user_message_id` and `assistant_message_id` (nullable, linked once), `started_at`, `updated_at`, `completed_at`, `error_code`, `error_retryable`, `finish_reason`, and usage as three nullable columns (`input_tokens`, `output_tokens`, `cost_usd`).
- Timestamps are checked to round-trip through `strftime`, as in migration 0001.
- Foreign keys use `ON DELETE RESTRICT`: deleting a conversation must delete its runs explicitly.
- Table CHECKs keep the row consistent:
  - `completed_at` is set exactly when the status is terminal.
  - `error_code` only with `failed`, and `error_retryable` is present exactly when `error_code` is.
  - `finish_reason` only with `completed` (`stop` or `length`).
  - Input and output tokens are both present or both NULL, and `cost_usd` only with tokens. Usage may be set on any terminal transition (`completed`, `failed`, `cancelled`, `interrupted`), because a run that stopped can still have consumed tokens the provider reported.
  - A `failed` transition requires an error, and a run's user and assistant message links must point to messages with the right role in the same conversation.
  - Token counts are integers and not negative, cost is not negative.
- A partial unique index `runs_one_active_per_conversation` allows at most one run per conversation in a transient status, `awaiting_approval` included. This makes the one-run rule durable and race-proof.
- An index `runs_by_conversation (conversation_id, started_at DESC)` serves the newest-first lookup and the foreign key.

`run_transitions`:

- `(run_id, sequence)` is the primary key. `sequence` starts at 1, and `from_status` is NULL exactly there (the creation row with reason `accepted`).
- `to_status` and `from_status` are checked against the status list, `at` against the timestamp rule.
- `reason` is length-checked (1 to 64), not enumerated. The list lives in the domain, so a new reason needs no table rebuild.

Both tables are forward-only like every migration. Usage is nullable because the provider may not report it and it is never estimated.

### Repository and ownership

`RunRepository` is a new domain port (`packages/domain/src/run-repository.ts`) with SQLite and in-memory implementations behind the same contract suite. `runs` joins `ChatRepositories`, so one object is injected and `withTransaction` keeps wrapping a single repository call. A separate `RunRepositories` factory was not needed.

`transition(runId, change)` is a compare-and-set on status plus one history row in one transaction. Migration 0002 was edited in place before its first commit, so no database exists with an earlier shape. Validation order: `invalid_run`, `run_not_found`, `illegal_run_transition`, then `stale` is returned as a value (not thrown) when the stored status is not the expected one. `create` throws `run_already_active` and `conversation_not_found`.

`ActiveRuns` stays in `apps/server`. Its job is now only the in-process abort handle, the slot and the concurrency cap. The database is the source of truth for run state, the map is the source of truth for "this process is driving this run".

### Settle order

At settle the use case does: message compare-and-set, then run transition, then publish the terminal event.

The run transition is last before publishing so a run is never `completed` while its assistant message is still `streaming`. The two writes cannot share one transaction because `withTransaction` cannot nest.

Settle retries the terminal run transition once. If it still fails, it logs at error level and publishes the terminal event anyway.

Residual risk, accepted and documented: there is a window in which the message is final but the run row is still non-terminal. It is hit by a crash between the message compare-and-set and the run transition, or by a run write that fails twice. The run then stays non-terminal until the next send in that conversation self-heals it (next section) or the next restart reconciles it, in both cases as `interrupted`. The user sees the full answer and a history row that says interrupted. No data is lost and no side effect is repeated. A single cross-repository transaction would remove this, but see Alternatives.

### Self-healing a stale run

If `runs.create` throws `run_already_active` and the run in question is not in `ActiveRuns`, no process is driving it. That cannot happen after a clean startup reconcile, so it means a bug or a partially applied settle (the window above). `sendMessage` transitions that run to `interrupted` with reason `orphaned_active_run`, then retries `create` once. A run that is in `ActiveRuns` still gives `conversation_busy`. This keeps a conversation from being locked forever by an orphan.

### Startup reconciliation

At startup, before the server listens and before any run exists:

1. `runs.interruptUnfinished("server_restart")` marks every run in a transient status `interrupted`, one transaction, one history row each.
2. `messages.failInterruptedStreaming()` runs afterwards, called directly by `reconcileInterruptedRuns`, as an orphan sweep for `streaming` rows with no run (a row written by the P2 code, or by a crash between the placeholder insert and the run row).

`reconcileInterruptedRuns` replaces the P2 `recoverInterruptedMessages` wrapper (its test file was replaced by the reconcile tests). This amends ADR-0013 and ADR-0015, which said P3-01 replaces `failInterruptedStreaming` itself. That method is kept on purpose. It is one statement, it is idempotent, and removing it would leave P2-era rows `streaming` forever.

Side effects are never replayed. Nothing is resumed in P3-01: all transient runs become `interrupted` and the user sends a new message.

A graceful shutdown still aborts running runs and they settle as `cancelled` (the P2 behavior, reason `server_shutdown`). `interrupted` has two sources: startup reconciliation (after a crash, or a kill that skips the shutdown, reason `server_restart`) and the orphan self-heal in `sendMessage` (reason `orphaned_active_run`). A crash is not the only way to get it.

After a `kill -9` the assistant message is `failed` with empty text: streamed text lives only in memory until the run settles, so only a graceful cancel or failure keeps partial text.

### API

`GET /api/v1/runs/:id` returns a `RunDto`: `id`, `conversationId`, `status`, `startedAt`, `updatedAt`, `completedAt`, `error` (`code`, fixed `message`, `retryable`) only when `failed`, `finishReason` only when `completed`, `usage` when the run is terminal and the provider reported it, and the two message ids. It never returns prompts, message bodies, provider or model ids, or the transition list. An unknown id answers `404 run_not_found` and a malformed id answers `400 validation_failed`; there is no authorization until P5-06, so unknown ids cannot be told apart from other people's.

`runStatusSchema` and `runDtoSchema` are new in `packages/shared`. `runDtoSchema` refines the shape: `completedAt` is set exactly for terminal statuses, `error` only for `failed` (with the fixed text of its code), `finishReason` only for `completed`, and usage only on a terminal status. No `run.interrupted` event exists: the SSE stream of an interrupted run is simply gone after restart (the bus is in memory), and a client learns the outcome from `GET /api/v1/runs/:id`.

### Model id

`modelId` flows from `config.gateway.model` into the run row only when `main.ts` builds the real gateway provider. Injected providers and the dev fake record `null`, even if gateway variables happen to be set in the environment. `IBM_GATEWAY_MODEL` length is validated at config load, so the value always fits the column rules. `providerId` moves from message metadata into the run row, as ADR-0015 planned.

### Pattern

State pattern in its lightest form, as the PRD asked: a transition table and a function, no class per state.

## Alternatives

- **`failed` with an `interrupted` error code.** Rejected: `RunErrorCode` is the client contract, no event can carry it after a crash, and a code that is never sent in an event is a false contract.
- **A class per state (the heavy State pattern).** Rejected: no state has behavior of its own, the table is smaller and exhaustively testable.
- **One cross-repository transaction at settle.** Rejected: `withTransaction` does not nest (ADR-0013), and changing that touches every repository. The remaining window is small and its outcome is harmless (see residual risk).
- **Run transition first, then the message.** Rejected: a crash would leave a `completed` run whose message is `streaming`, which then flips to `failed`. The chosen order never claims a state the data does not back.
- **A separate `RunRepositories` factory.** Rejected: the callers need the message and run repositories together, and one injected object keeps the wiring in `apps/server` simple.
- **Enumerating reasons in a CHECK.** Rejected: every new reason would need a table rebuild. The domain list plus a length check is enough.
- **A `run.interrupted` event.** Rejected: nothing can publish it at the moment it matters.

## Consequences

- After a crash the run is `interrupted`, the conversation accepts a new message, and the answer to "what happened" is one GET.
- Every transition is stored with a timestamp and a reason. History survives restarts and is queryable by run.
- The one-active-run rule is enforced by the database, not only by memory.
- Clients must treat `interrupted` as a terminal status in `RunDto`. The event contract is unchanged.
- The domain gained 11 statuses and a table that P3-04 extends by use, not by change.
- Residual risk: the settle window. A message can be final while its run row is still non-terminal (a crash in between, or two failed run writes), until the next send self-heals it or a restart reconciles it, as `interrupted`.
- **KNOWN RISK, single process.** The one-server-per-database assumption is not enforced. A second server process on the same SQLite file runs startup reconciliation and marks the first process's live runs `interrupted`. No lock or pidfile exists. The fix is a later hardening item (for example in P10-03). Until then run one server per database file (also noted in [live-checks](../live-checks.md)).
- Future conversation and message deletion must remove `run_transitions` first, then `runs`, then messages, then conversations, because every foreign key is `RESTRICT`. That belongs in the retention PRD.
- Known unverified: nothing was run against a real killed process or the real gateway. The crash is simulated in automated tests by seeding rows and restarting the services against the same database. The manual check (kill the server mid-stream, restart, read the run) is pending in [live-checks](../live-checks.md).
- Follow-ups: P3-04 exercises the tool states. P5-03 resumes `awaiting_approval`. The api-client `getRun` is deferred until a client needs it.
- Counts and test results are in the P3-01 completion report.
