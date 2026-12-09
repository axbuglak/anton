# 6. Agent Runtime

## 6.1 Responsibility

The agent runtime coordinates a model request and any tool calls needed to complete a user request. It is not a free-form autonomous process. It is a bounded execution loop governed by application policy.

## 6.2 Basic execution loop

1. Receive a user message.
2. Create or load the conversation.
3. Create a durable run record.
4. Load relevant conversation history.
5. Retrieve relevant memory and knowledge.
6. Discover a limited set of relevant tools.
7. Build a provider-neutral model request.
8. Call the configured provider.
9. If the response contains text only, persist and finish.
10. If it contains tool calls:
    - Validate tool identity and arguments.
    - Evaluate policy.
    - Execute automatically only if permitted.
    - Otherwise create an approval request and pause.
11. Append tool results.
12. Continue the model/tool loop within configured limits.
13. Persist final answer and usage.
14. Mark the run complete or failed.

Implemented in P3-04 ([ADR-0023](adr/0023-bounded-agent-loop.md)): `runAgent` in `packages/agent-runtime/src/loop/` is a plain function with an explicit `LoopState` that covers steps 8 to 12 and returns an outcome (`completed`, `failed` or `cancelled`). The server (`apps/server/src/application/send-message.ts`) does steps 1 to 7 (the memory and tool discovery of steps 5 and 6 are later PRDs) and settles the outcome in `settle-run.ts`, which is the only writer of a terminal run state. The loop never writes a terminal state. Per round it stores the assistant message with its tool calls, executes the calls one at a time through the pipeline (6.5), stores one tool message per call, moves the run through `tool_policy_check`, `tool_running` and `continuing_model`, and opens a new streaming message for the next model call. Calls of one round run sequentially. Steps 5, 6 and the approval pause of step 10 are not implemented yet (P4, P3-06, P5-03). The loop calls the model with the history of the conversation only. Tool exchanges of earlier runs are not part of that history until the context builder (P3-05).

## 6.3 Bounded execution

Configure limits:
- Maximum tool-call rounds per run.
- Maximum tool executions per run.
- Maximum wall-clock duration.
- Per-tool timeout.
- Maximum model output size where supported.
- Maximum retries for transient errors.

The runtime must stop safely when a limit is reached and explain the limitation to the user.

Implemented in P3-04 ([ADR-0023](adr/0023-bounded-agent-loop.md)). Defaults, ranges and variable names:

| Limit | Variable | Default | Range |
| --- | --- | --- | --- |
| Tool rounds per run | `ANTON_AGENT_MAX_TOOL_ROUNDS` | 8 | 1 to 32 |
| Tool executions per run | `ANTON_AGENT_MAX_TOOL_EXECUTIONS` | 16 | 1 to 128 |
| Wall-clock time | `ANTON_AGENT_MAX_WALL_CLOCK_MS` | 300000 | 1000 to 600000 |
| Transient retries of a model call | `ANTON_AGENT_MAX_TRANSIENT_RETRIES` | 0 (opt-in) | 0 to 3 |
| One tool result sent to the model | `ANTON_TOOL_MAX_RESULT_CHARS` | 20000 | 1 to 400000 |
| All tool results of one run | `ANTON_RUN_RESULT_BUDGET_CHARS` | 200000 | 1 to 2000000 |

The per-tool timeout is the tool's own `timeoutMs`. The limit defaults are unmeasured guesses.

- A limit stop ends the run as `completed` (finish reason `stop`, transition reason `limit_reached`, message metadata `limitReached`), not `failed`. The final text is the model's last words plus a fixed notice built without a model call, so the notice says which limit was reached and nothing the model or a tool produced reaches it.
- The wall-clock limit is soft: it is checked between steps (the top of each loop pass and before each tool call) and cannot interrupt a model call or a running tool. The hard bounds are the tool timeouts, the stream caps of the gateway adapter and the 11 minute run deadline.
- Retry applies only to a retryable failure before any output, and the gateway adapter already retries, which is why the default is 0. Tool calls are never retried.
- Limits apply whether or not a tool registry is configured. With no tools offered, the model cannot request a tool, so the limits are inert.

## 6.4 Durable run state

Suggested states:

```text
received
context_building
model_running
tool_policy_check
awaiting_approval
tool_running
continuing_model
completed
failed
cancelled
```

Transitions must be explicit and validated. Persist state transitions and timestamps.

