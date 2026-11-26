# P7-02 — Scheduling and recurring jobs

**Phase:** 7 · **Depends on:** P7-01 · **Size:** M

## Goal
User-created one-off and recurring schedules, stored durably, that enqueue jobs at the right time.

## Scope
- `schedules` table: type, cron or interval expression, timezone, payload, enabled, next run, last run.
- A scheduler tick that enqueues due jobs with an idempotency key of schedule ID plus the run time, so a restart or double tick cannot enqueue twice.
- Missed runs after downtime: a configurable policy per schedule (run once on catch-up, or skip).
- Tool `schedule.create` (reminder or periodic task), medium risk, approval required. Anton may suggest schedules, but activation needs the user (spec §13.6).
- Timezone and DST handled with a tested library, not hand-rolled.

## Out of scope
Complex calendars. Jobs that run agent loops autonomously (the first handler type is "send a reminder notification").

## Design
- The scheduler only enqueues. Execution always goes through the queue, so there is one place for retries and audit.
- A `Clock` is injected so time-dependent tests are deterministic.

## Tasks
- [ ] Migration, scheduler, next-run computation.
- [ ] Tests with a fake clock: DST transitions, missed runs, duplicate tick, disabled schedule, restart.
- [ ] The tool and its approval wiring.

## Acceptance criteria
- A reminder created in chat fires at the right time, even after a restart in between.
- No duplicate enqueue for one slot.
- Schedules can be paused and deleted.

## Verification
Create a reminder for two minutes ahead, restart the server, and confirm it fires once.

Spec refs: FR-007, §13.5, §13.6.
