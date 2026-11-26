# P7-09 — Jobs dashboard UI

**Phase:** 7 · **Depends on:** P7-03, P7-05 · **Size:** S

## Goal
Make background work visible and controllable. This completes the Phase 7 milestone.

## Scope
- API: list jobs and schedules (filter by status and type), job detail with the attempt history, cancel, retry, pause or resume a schedule.
- UI: a Tasks view with upcoming, running, failed, and recent. Error text is shown in a safe, truncated form.
- Integration errors and failed jobs link to their notifications.
- Add the Phase 7 manual checklist to the README.

## Out of scope
Editing job payloads.

## Design
- Read models are separate DTOs. Payloads are redacted before they reach the client.

## Tasks
- [ ] Routes and DTOs with tests.
- [ ] UI with component tests.
- [ ] Manual checklist.

## Acceptance criteria (phase 7 gate)
- Jobs survive restart; duplicate events do not repeat side effects.
- Integrations can be disabled.
- Errors are visible in the UI.
- Telegram and Home Assistant security tests pass.
- Docs updated, tests green.

## Verification
Create a reminder, fail a job on purpose, cancel and retry from the UI.

Spec refs: NFR-007, §10.5, §15 Phase 7.
