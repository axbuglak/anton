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
- [ ] Extend `useRun` for tool events.
- [ ] Build the component and tests (live sequence, failed tool, rejected tool, reopened conversation).
- [ ] Add the Phase 3 manual checklist to the README.

## Acceptance criteria (phase 3 gate)
- Model can request a registered tool; invalid arguments are rejected; results return to the model.
- The loop stops at configured limits.
- Tool executions are auditable (persisted records).
- Tool activity is visible live and after a reload.
- Tests, typecheck and lint are green; docs updated.

## Verification
Manual: ask for the time, watch the activity row, reload and confirm it persists.

Spec refs: §10.5, FR-003, §15 Phase 3.
