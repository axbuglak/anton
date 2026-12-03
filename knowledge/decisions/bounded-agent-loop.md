---
type: Decision
title: Bounded agent loop (P3-04)
description: "runAgent is a plain function with ports and an explicit LoopState; limits stop a run as completed with a fixed notice and reason limit_reached, the wall clock is soft, retries are opt-in, tool events carry facts only, and tool exchanges stay out of prompt history until P3-05."
tags: [agent-loop, p3-04, limits, tools, events, cancellation, security, runs]
generated: { by: agent/mcp, at: "2026-12-03T06:54:18Z" }
status: stable
---

ADR-0023. Verified with scripted ports, the fake provider and a real SQLite database only (see the completion report for counts). The real gateway never ran a tool round trip. The production registry is empty until P3-07, so a production run offers no tools and makes one model call. `pnpm dev:fake` registers the dev-only `dev.echo` tool (`/echo <text>`, `/loop`) and `infrastructure/scripts/p3-04-tool-flow.sh` drives it with curl.

## Decisions
- Structure: `runAgent(input, deps)` in `packages/agent-runtime/src/loop/`, a plain function over an explicit `LoopState`, returning a `LoopOutcome` (`completed`, `failed`, `cancelled`). It never throws for a model or tool problem (only `RangeError` for invalid limits) and never writes a terminal run state: `settle` in `apps/server/src/application/settle-run.ts` stays the only terminal writer. A port fault or bug becomes `failed` with cause `internal`.
- Ports (injected, server adapters): `ModelTurn` (`createModelTurn` over `consumeStream`), `ToolCatalog`, `ToolExecutor` (the P3-03 pipeline), `TranscriptPort`, `RunStatePort`, `LoopEvents` (`createLoopPorts` in `loop-ports.ts`, which writes through first and then updates the `RunContext` mirror), `Clock`, `Scheduler`. With no registry the server uses `NO_TOOLS_CATALOG` and `NO_TOOLS_EXECUTOR`.
- Limits (env, validated by `assertValidLimits` with shared `AGENT_LIMIT_RANGES`): `ANTON_AGENT_MAX_TOOL_ROUNDS` 8 (1 to 32), `ANTON_AGENT_MAX_TOOL_EXECUTIONS` 16 (1 to 128), `ANTON_AGENT_MAX_WALL_CLOCK_MS` 300000 (1000 to 600000), `ANTON_AGENT_MAX_TRANSIENT_RETRIES` 0 (0 to 3, opt-in), `ANTON_TOOL_MAX_RESULT_CHARS` 20000, `ANTON_RUN_RESULT_BUDGET_CHARS` 200000 (to 2000000). The result-chars ceiling is 400,000 (`MAX_CONFIGURED_TOOL_RESULT_CHARS` in `app-config.ts`), below the registry's 1,000,000, so a stored tool row fits the message size limit even after the message JSON escapes the framed text a second time. Defaults are unmeasured guesses. Limits apply with or without a registry.
- Limit stop: the run ends `completed`, finish reason `stop`, transition reason `limit_reached`, message metadata `limitReached: max_tool_rounds | max_tool_executions | max_wall_clock`, and the text is the model's last words plus a fixed notice (`buildLimitNotice`, no model call, fixed words and configured numbers only, cut to fit 100,000 characters). Not `failed`: a limit is not an error, it would need a new client-visible error code (ADR-0014 contract) and would hide the partial answer. Refused round calls are not persisted or executed.
- Wall clock is soft: checked at the top of each pass and before each tool call only. Hard bounds are tool `timeoutMs`, the adapter stream caps and `MAX_RUN_DURATION_MS` (11 minutes), which aborts the run signal.
- Retry: only a retryable `failed` result with no output produced and `retriesUsed < maxTransientRetries`, after 1000 ms (`RETRY_DELAY_MS`). Default 0 because the gateway adapter already retries (`IBM_GATEWAY_MAX_RETRIES`) and stacking multiplies billed requests. Failed-attempt usage is summed. Tool calls are never retried (side effects, `duplicate_call`); the model may call again with a new ordinal.
- Malformed (`failed`, `malformed-response`): a `tool_calls` finish with no calls, calls when nothing was offered, a repeated provider call id, more than 32 calls, an empty answer, an unknown finish reason. Unknown tool or bad arguments are tool results, not malformed.
- Events: `tool.requested` (`messageId`, `callOrdinal`, `toolId`), `tool.started` (`callOrdinal`, `toolId`), `tool.completed` (`callOrdinal`, `toolId`, `executionId`, `durationMs`, `outcome`). Facts only, never arguments, results or the provider call id. `toolId` is the registry id only for an offered tool, else null. `run.failed` and `run.cancelled` carry `messageId` of the open message or null. New transition reasons: `tool_calls_requested`, `tools_started`, `tools_finished`, `limit_reached`. The run moves `model_running` -> `tool_policy_check` -> `tool_running` -> `continuing_model` per round (all edges existed in ADR-0020).
- Transcript per round: the assistant row settled `complete` with text and `toolCalls` (metadata `providerId`, `finishReason: tool_calls`, `round`, `usage`), one `tool` row per executed call with the framed untrusted result (metadata `toolExecutionId`, `callOrdinal`, `outcome`), then a new streaming placeholder. An assistant message with tool calls and no text goes to the gateway as `content: null` (unverified).
- Prompt history: tool exchanges are excluded from `buildHistory` in P3-04 (a half exchange is rejected by providers). P3-05 re-includes them as atomic units, only when every call has its result row.
- Cancel: checked at the top of each pass, before a round is stored, before each call and after each call returns. No tool starts after abort. A cancel mid-tool leaves no open message (`run.cancelled` has `messageId: null`). A cancel between rounds leaves an empty cancelled placeholder. The deadline aborts the same signal and is settled as a `timeout` failure with reason `deadline_exceeded`.
- Crash windows (mid-round, between rounds, mid-model-call) need no new recovery: startup reconcile of ADR-0020 and ADR-0022 handles them and replays nothing.
- Privacy: events, logs and audit rows carry ids, counts, enums and durations only. `run-outcome.ts` was removed (the outcome type lives in the loop).

