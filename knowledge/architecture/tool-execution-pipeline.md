---
type: Architecture
title: Tool execution pipeline
description: "Every tool call, native or MCP, passes one ordered pipeline; the model proposes and the application decides."
tags: [tools, pipeline, policy]
generated: { by: agent/mcp, at: "2026-12-03T01:52:04Z" }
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
- The tool receives a `ToolContext` with `runId`, `conversationId`, `signal`, `logger` and `clock` only (logger and clock are frozen facades). `idempotencyKey` (step 7) is not in it yet; P3-03 decides.
- `listForModel` requires `grantedPermissions` (default deny) and returns enabled, permission-eligible tools as `{ name (the tool ID), description, inputSchema }`. Risk, permissions and timeout are never shown to the model. `search` and `list` default to open, so the model-facing search tool (P3-06) must pass `enabledOnly` and `grantedPermissions`.
- Step 9: a result over 1,000,000 characters throws `ToolOutputError` with reason `output_too_large`, and any `ToolOutputError` is a tool failure, not bad arguments. That cap is per result; the pipeline also caps the total kept per run.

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