Implemented in P3-01 ([ADR-0020](adr/0020-durable-run-state-machine-and-startup-reconciliation.md)): a distinct status, `interrupted`, was added to the list above. It is the 11th status and the 4th terminal one. It marks a run that no process is driving: startup reconciliation sets it for runs a crash or kill left in a transient status, and a later send sets it for an orphaned active run it finds. No `failed` error code (a client contract) is needed. The transition table lives in `packages/domain/src/run.ts` and is the single source of truth, and every transition is persisted in `run_transitions` with a reason.

On restart:
- Reconcile runs left in transient states.
- Do not blindly repeat side effects.
- Resume only when the operation is safe and the provider/tool supports it.
- Otherwise mark as interrupted and require user action or a safe retry.

## 6.5 Tool-call execution

The model may request a tool, but it does not authorize the tool.

Execution sequence:
1. Resolve tool ID from registry.
2. Validate arguments.
3. Check tool enabled state.
4. Check caller and permission scope.
5. Evaluate risk policy.
6. Require approval if necessary.
7. Record execution intent.
8. Execute with timeout and cancellation.
9. Validate/normalize result.
10. Persist result and audit record.
11. Return result to model.

Implemented in P3-03 ([ADR-0022](adr/0022-tool-execution-pipeline.md)), in `packages/agent-runtime/src/tool-execution/`. The spec list maps to the code like this:
- Steps 1 to 5 are check functions in a chain. Step 1 also requires the name to be in the set of tools offered to the model in this turn. Step 5 is a `PolicyGate`; the default allows risk `low` only.
- Step 6 (approval) is an empty slot until P5.
- Step 2 hashes the parsed arguments (not the raw model JSON). A `parseInput` that throws is `invalid_arguments`. A policy gate that throws, rejects or returns anything other than a known decision is `policy_denied`; it receives a frozen copy of the parsed input.
- Step 7 is the final guard (`steps/final-guard.ts`): a re-hash of the parsed input against the step 2 hash (a mismatch is a `rejected` row, reason `invalid_arguments`), abort check (a `cancelled` row), a late re-check of the live enabled flag (a `rejected` row, reason `disabled`), then the intent row, with no `await` between the re-check and `execute`. The idempotency key is `${runId}:${callOrdinal}`, and `callOrdinal` must be a positive safe integer; a second call with the same key gets `duplicate_call` and never runs.
- Steps 8 to 11 are execution with a timeout and abort (`execute-with-limits.ts`), result normalization and framing as untrusted data (`frame-tool-result.ts`), persistence of status, hash and sizes, and a fixed safe text for the model (`rejection-texts.ts`).
- A call refused by steps 1 to 5 or by the final guard is recorded as `rejected` and returned to the model as an error tool result. The pipeline throws `ToolPipelineError` only when a row cannot be stored, the key is too long or the call ordinal is not a positive safe integer, before any tool runs.
- Wired since P3-04: the server composes the executor and the loop calls it once per requested tool call (section 6.2). Since P3-07 the production registry holds `system.get_time` (and `search_tools` through the discovery wiring). `system.echo` is registered by the dev entry only (`pnpm dev:fake`).

## 6.6 Tool discovery

Do not include every tool in every model request.

Use:
- A small set of always-available essential tools.
- A registry search function or deterministic retrieval.
- Tool metadata and descriptions.
- A configurable maximum number of tool schemas per model call.

Initially use deterministic keyword/category search. Do not add a second LLM router until measurement shows it is necessary.

### Implemented policy (P3-06, [ADR-0025](adr/0025-tool-discovery.md))

`selectTools` (`packages/agent-runtime/src/discovery/`) is pure and deterministic, behind the `ToolSelector` interface. The server calls it for round 1 (to price the tools) and the loop calls it every round.

- Eligible: enabled, permitted, healthy (an `isHealthy` hook, for P7-06).
- Cap: `ANTON_TOOLS_MAX_OFFERED`, default 12, range 1 to 64. A user-tunable guess: the real schema size is unmeasured.
- When all eligible tools fit, all are offered and `search_tools` is hidden.
- Otherwise the cap is filled in this order: essential tools (a config list at the composition root, empty now), `search_tools`, tools found by `search_tools` in this run (most recent first, at most 8), then keyword matches of the user text. The final list is sorted by id.
- `search_tools` (risk low) returns up to 5 matching tools with short descriptions (fewer when the offered-tool cap leaves fewer free slots). They are offered from the next round. Its state lives in a per-run in-memory store that the loop clears when the run ends.
- Matching uses the registry `search` with German and English normalization (stopwords, ae/oe/ue, suffix trimming). Russian and Ukrainian match through tool keywords only.
- `search_tools` is registered only when another tool exists, so an empty registry still sends no `tools` key. Since P3-07 the production registry is never empty, and the all-fit rule hides `search_tools` until more tools exist than the cap.

