# P3-01 — Durable run state machine

**Phase:** 3 · **Depends on:** P2-04 · **Size:** M

## Goal
Replace the minimal run handling with a persisted, validated state machine that survives restarts.

## Scope
- Migration: `runs` table (spec §12.2): status, provider/model, started/completed, error code, usage.
- `run_transitions` (run, from, to, at, reason) for the audit and debugging history.
- States (spec §6.4): `received`, `context_building`, `model_running`, `tool_policy_check`, `awaiting_approval`, `tool_running`, `continuing_model`, `completed`, `failed`, `cancelled`, and `interrupted`. `interrupted` is a distinct 11th status and the 4th terminal one, not a `failed` variant (see the completion notes).
- A pure transition table that rejects illegal moves.
- Startup reconciliation: runs left in transient states are marked `interrupted` (a distinct terminal status, the reason is kept in `run_transitions`). Side effects are never replayed.
- Refactor `sendMessage` to create the run first and drive it through the machine.

## Out of scope
Tool states are defined now but exercised from P3-04. Resume of `awaiting_approval` (P5-03).

## Design
- **State pattern**, in its lightest form: a transition table plus a `transition(run, to)` function that persists in a transaction. No class per state.
- The table is the single source of truth, unit-tested exhaustively for all (from, to) pairs.

## Tasks
- [x] Migration, repository, transition table and tests.
- [x] Reconciliation on boot, with a test that simulates a crash mid-run (seeded rows and a restart of the services on the same database).
- [x] Refactor `sendMessage` onto the machine. The P2 tests stay green except two deliberate changes: `recover-interrupted-messages.test.ts` was replaced by the reconcile tests (`reconcile-interrupted-runs.test.ts`), and `create-chat-services.test.ts` was edited for the new reconciliation call.
- [x] `GET /api/v1/runs/:id` returns status and timestamps.

## Acceptance criteria
- [x] Illegal transitions throw a typed error.
- [x] After a simulated crash, the run is `interrupted` and the conversation accepts new messages. Simulated by seeded rows and a restart in automated tests, not by a killed process.
- [x] Every transition is persisted with a timestamp.

## Verification
- [ ] Kill the server mid-stream, restart, and check the run status via the API. **Pending (user)**: not done against a real killed process. The steps are in [live checks](../../live-checks.md) (P3-01 section).

## Completion notes

Decisions and deviations are recorded in [ADR-0020](../../adr/0020-durable-run-state-machine-and-startup-reconciliation.md). Counts, files touched and test results are in the completion report. Summary:
- **Distinct status**: `interrupted` is the 11th status and the 4th terminal one, not `failed` with a code. `RunErrorCode` is a client contract and no event can be published after a crash. The reason is stored in `run_transitions.reason`.
- **Transition table**: pure, in `packages/domain/src/run.ts`, 33 legal edges, self-transitions illegal, tool states defined now and exercised from P3-04. `awaiting_approval` is reconciled to `interrupted` until P5-03.
- **Storage**: migration `0002_runs.sql` with `runs` and `run_transitions`. A partial unique index gives one active run per conversation, and `reason` is length-checked, not enumerated.
- **`runs` in `ChatRepositories`**: no separate factory. `ActiveRuns` stays as the in-process abort handle, slot and cap.
- **Deviation, orphan sweep kept**: the PRD and ADR-0013 and ADR-0015 said reconciliation replaces `failInterruptedStreaming`. It is kept after the run reconciliation to sweep `streaming` rows that have no run.
- **Deviation, `modelId` plumbing**: `config.gateway.model` reaches the run row only when the real gateway provider is built in `main.ts`. Injected and dev-fake providers record `null`. `IBM_GATEWAY_MODEL` length is validated at config load. `providerId` moved out of message metadata into the run.
- **Settle order and residual risk**: message compare-and-set, run transition (retried once, logged at error level if it still fails), publish. A crash between the first two, or a run write that fails twice, leaves a final message with a run that stays non-terminal until the next send self-heals it or the next restart reconciles it (`withTransaction` cannot nest).
- **Self-heal**: `sendMessage` marks an orphaned active run (not in `ActiveRuns`) `interrupted` with `orphaned_active_run` and retries once. So `interrupted` is not only a crash outcome.
- **Shutdown**: a graceful shutdown still yields `cancelled`. `interrupted` comes from startup reconciliation (after a crash or kill) and from the orphan self-heal. There is no `run.interrupted` event.
- **Known risk, single process**: a second server process on the same SQLite file runs reconcile at start and marks the first process's live runs `interrupted`. No lock or pidfile exists. Run one server per database file. A lock is a later hardening item (for example P10-03).
- **Retention**: future conversation and message deletion must remove `run_transitions`, then `runs`, then messages, then conversations (RESTRICT foreign keys). That belongs in the retention PRD.
- **API**: `GET /api/v1/runs/:id` returns a `RunDto` with no prompts, bodies, provider or model ids or transition list. The api-client `getRun` is deferred until a client needs it.
- **No new dependencies.**
- **Known unverified**: a real killed process and the real gateway. This report does not claim either works.

Spec refs: §6.4, NFR-003, §18.3.
