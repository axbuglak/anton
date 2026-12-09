# P5-03 — Run pause and resume on approval

**Phase:** 5 · **Depends on:** P5-02, P3-04 · **Size:** M

## Goal
When policy requires approval, the run pauses durably and continues after the decision, even across a server restart.

## Scope
- In the loop: on `require_approval`, create the approval, move the run to `awaiting_approval`, publish `approval.required`, and stop the in-memory execution (no thread or timer held open).
- `resumeRun(runId)`: after approval, verify, execute the tool, append the result, continue the loop from the persisted state. After rejection or expiry, return a "user declined" or "expired" tool result to the model, and let it continue.
- Rebuilding the loop state from persisted messages and executions, so resume does not depend on memory.
- Startup reconciliation: runs in `awaiting_approval` stay waiting. Runs in `tool_running` are marked `interrupted`. Their side effects are never repeated automatically (spec §6.4).
- An expiry sweep for stale approvals.

## Out of scope
The approval API and UI (P5-04).

## Design
- Resume is the same `runAgent` entry point started from persisted state. There is no separate resume code path to drift.
- The idempotency key from the tool execution prevents a double side effect if resume is triggered twice.

## Tasks
- [ ] Implement the pause and the resume.
- [ ] Tests: approve and continue, reject and continue, expire and continue, restart while awaiting then approve, double resume executes once, cancel while awaiting.
- [ ] Add `approval.required` and `approval.decided` to the event contract.

## Acceptance criteria
- A high-risk call does not execute until approved.
- A restart during `awaiting_approval` loses nothing.
- Resume never repeats an executed side effect.

## Inherited from P5-02 ([ADR-0038](../../adr/0038-approval-records-and-hashing.md))
- The approval layer exists with no caller. Construct `createApprovalService` in `apps/server` with the SAME `clock` and `IdGenerator` as the repositories, and declare summaries for `obsidian.create` (folder as `short_text`, body as `length`) and `memory.remember` (category and topic as `enum`, content as `length`).
- Call `request` at step 6 of the pipeline and `consumeForExecution` in place of `begin` for an approved call. Hash only through `hashToolCall` (policy), never `hashArguments`, for anything an approval binds to. Never wrap `consumeAndBeginExecution` in a transaction, and do not retry blindly after `duplicate_tool_execution`.
- **Tighten the run-state rule**: P5-02 only refuses a terminal run. In the same change that adds the pause, require the run to be `awaiting_approval` to `decide`, and `tool_policy_check` or `awaiting_approval` to consume, with tests.
- Treat `stale` from `decide` as "nothing changed", never as decidable. Map `not_found` and `record_unreadable` to a user-facing failure, not to success.
- **Existence oracle**: when `memory.remember` becomes runnable, return one fixed result text for `saved` and `already_exists`, the same refusal text for `rejected_before` as for any refusal that does not depend on stored state, and keep the distinct outcomes only in the approval summary shown to the user.
- Never widen the blanket grant: `files.write` and `memory.write` stay out of it.

## Verification
Fake-provider integration test with a restart in the middle.

Spec refs: FR-006, §6.4, §6.5, §18.3.