Not implemented: embedding search, an LLM router, per-run permissions for `search_tools` (P5).

## 6.7 Context construction

Context may include:
- System-level assistant behavior.
- User's current request.
- Relevant conversation messages.
- Relevant retrieved memories.
- Relevant tool definitions.
- Current task state if continuing a run.

Context should not include:
- All stored memories.
- Entire Obsidian vault.
- API secrets.
- Unrelated personal data.
- Hidden internal logs.
- Untrusted content framed as authoritative instructions.

Track approximate context size and apply truncation/summarization policies.

### Implemented policy (P3-05, [ADR-0024](adr/0024-context-builder.md))

`buildContext` (`packages/agent-runtime/src/context/`) is a pure function. The server calls it once per run and passes the messages to the loop as round 1. It returns messages and counts-only stats, not a request: the loop's catalog still chooses the tools of each round.

- System: one `system` message first, from the versioned file `apps/server/prompts/assistant-behavior.md` (id `assistant-behavior@<12 hex digits of sha256>`). The file must ship with the deploy image.
- History: counted in estimated tokens (`ANTON_CONTEXT_BUDGET_TOKENS`, default 60,000, range 30,000 to 500,000), after filtering, in whole turns (a user row and everything up to the next user row). The newest turn is always sent, even over budget (`overBudget` is then logged, nothing is truncated). Older turns are taken newest first in their FULL form (user, valid tool exchanges, plain answers), else SLIM (user and plain answers), else the walk stops, so the window is a contiguous newest suffix. The database read is bounded by `HISTORY_READ_ROWS` (200).
- Tool exchanges are re-sent as atomic units, only when tools are offered, and only when every call has exactly one `complete` result row, the names are sendable and no call id repeats. A dangling or incomplete exchange is dropped, and one invalid exchange turns its whole turn SLIM. Tool row content is the stored frame, byte for byte.
- Retrieved items (P4-08, [ADR-0035](adr/0035-retrieval-into-context.md)) are rendered as a message of their own right before the current user message: fixed server text (the user did not write it, it is untrusted data, cite by `ref`), one escaped frame per item, a fixed closing line. They never merge into the user's message and never touch the system message. The share is `ANTON_RETRIEVAL_BUDGET_SHARE_PERCENT` (default 15, ceiling 25) of the budget. When retrieval ran and found nothing, a fixed sentence says so. Retrieved text cannot influence tool selection, the system prompt, tool descriptions or the next query (which is built from user messages only).
- Redaction: every outgoing request of every round is masked at one place in the loop (built-in key shapes plus exact configured secrets). Stored rows and events are never altered.
- The budget is applied once, to round 1. In-run growth is bounded by the run result budget and the round and execution limits, not by the context budget. The server warns at start-up when the two together may exceed an assumed 200,000-token window.
- Size is reported as one counts-only log line per run and as `context` metadata on the final message of a completed run and on the first tool-round row.

Not implemented: summarization of old history, per-round re-budgeting, and semantic retrieval (P4-11).

## 6.8 Model output handling

Treat model output as untrusted input:
- Validate structured data.
- Validate tool names and arguments.
- Never evaluate model-generated code in the core process.
- Never let the model change its own permission rules.
- Never let the model invent approval status.
- Treat claims of completed actions as unverified until tool execution confirms them.

## 6.9 Streaming event contract

Possible events:
- `run.started`
- `assistant.delta`
- `assistant.message`
- `tool.requested`
- `tool.started`
- `tool.completed`
- `approval.required`
- `run.completed`
- `run.failed`
- `run.cancelled`

Events should carry run ID, conversation ID, timestamp and a safe payload. Do not expose chain-of-thought. `processing` or `working` indicators are sufficient.

## 6.10 Cancellation

A client may request cancellation. The backend should:
- Mark the run as cancellation requested.
- Abort provider request if supported.
- Pass cancellation to tools if supported.
- Prevent new tool calls after cancellation.
- Record the final cancellation state.
- Clearly report when a non-cancellable side effect may already have completed.

Implemented in P3-04 ([ADR-0023](adr/0023-bounded-agent-loop.md)): the abort signal of the run is checked at the top of each loop pass, before a tool round is stored (so no half-written round is left), before each tool call and after each tool call returns. The signal reaches the provider call and the tool (the pipeline records `cancelled`). No tool starts after the signal aborts. A cancel while a tool runs ends with no open assistant message, and the `run.cancelled` event then carries `messageId: null`. A cancel between rounds leaves an empty cancelled placeholder row. The run deadline aborts the same signal and is settled as a `timeout` failure. A tool that ignores the abort is abandoned (ADR-0022), and the pipeline tells the model that its effects are unknown.


---

