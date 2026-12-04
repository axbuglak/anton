---
type: Architecture
title: Bounded agent loop
description: "Agentic means a bounded model and tool loop (runAgent, packages/agent-runtime) governed by application policy and hard limits, not autonomous multi-agent behavior."
tags: [agent, loop, runs, limits, p3-04]
generated: { by: agent/mcp, at: "2026-12-04T18:48:40Z" }
status: stable
---

The agent runtime coordinates one run: build context, call the provider, and if the model requests tools, execute them through the pipeline, append results, and continue until a final answer or a limit. Implemented in P3-04 (ADR-0023, decisions/bounded-agent-loop): `runAgent(input, deps)` in `packages/agent-runtime/src/loop/`, a plain function over an explicit `LoopState`, with ports for the model turn, catalog, executor, transcript, run state, events, clock and scheduler. The server wires it in `apps/server/src/application/send-message.ts`. Verified with scripted ports, the fake provider and SQLite only; the real gateway never ran a tool round trip. The production registry is empty until P3-07, so a production run makes one model call.

## Offered tools (P3-06)
Each round the loop asks a `ToolSelector` (packages/agent-runtime/src/discovery, ADR-0025, decisions/tool-discovery) which tools to offer, instead of listing the whole catalog. At most `ANTON_TOOLS_MAX_OFFERED` (default 12) tools are offered: essential tools, `search_tools`, tools found in this run, then keyword matches. When everything fits, all tools are offered. The loop frees the per-run discovery state when the run ends.

## Limits (configured, ANTON_AGENT_* variables)
Max tool rounds (8), max tool executions (16), max wall-clock time (300 s, SOFT: checked between steps only), max transient retries (0, opt-in, because the gateway adapter already retries), per-tool timeout (tool metadata), per-result and per-run output caps (20,000 and 200,000 characters). The defaults are unmeasured guesses. On a limit the run ends `completed` (finish reason stop, transition reason `limit_reached`, message metadata `limitReached`) with a fixed notice built without a model call. It is not `failed`.

## Run states
received, context_building, model_running, tool_policy_check, awaiting_approval, tool_running, continuing_model, completed, failed, cancelled, interrupted. Transitions come from one validated table and are persisted with timestamps. Per tool round the loop moves model_running (or continuing_model) -> tool_policy_check -> tool_running -> continuing_model. The loop never writes a terminal state: `settle` in the server is the only terminal writer.

## Restart and resume
- Runs left in transient states are reconciled at boot and marked interrupted. Side effects are never replayed automatically. A crash mid-round, between rounds or mid-call needs no new recovery code.
- A run awaiting approval survives a restart and resumes through the same entry point from persisted state (P5-03, not built).
- Tool calls run sequentially. A tool call is never retried.

## Cancellation
Abort the provider request, pass the signal to tools, block new tool calls, record the final state, and say when a non-cancellable side effect may already have happened. The loop checks the signal at the top of each pass, before a round is stored, before each call and after each call. A cancel mid-tool ends with `run.cancelled` carrying `messageId: null`.

## Prompt history
Tool exchanges are excluded from prompt history until P3-05, which re-includes them as atomic units only when every call has a result row.

## Not in scope
Multi-agent societies, an LLM tool router (deterministic keyword search first), any agent framework.

# Related Concepts
- [Tool execution pipeline](tool-execution-pipeline.md): runs every model-requested tool call through
- [Provider-agnostic model layer](../decisions/provider-agnostic-models.md): calls models only through the ModelProvider contract
- [Bounded agent loop (P3-04)](../decisions/bounded-agent-loop.md): The decision record of the implemented loop, limits and limit stop (P3-04, ADR-0023).
- [Deterministic tool discovery (P3-06)](../decisions/tool-discovery.md): Which tools the loop offers each round (P3-06, ADR-0025).