## Known residual risks
- A stored round can have fewer tool rows than calls after a cancel, limit or crash mid-round. Consumers include an exchange only when fully answered (P3-05).
- The history window counts raw rows before filtering, so tool use shrinks the effective context (P3-05).
- A cancel between rounds leaves an empty cancelled placeholder row. Abandoned tools keep running. No single-instance guard on the database. Limit defaults are guesses. No UI badge for `limit_reached` (needs a DTO field or a run column and migration). The soft wall clock can overrun by one model call plus one tool call.

## Known unverified (live-checks.md, P3-04 table)
`content: null` with tool calls, consecutive tool results, `finish_reason: tool_calls` handling, abort billing on cancel mid-tool, retry stacking, a limit stop on a real model, and whether the model respects the result frame.

# Related Concepts
- [Bounded agent loop](../architecture/agent-loop.md): The architecture view of the loop this decision implements.
- [Tool execution pipeline (P3-03)](tool-execution-pipeline.md): The loop calls the pipeline once per tool call, builds the scope and one ResultBudget per run, and maps ToolPipelineError to an internal failure.
- [Durable run state machine and startup reconciliation (P3-01)](durable-run-state-machine.md): Exercises the tool states and adds the reasons tool_calls_requested, tools_started, tools_finished and limit_reached.
- [Event contract and SSE transport (P2-03)](event-contract-and-sse.md): Adds tool.requested, tool.started and tool.completed (facts only) to the event contract.
- [Send-message use case and run lifecycle (P2-04)](send-message-use-case.md): Replaces the single model call of sendMessage with runAgent; settle stays the only terminal writer.
- [Untrusted content handling](../requirements/untrusted-content-handling.md): Tool results stay framed untrusted data in the transcript; the limit notice is fixed words only; events carry no arguments or results.
- [PRD roadmap and open items](../plan/prd-roadmap.md): P3-04 is done (mock and fake only); P3-05 and P3-08 inherit the obligations listed here.
