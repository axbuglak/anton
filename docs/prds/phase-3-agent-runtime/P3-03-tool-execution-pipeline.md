# P3-03 — Tool execution pipeline

**Phase:** 3 · **Depends on:** P3-02, P3-01 · **Size:** M

## Goal
A single guarded path for executing any tool call: validate, check, record, run with timeout, normalize and persist. Policy is a stub here (allow only low risk) and becomes real in Phase 5.

## Scope
- Migration: `tool_executions` (spec §12.2) with an idempotency key.
- `executeToolCall(call, runContext)` implements spec §6.5: resolve, validate arguments, check enabled, check permissions, evaluate policy, record intent, execute with timeout and abort, validate and normalize the result, persist, return.
- Normalized outcome types: `succeeded`, `rejected` (invalid args, disabled, unknown tool, denied by policy), `failed`, `timed_out`, `cancelled`. Rejections are returned to the model as tool errors, so it can recover.
- `PolicyGate` interface with a default implementation: low risk allowed, anything else denied. P5-01 replaces it.
- Tool results are wrapped and labelled as untrusted data before going back to the model.
- Result size cap with truncation marker.

## Out of scope
The loop itself (P3-04). Approvals (P5).

## Design
- **Chain of Responsibility** for the checks: each step is a small function `(ctx) => Continue | Reject`. Easy to extend (the P5 policy plugs in as a step).
- The model never sees internal error details. Messages are safe summaries, and full details are logged and persisted.

## Tasks
- [ ] Migration and repository.
- [ ] The pipeline with unit tests per step, plus a table test of all rejection paths.
- [ ] Timeout and abort tests with a hanging tool.
- [ ] Test that an exception thrown inside a tool becomes `failed`, with no crash.

## Acceptance criteria
- Invalid arguments never reach `execute`.
- A disabled or unknown tool is rejected and recorded.
- A tool exceeding its timeout is aborted and recorded as `timed_out`.
- Every call has a persisted record with status and timing.

## Verification
Unit and integration tests with scripted tools.

Spec refs: FR-004, §6.5, §6.8, §9.6.
