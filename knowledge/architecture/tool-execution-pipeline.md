---
type: Architecture
title: Tool execution pipeline
description: "Every tool call, native or MCP, passes one ordered pipeline; the model proposes and the application decides."
tags: [tools, pipeline, policy]
generated: { by: claude-code/sonnet-5-5, at: "2026-11-26T23:05:45Z" }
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

# Related Concepts
- [Approval integrity](../requirements/approval-integrity.md): pauses for approvals bound to exact arguments
- [Untrusted content handling](../requirements/untrusted-content-handling.md): labels tool results as untrusted data
