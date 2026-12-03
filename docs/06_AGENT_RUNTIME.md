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

## 6.3 Bounded execution

Configure limits:
- Maximum tool-call rounds per run.
- Maximum tool executions per run.
- Maximum wall-clock duration.
- Per-tool timeout.
- Maximum model output size where supported.
- Maximum retries for transient errors.

The runtime must stop safely when a limit is reached and explain the limitation to the user.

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
- Not wired yet: the server does not compose the executor (no tools until P3-07, no loop until P3-04). Only the repository and startup recovery are wired.

## 6.6 Tool discovery

Do not include every tool in every model request.

Use:
- A small set of always-available essential tools.
- A registry search function or deterministic retrieval.
- Tool metadata and descriptions.
- A configurable maximum number of tool schemas per model call.

Initially use deterministic keyword/category search. Do not add a second LLM router until measurement shows it is necessary.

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


---

