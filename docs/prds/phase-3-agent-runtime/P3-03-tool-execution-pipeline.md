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
- [x] Migration and repository.
- [x] The pipeline with unit tests per step, plus a table test of all rejection paths.
- [x] Timeout and abort tests with a hanging tool.
- [x] Test that an exception thrown inside a tool becomes `failed`, with no crash.

## Acceptance criteria
- [x] Invalid arguments never reach `execute`.
- [x] A disabled or unknown tool is rejected and recorded.
- [x] A tool exceeding its timeout is aborted and recorded as `timed_out`.
- [x] Every call has a persisted record with status and timing. The one exception is by design: when the record itself cannot be stored, or the idempotency key is longer than 100 characters, `execute` throws `ToolPipelineError` and no tool runs.

## Verification
Unit and integration tests with scripted tools.

Spec refs: FR-004, §6.5, §6.8, §9.6.

## Completion notes

Done on 2026-12-03. Verification was unit tests (steps, executor, limits, framing, repository, migration) and integration tests with scripted tools against a real SQLite database. Nothing was run against the real gateway or a real model, so how a model reacts to the result frame is unobserved. Decisions and details: [ADR-0022](../../adr/0022-tool-execution-pipeline.md). Test counts and command output are in the completion report.

Deviations and clarifications:
- **The pipeline lives in `packages/agent-runtime`, not `tool-registry`.** The architecture doc's layout comment said `tool-registry`. The argument hash needs `node:crypto`, which `tool-registry` bans. The comment is corrected.
- **`tool_executions` stores hashes and sizes only.** Spec 12.2 sketched `arguments_json` and `result_json`. CLAUDE.md says audit rows hold IDs, hashes and statuses only, so the table has `arguments_hash`, `result_chars` and `truncated` instead. Spec 12.2 is updated.
- **Execution IDs use the prefix `exec`** (`exec_...`).
- **The hash covers the parsed output of `parseInput`**, not the raw model JSON, so coerced and defaulted values are what is hashed.
- **Cancelled and disabled rows at the final guard.** A call whose run was aborted just before start is stored as `cancelled`. A tool disabled between the policy step and the guard is stored as `rejected` with reason `disabled`. Neither runs.
- **Error cases.** A `parseInput` that throws is `invalid_arguments` (no issue lines). A policy gate that throws is `policy_denied`. Arguments that are not an object report the path `(root)`.
- **The idempotency key is at most 100 characters, and `callOrdinal` must be a positive safe integer.** A longer key (only an oversized run ID can produce one) or a bad ordinal throws `ToolPipelineError("intent_not_recorded")` before any step runs. A duplicate key is answered with `duplicate_call` and writes no second row.
- **The executor is not composed in the server.** `createChatServices` wires the `toolExecutions` repository and startup reconciliation (`toolExecutions` first, then runs, then messages). There are no tools until P3-07 and no loop until P3-04. `createToolExecutor(deps, options?)` takes a `runLimited` option as a test seam only.
- **Review hardening (2026-12-03).** The result cap and the run budget now count the ESCAPED payload and cut at token boundaries (escape sequences and surrogate pairs are atomic), so a hostile result of `<` or tag characters cannot expand 6 to 12 times past them; a call overruns the remaining budget by at most `FRAME_OVERHEAD_CHARS`, and the marker counts escaped characters. A policy gate that returns `undefined`, junk or an unknown decision is `policy_denied` with a row, and the gate receives a deep-frozen copy of the parsed input. The final guard re-hashes the parsed input and rejects `invalid_arguments` if it changed after hashing. `invalid_arguments` issue lines are sanitized (safe charset, 80 and 120 characters, at most 10 lines, malformed issues skipped, never throws). One shared `readErrorClass` sanitizes every logged error class. `callOrdinal` is validated. The repository validation no longer throws a `TypeError` for a status such as `constructor`.
- **Policy is a stub.** `createDefaultPolicyGate` allows risk `low` and denies the rest. `assertNever` in the policy step makes P5-01 handle `require_approval` at that line.

ADR-0021 obligations: discharged here are `parseInput` without a cast, hash over the parsed value, single-use wrapping of the validated input, the late `enabled` re-check, result framing, the per-result cap and run budget, the `ModelFacingTool` assertion (`type-assertions.ts`, checked by `pnpm typecheck`) and the `idempotencyKey` question (not added to `ToolContext`). Deferred: per-run single-use consumption of an approval (P5-03), and creating one `ResultBudget` per run and supplying `callOrdinal` (P3-04).

Known residual risks:
- A tool that ignores its abort signal keeps running after `timed_out` or `cancelled`, and its late effects are invisible. Only a process-wide counter (`countAbandonedExecutions`) and a log line record it.
- Whether a model respects the "data, not instructions" label is unobserved. The frame is a mitigation, not a boundary.
- Rows of runs closed by the `orphaned_active_run` self-heal stay `running` until the next startup.
- No per-identity limits until P5-06.

No manual check was added to `docs/live-checks.md`: nothing in P3-03 can be observed outside automated tests until the loop and a real tool exist.
