---
type: Architecture
title: Tool execution pipeline
description: "Every tool call, native or MCP, passes one ordered pipeline; the model proposes and the application decides."
tags: [tools, pipeline, policy]
generated: { by: agent/mcp, at: "2026-12-03T06:53:50Z" }
status: stable
---

Order of steps for any tool call:
1. Resolve the tool ID in the registry.
2. Validate arguments against the schema.
3. Check the tool is enabled.
4. Check caller and permission scope.
5. Evaluate risk policy (allow, require_approval, deny).
6. Create an approval and pause if required.
7. Record execution intent with an idempotency key.
8. Execute with timeout and cancellation.
9. Validate and normalize the result, cap its size, label it as untrusted data.
10. Persist the result and audit record.
11. Return it to the model.

Rejections (unknown tool, bad arguments, disabled, denied) go back to the model as safe tool errors so it can recover. Internal details stay in logs. MCP tools use the same path, and unconfigured MCP tools default to high risk.

## Registry stage (from ADR-0021, P3-02)
- Steps 1 and 3 use the read-only `ToolCatalog` in `packages/tool-registry`: `resolve(id)` returns metadata plus implementation, including disabled tools, so the pipeline can give a precise rejection. The runtime never holds the write side (`register`, `setEnabled`). A `resolve` result is a snapshot: the pipeline must check `enabled` again as late as possible, right before execute, because a tool can be disabled mid-run.
- Step 2 is `ToolImplementation.parseInput`, which returns a branded `ValidatedInput`: the deep-cloned, frozen output of the schema (defaults, coerce and transforms applied). `execute` accepts only that brand. The pipeline must call `parseInput` and never cast. The approval hash (step 6) must cover this parsed value. A `ValidatedInput` is replayable, so single use of an approval is enforced by the pipeline, not by the registry.
- Step 4 reads `metadata.permissions`; `system.execute` cannot be registered.
- The tool receives a `ToolContext` with `runId`, `conversationId`, `signal`, `logger` and `clock` only (logger and clock are frozen facades). `idempotencyKey` is deliberately not in it (decided in P3-03).
- `listForModel` requires `grantedPermissions` (default deny) and returns enabled, permission-eligible tools as `{ name (the tool ID), description, inputSchema }`. Risk, permissions and timeout are never shown to the model. `search` and `list` default to open, so the model-facing search tool (P3-06) must pass `enabledOnly` and `grantedPermissions`.
- Step 9: a result over 1,000,000 characters throws `ToolOutputError` with reason `output_too_large`, and any `ToolOutputError` is a tool failure, not bad arguments. That cap is per result; the pipeline also caps the total kept per run.

