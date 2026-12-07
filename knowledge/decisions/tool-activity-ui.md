---
type: Decision
title: Tool activity in the UI (P3-08)
description: "Tool calls and result previews reach the UI through the message DTOs (redacted with the model-request redactor and capped at 2000 chars on the server), rendered as plain text in a shared ToolActivity component; tool_executions stays hashes-only."
tags: [tools, p3-08, web, chat-ui, redaction]
generated: { by: agent/mcp, at: "2026-12-07T21:00:00Z" }
status: stable
---

Recorded in docs/adr/0027-tool-activity-ui.md (ADR-0027). Verified in jsdom, with a real SQLite database for the DTO mapping and the fake provider only. The manual browser check and the real tool round trip are pending.

## Decision
- Message DTOs gain `toolCalls` (assistant rows) and `toolResult` (tool rows). Previews are redacted on the server with the same redactor as the model request, then cut to 2000 characters. `tool_executions` and the events stay facts-only.
- The reducer pairs the three tool events by `callOrdinal`. Live rows get their previews from one history read after the run ends. The history loader joins results to calls and keeps activity-only assistant rows.
- `ToolActivity` renders every preview as plain text, with a text status label. A generic "Working…" line covers the model-running state. No reasoning is shown.
- The limit badge is not done: it needs a DTO field with no other use.

## Residual risks
Redaction is pattern masking, so a secret with no known shape is shown unless it is in `ANTON_REDACTION_LITERALS`.

# Related Concepts
- [Chat UI and Markdown rendering](chat-ui-and-markdown-rendering.md)
- [Tool execution pipeline](tool-execution-pipeline.md)
- [First native tools](first-native-tools.md)
