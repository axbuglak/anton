# P3-01 — Durable run state machine

**Phase:** 3 · **Depends on:** P2-04 · **Size:** M

## Goal
Replace the minimal run handling with a persisted, validated state machine that survives restarts.

## Scope
- Migration: `runs` table (spec §12.2): status, provider/model, started/completed, error code, usage.
- `run_transitions` (run, from, to, at, reason) for the audit and debugging history.
- States (spec §6.4): `received`, `context_building`, `model_running`, `tool_policy_check`, `awaiting_approval`, `tool_running`, `continuing_model`, `completed`, `failed`, `cancelled`.
- A pure transition table that rejects illegal moves.
- Startup reconciliation: runs left in transient states are marked `interrupted` (a failed variant with a reason). Side effects are never replayed.
- Refactor `sendMessage` to create the run first and drive it through the machine.

## Out of scope
Tool states are defined now but exercised from P3-04. Resume of `awaiting_approval` (P5-03).

## Design
- **State pattern**, in its lightest form: a transition table plus a `transition(run, to)` function that persists in a transaction. No class per state.
- The table is the single source of truth, unit-tested exhaustively for all (from, to) pairs.

## Tasks
- [ ] Migration, repository, transition table and tests.
- [ ] Reconciliation on boot, with a test that simulates a crash mid-run.
- [ ] Refactor `sendMessage` onto the machine; the existing P2 tests stay green.
- [ ] `GET /api/v1/runs/:id` returns status and timestamps.

## Acceptance criteria
- Illegal transitions throw a typed error.
- After a simulated crash, the run is `interrupted` and the conversation accepts new messages.
- Every transition is persisted with a timestamp.

## Verification
Kill the server mid-stream, restart, and check the run status via the API.

Spec refs: §6.4, NFR-003, §18.3.
