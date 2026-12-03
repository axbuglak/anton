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

