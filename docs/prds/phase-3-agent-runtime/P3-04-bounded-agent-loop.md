# P3-04 — Bounded agent loop

**Phase:** 3 · **Depends on:** P3-01, P3-03, P1-06 (or the fake provider with scripted tool calls) · **Size:** L

## Goal
The model/tool loop from spec §6.2, governed by hard limits, replacing the single-shot call in `sendMessage`.

## Scope
- `packages/agent-runtime`: `runAgent(run, deps)` loops: call the provider, and if the response has tool calls, execute them through the pipeline, append results, then continue. Otherwise finish.
- Limits from config (spec §6.3): max rounds, max tool executions, max wall-clock, per-tool timeout, max output size, max transient retries.
- On a limit: stop safely and produce a final assistant message that explains the limitation. The run ends `completed` with a `limit_reached` flag, or `failed` with a clear code. Decide and document.
- Parallel tool calls are executed sequentially at first (simpler and deterministic).
- Cancellation: check the abort signal between steps, abort provider and tool calls, prevent new tool calls after cancel (spec §6.10).
- Events: `tool.requested`, `tool.started`, `tool.completed` added to the event contract.
- Persist assistant tool-call messages and tool-result messages in order.

## From P3-03 (ADR-0022)
The loop calls `ToolExecutor.execute(call, scope)` and must supply what the pipeline cannot know:
- Build a `ToolCallScope` per call: `runId`, `conversationId`, `signal`, `offeredToolIds` (the IDs of the tools sent to the model in this turn), `grantedPermissions` (the same set that fed `listForModel`; empty until P5) and a `callOrdinal`, an integer from 1 counted per run and never reused (the idempotency key is `${runId}:${callOrdinal}`). The pipeline refuses an ordinal that is not a positive safe integer with `ToolPipelineError`; reusing a valid one is the loop's contract, and a repeated one is answered with `duplicate_call` and never runs.
- Create exactly one `ResultBudget` per run and pass it in every scope.
- `ToolPipelineError` (code `intent_not_recorded`) means the call was not run because the application could not record it, or because the idempotency key was over 100 characters or the call ordinal was not a positive safe integer. Map it to a failed run with code `internal`. Every other outcome, including a rejection, comes back as a `ToolExecutionResult` whose `message` is the tool-result message to append.
- Add the tool events (`tool.requested`, `tool.started`, `tool.completed`) and persist the tool-result message from `ToolExecutionResult.message`. P3-03 adds no events, routes or DTOs.
- Move the run through `tool_policy_check`, `tool_running` and `continuing_model` (ADR-0020). The pipeline does not touch run state.

## Out of scope
Approvals and pause (P5-03). Context building and retrieval (P3-05, P4-08).

## Design
- The runtime depends only on interfaces: `ModelProvider`, `ToolCatalog`, `ToolExecutor`, repositories, `EventBus`, `Clock`.
- The loop is a plain function with an explicit `LoopState`. No framework, no hidden global state.
- Model output is untrusted: an unknown tool name or malformed arguments produce a tool error message back to the model, not an exception.

## Tasks
- [x] Implement the loop and the limit guards. (`packages/agent-runtime/src/loop/`, ADR-0023)
- [x] Scripted-provider tests: no tools, one tool, chained tools, invalid args then a corrected call, unknown tool, limit by rounds, limit by executions, wall-clock limit, cancel mid-tool, provider error mid-loop. (unit tests with scripted ports in `packages/agent-runtime/src/loop/`, a property test for termination, and a server integration test `apps/server/src/application/agent-loop.integration.test.ts` on a real SQLite database)
- [x] Verify persisted message order and event order in the tests. (the integration test and the loop tests assert stored rows and published events)
- [x] Wire into `sendMessage`; the P2 tests stay green. (`send-message.ts` runs `runAgent`; the P2 tests were adapted only where the publisher signature changed; see the completion report for results)
- [ ] Opt-in live test with the real model and a real tool (needs the real gateway, your run: `docs/live-checks.md`, P3-04 table).
- [ ] Manual check: kill the server mid-tool and restart (user, see below).

## Acceptance criteria
- [x] A model-requested tool executes and its result is returned to the model. (loop tests and the integration test with the real pipeline and `dev.echo`; fake model only)
- [x] Invalid arguments are rejected and reported back. (pipeline rejection returned as a tool result, then a corrected call)
- [x] The loop always terminates within the configured limits. (limit tests and the termination property test; the wall-clock limit is soft, see the notes)
- [x] After cancel, no further tool starts. (cancel tests before a round, between calls and mid-tool)
- [ ] A real model requests a tool through the real gateway and the loop completes it. Not verified: the gateway was never called.
- [ ] A server killed mid-tool recovers on restart (the crash is simulated in automated tests only).

