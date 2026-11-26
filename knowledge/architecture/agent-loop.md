---
type: Architecture
title: Bounded agent loop
description: "Agentic means a bounded model and tool loop governed by application policy, not autonomous multi-agent behavior."
tags: [agent, loop, runs, limits]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
status: stable
---

The agent runtime coordinates one run: build context, call the provider, and if the model requests tools, execute them through the pipeline, append results, and continue until a final answer or a limit.

## Limits (configured)
Max tool rounds, max tool executions, max wall-clock time, per-tool timeout, max output size, max transient retries. On a limit the run stops safely and tells the user why.

## Run states
received, context_building, model_running, tool_policy_check, awaiting_approval, tool_running, continuing_model, completed, failed, cancelled. Transitions come from one validated table and are persisted with timestamps.

## Restart and resume
- Runs left in transient states are reconciled at boot and marked interrupted. Side effects are never replayed automatically.
- A run awaiting approval survives a restart and resumes through the same entry point from persisted state.
- Tool calls run sequentially at first.

## Cancellation
Abort the provider request, pass the signal to tools, block new tool calls, record the final state, and say when a non-cancellable side effect may already have happened.

## Not in scope
Multi-agent societies, an LLM tool router (deterministic keyword search first), any agent framework.

# Related Concepts
- [Tool execution pipeline](tool-execution-pipeline.md): runs every model-requested tool call through
- [Provider-agnostic model layer](../decisions/provider-agnostic-models.md): calls models only through the ModelProvider contract
