# P3-08 — Tool activity in the UI

**Phase:** 3 · **Depends on:** P3-04, P2-07 · **Size:** S

## Goal
The user can see when Anton is using tools. This completes the Phase 3 milestone.

## Scope
- Render `tool.requested`, `tool.started` and `tool.completed` as compact activity rows inside the assistant turn: tool name, status (running, done, failed, rejected), duration.
- Expandable details: arguments and a truncated result preview. Both are redacted with the same rules as the logs.
- Persisted tool activity is rendered when a conversation is reopened, from stored messages and executions.
- A generic "working…" indicator for the model-running state. Do not show reasoning.
- Accessible status labels, no color-only meaning, reduced-motion respected.

## Out of scope
Approval cards (P5-04).

## Design
- Pure presentational `ToolActivity` component fed by the `useRun` state. History and live views share the same component.

## Tasks
- [x] Extend `useRun` for tool events.
- [x] Build the component and tests (live sequence, failed tool, rejected tool, reopened conversation).
- [x] Add the Phase 3 manual checklist to the README.
- [ ] Manual browser check: ask for the time, watch the activity row, reload and confirm it persists (user).

## Acceptance criteria (phase 3 gate)
- Model can request a registered tool; invalid arguments are rejected; results return to the model.
- The loop stops at configured limits.
- Tool executions are auditable (persisted records).
- Tool activity is visible live and after a reload.
- Tests, typecheck and lint are green; docs updated.

## Verification
Manual: ask for the time, watch the activity row, reload and confirm it persists.

Spec refs: §10.5, FR-003, §15 Phase 3.

## Inherited from P3-04 ([ADR-0023](../../adr/0023-bounded-agent-loop.md))
- The events `tool.requested`, `tool.started` and `tool.completed` exist and carry facts only (`callOrdinal`, `toolId` or null, `executionId`, `durationMs`, `outcome`). The web reducer ignores them today (they only advance `lastSeq`). `callOrdinal` pairs the three events of one call.
- Arguments and a result preview (see Scope) are in neither the events nor `tool_executions`, which hold hashes and sizes only (ADR-0022). Decide the source before building the expandable details, for example the stored assistant row (`toolCalls`) and the stored tool row (the framed result), and apply the log redaction rules.
- Persisted activity after a reload comes from stored rows: an assistant row with tool calls, tool rows with `toolExecutionId`, `callOrdinal` and `outcome` in their metadata, and `tool_executions`. The history loader drops empty completed assistant rows and `tool` rows today.
- `limitReached` is stored in the final message metadata and is not in the message DTOs. A limit badge needs a DTO field, or a run column and a migration.

## Decisions ([ADR-0027](../../adr/0027-tool-activity-ui.md))
- Arguments and result previews come from the stored rows through new `toolCalls` and `toolResult` fields of the message DTO, redacted with the model-request redactor and cut to 2000 characters on the server. `tool_executions` is unchanged.
- The limit badge is not done (it needs another DTO field with no other use).
