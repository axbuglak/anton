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

## Out of scope
Approvals and pause (P5-03). Context building and retrieval (P3-05, P4-08).

## Design
- The runtime depends only on interfaces: `ModelProvider`, `ToolCatalog`, `ToolExecutor`, repositories, `EventBus`, `Clock`.
- The loop is a plain function with an explicit `LoopState`. No framework, no hidden global state.
- Model output is untrusted: an unknown tool name or malformed arguments produce a tool error message back to the model, not an exception.

## Tasks
- [ ] Implement the loop and the limit guards.
- [ ] Scripted-provider tests: no tools, one tool, chained tools, invalid args then a corrected call, unknown tool, limit by rounds, limit by executions, wall-clock limit, cancel mid-tool, provider error mid-loop.
- [ ] Verify persisted message order and event order in the tests.
- [ ] Wire into `sendMessage`; the P2 tests stay green.

## Acceptance criteria
- A model-requested tool executes and its result is returned to the model.
- Invalid arguments are rejected and reported back.
- The loop always terminates within the configured limits.
- After cancel, no further tool starts.

## Verification
Fake provider tests, then a live opt-in test with the real model and the `echo` tool.

Spec refs: §6.2, §6.3, §6.5, §6.8, §6.10, §15 Phase 3.