## Pipeline stage (from ADR-0022, P3-03)
Code: `packages/agent-runtime/src/tool-execution/` (not tool-registry, which bans Node built-ins; the pipeline needs `node:crypto` in `argument-hash.ts`). Tested with scripted tools only (unit tests and one integration test on real SQLite). Since P3-04 the loop calls the executor and the server composes it when a registry is passed (empty in production until P3-07). Wired at P3-03: the `toolExecutions` repository and the startup reconcile.
- Chain of Responsibility via `createToolExecutor(deps, options?)`, in this order: resolve (the name must be in `scope.offeredToolIds` and the catalog) -> parse (object check, then `parseInput`; a throwing parser is `invalid_arguments`) -> enabled (snapshot) -> permissions -> policy (a throwing gate, or one that returns anything but a known decision, is `policy_denied`; the gate gets a deep-frozen copy of the parsed input) -> P5 approval slot (empty) -> final guard (`steps/final-guard.ts`: re-hash of the parsed input gives a `rejected`/`invalid_arguments` row on mismatch, abort check gives a `cancelled` row, live enabled re-check gives a `rejected`/`disabled` row, intent row insert, single-use wrap; no await before execute) -> execute with limits (`execute-with-limits.ts`) -> normalize and frame (`frame-tool-result.ts`) -> persist (`complete`).
- The policy gate is injected (P5-01, ADR-0037): `PolicyGate.evaluate` returns a known decision with a closed reason code, and anything else is `deny` with `policy_error`. `createDefaultPolicyGate` is gone; a missing gate denies everything. `require_approval` is a hard stop until P5-03: the call is rejected, never runs, and its row stores `policy_decision` and `policy_reason`. `grantedPermissions` come from the caller and the same set feeds `listForModel`.
- The loop (P3-04) builds a `ToolCallScope` per call (runId, conversationId, callOrdinal, signal, offeredToolIds, grantedPermissions, resultBudget) and creates one `ResultBudget` per run. `callOrdinal` must be a positive safe integer or `execute` throws `ToolPipelineError`.
- Idempotency key `${runId}:${callOrdinal}` (at most 100 characters), not from the provider call id. A duplicate is the fixed rejection `duplicate_call`: no second row, never re-executed, never replayed, and it wins over the other final-guard rejections.
- Argument hash: SHA-256 over `anton.tool-args.v1` newline + toolId + newline + `canonicalJson(parsed output)`, recomputed at the final guard. `ValidatedInput` is single use (`SingleUseAlreadyTakenError` on a second take).
- `tool_executions` keeps IDs, hash, sizes and statuses only (no arguments, results or error text). Statuses: running, succeeded, rejected, failed, timed_out, cancelled, interrupted. Startup reconcile order: tool executions, then runs, then messages; running rows become interrupted and are never replayed.
- Execution: timeout through a scheduler plus abort, one-shot latch. A tool that ignores abort is abandoned and recorded timed_out (`countAbandonedExecutions()` counts the unsettled ones). A thrown error is `failed` with `tool_threw` (sanitized class name only, through one shared `readErrorClass`). Run abort is `cancelled`.
- Results are framed as untrusted data (see requirements/untrusted-content-handling): 20,000 characters per result and 200,000 per run, both counted on the escaped payload, through one `ResultBudget` per run. Fixed model-visible failure texts are in `rejection-texts.ts`; argument issue lines are sanitized because the parser may be hand-built or MCP.
- `execute` never rejects for model- or tool-caused problems. `ToolPipelineError("intent_not_recorded")` is thrown when an intent or terminal row cannot be stored, when the key is over 100 characters, or when the call ordinal is invalid; no tool runs. A persist failure after execution is logged and the outcome is still returned.
- Known residual risks: an abandoned tool keeps running with invisible late side effects; no per-identity limits until P5-06; model compliance with the frame label is unobserved.

## Caller stage (from ADR-0023, P3-04)
The bounded loop (architecture/agent-loop, decisions/bounded-agent-loop) now calls the pipeline: one call at a time per round, a fresh callOrdinal per call, one ResultBudget per run, no retry of a tool call, no new tool after a cancel. The server composes the executor when a registry is passed (empty in production until P3-07). Tool events carry facts only (callOrdinal, toolId or null, executionId, durationMs, outcome).

## Adapter obligations (from ADR-0010, P1-06)
The gateway adapter delivers bounded, faithfully represented tool calls and authorizes nothing. The P3 runtime and the P5 policy and approval layers must still:
- Resolve each call's name against the set offered in THIS turn by exact match. An unknown name becomes an error result without echoing the model's string.
- Act only after `done` with finish reason `tool_calls`, from the validated `tool-call-complete` events, never from `tool-call-delta`.
- Keep call ids unique per conversation (the adapter checks only per response).
- Validate arguments with strict per-tool Zod schemas, no passthrough, and never `Object.assign` or merge onto arguments.
- Hash canonically with an iterative walk over the validated object, so the approved value is the executed value.
- Reject NUL, control characters and lone surrogates in path-like and identifier arguments (the adapter checks only JSON validity and number representability).
- Frame tool results and displayed deltas as untrusted.
- Not persist or replay model-provided names or ids that failed the offered-set check.
- Validate structured-output JSON against the requested schema.
- Never take approvals or policy from model output.
- Not retry after the first text-delta of a stream (ADR-0009).

# Related Concepts
- [Approval integrity](../requirements/approval-integrity.md): pauses for approvals bound to exact arguments
- [Untrusted content handling](../requirements/untrusted-content-handling.md): labels tool results as untrusted data
- [IBM gateway adapter: tool calling and structured output (P1-06)](../decisions/gateway-adapter-tool-calling.md): the adapter side of these obligations
- [Tool definition and registry (P3-02)](../decisions/tool-definition-and-registry.md): the registry, catalog and context contract behind steps 1 to 4
- [Tool execution pipeline (P3-03)](../decisions/tool-execution-pipeline.md): the decision record for the pipeline stage