## Verification
Fake provider tests, then a live opt-in test with the real model and the `echo` tool.

Spec refs: §6.2, §6.3, §6.5, §6.8, §6.10, §15 Phase 3.

## Completion notes

Done on 2026-12-03 for everything that does not need the real gateway: unit and property tests with scripted ports, an integration test on a real SQLite database with the real pipeline and the dev-only `dev.echo` tool, and the curl flow `infrastructure/scripts/p3-04-tool-flow.sh` against `pnpm dev:fake`. Test counts and command output are in the completion report. The real gateway was never called, so tool calling through it is unobserved. The checks that need it are in the P3-04 table of [live-checks.md](../../live-checks.md). Decisions and details: [ADR-0023](../../adr/0023-bounded-agent-loop.md).

Not done (user): the live round trip with a real tool, and the manual kill-the-server check with a tool in flight (same procedure as P3-01, but with `/echo` and a slow tool; only a real killed process shows it).

Decisions of this PRD (the PRD asked to "decide and document"):
- **A limit stop is `completed`**, not `failed`: finish reason `stop`, transition reason `limit_reached`, message metadata `limitReached`, and a fixed notice built without a model call. A `failed` run would need a new client-visible error code and would show an error for a working limit.
- **Retry default is 0.** The gateway adapter already retries, and stacking multiplies billed requests. `ANTON_AGENT_MAX_TRANSIENT_RETRIES` makes it opt-in (0 to 3). Tool calls are never retried.
- **The wall-clock limit is soft:** checked at the top of each pass and before each tool call, never inside a model call or a tool. The hard bounds are the tool timeouts, the adapter's stream caps and the 11 minute run deadline.
- **Tool exchanges are excluded from prompt history** until P3-05.
- **`toolId` in tool events** is the registry ID only for a tool that was offered this turn, otherwise null. **`run.failed` and `run.cancelled` carry `messageId`** equal to the open message or null.
- **An assistant message with tool calls and no text is sent to the gateway as `content: null`.** Unverified against the real gateway.
- **Limits apply with or without a registry.** Production passes an empty registry, so a production run offers no tools and makes one model call.
- **The ceiling of `ANTON_TOOL_MAX_RESULT_CHARS`** is 400,000 (below the registry's 1,000,000) so a stored tool-result row always fits the message size limit.
- **The tool events are in the contract now** (`domain`, `shared` strict schemas, `api-client` parsing). The web reducer ignores them and drops empty completed assistant rows, so a tool-only round shows no empty bubble.
- **`run-outcome.ts` is gone:** `LoopOutcome` lives in the loop.

What P3-05 inherits:
- Include a tool exchange (an assistant row with tool calls plus its tool rows) only as an atomic unit, and only when every call has its result row. After a cancel, a limit or a crash a stored round can have fewer tool rows than calls.
- `HISTORY_WINDOW_MESSAGES` (40) counts raw stored rows before filtering, so tool rows use up the window while they are filtered out. Count after filtering, or by tokens.
- Tool rows hold the framed untrusted result. Keep the frame when they are re-sent.

What P3-08 inherits:
- The UI renders `tool.requested`, `tool.started` and `tool.completed` (facts only: no arguments or result preview in the events). Arguments and a result preview in the expandable details need another source, because events and `tool_executions` hold none (ADR-0022). Persisted activity after a reload comes from stored messages (assistant rows with tool calls, tool rows with `toolExecutionId` and `outcome` metadata) and `tool_executions`.
- `limitReached` is stored in the message metadata and is not in the message DTOs. A badge needs a DTO field, or a run column and a migration.
- Empty completed assistant rows are dropped by the web reducer and history loader today.

Known residual risks:
- The limit defaults (8 rounds, 16 executions, 300 s) are guesses.
- The soft wall clock can be exceeded by one model call plus one tool call.
- A stored round can have fewer tool rows than calls (see P3-05).
- A cancel between rounds leaves an empty cancelled placeholder row.
- No guard against two server processes on one database.
- No UI for `limit_reached`.
- Unobserved against the real gateway: `content: null`, consecutive tool results, `finish_reason: tool_calls`, abort billing, retry stacking.
