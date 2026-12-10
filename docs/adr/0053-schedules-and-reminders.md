# ADR-0053: Schedules and reminders

- Status: Accepted
- Date: 2026-12-10

## Context

P7-02 adds user schedules (one-off, cron, interval) that enqueue jobs at the right time. The scheduler must survive restarts without double-enqueueing, handle time zones and DST, and Anton may only suggest a schedule: the user activates it (spec 13.6). The first handler type only sends a reminder notification.

## Decision

- **Table** `schedules` (migration 0014): kind (`once`, `cron`, `interval`), expression (ISO instant, five cron fields, or whole minutes), IANA timezone, `message` (user text), `enabled`, `catch_up` (`run_once` or `skip`), `next_run_at`, `last_run_at`, a consecutive dead-letter counter and a pause reason. A CHECK ties `enabled` to `pause_reason`. IDs are `sch_` ULIDs (new `IdPrefix`).
- **Scheduler only enqueues.** `createScheduler.tick()` takes due schedules, enqueues one `schedule.reminder` job per slot with idempotency key `<scheduleId>:<plannedAt>`, then advances `next_run_at` with a compare-and-swap on the planned time. Enqueue before advance: a crash in between, a second tick or a second process finds the job already there (the queue returns `created: false`, counted as a duplicate), so a slot is queued at most once. A `JobIdempotencyConflictError` (same key, different payload) can only come from a bug or a tampered row: it is reported as `slot_conflict` and the schedule is left for the next tick. A paused or deleted schedule fails the compare-and-swap and is left alone.
- **Injected `Clock`** everywhere; tests use a fake clock and no sleeps.
- **Missed runs.** After downtime the slots between the planned one and now are collapsed. `run_once` enqueues the latest missed slot once; `skip` drops slots older than a 2 minute grace and moves to the next future slot. Intervals skip ahead arithmetically; cron walks are capped at 5000 slots and then jump to the first slot after now. Resuming a paused repeating schedule restarts from now (no burst).
- **Library.** `cron-parser` 5.10.7 (one dependency, `luxon`), pinned exactly, in `packages/jobs` only. Node's `Intl` can format a zone but cannot enumerate cron slots across DST. Version 5.5.0 was tried first and skips the whole spring-forward day for `0 9 * * *`; 5.10.7 (and 5.0.3, 4.9.0) do not, so the pin is deliberate and covered by DST tests. Behaviour verified with the fake clock in `Europe/Berlin`: a slot inside the skipped hour fires once that day (moved to the next valid time), a slot in the repeated hour fires once, an hourly schedule is spaced exactly one hour in UTC across both changes. Only five fields are accepted (no seconds, no `@` aliases) so the minimum interval cannot be bypassed.
- **Bounds.** Message at most 500 characters without control characters, at least 5 minutes between fires (also checked on 12 sampled cron slots), at most 50 schedules (count and insert in one transaction), reminder jobs get 3 attempts.
- **Handler.** `createReminderHandler` reads the message from the schedule at fire time (the job payload holds the schedule id and planned time only), skips quietly when the schedule is gone or paused, and calls the `ReminderNotifier` port once per job through the effect guard (`runChecked`, at least once, ADR-0051). The default notifier is a no-op: P7-05 supplies Telegram or push. The handler makes no tool call and acts on nothing else.
- **Dead letters.** `createScheduleDeadLetterHook` is chained into the worker's `onDeadLetter`: each dead-lettered reminder increments the schedule's counter, a success resets it, and at 3 consecutive dead letters the schedule is paused with reason `dead_letters`. The user resumes it.
- **Tools** (`apps/server/src/tools/schedule-tools.ts`): `schedule.create` (medium, permission `schedule.write`), `schedule.cancel` (medium, same permission) and `schedule.list` (low, no permission; messages come back as an 80 character preview).
- **Approval.** `schedule.write` is a new permission, added to the per-call grantable set next to `files.write` and `memory.write`. It is never in a run's grant, so the permission step marks the call `pendingGrant` and only a consumed approval for that exact call can run it (ADR-0038, ADR-0039). The approval is bound to the tool and the SHA-256 of the canonical parsed arguments, single use, with expiry; the stored summary shows type, timezone and a message length, never the text. If the stored call is altered after the approval was requested, the re-hash fails and nothing runs (tested). `execute` re-validates everything: the hash proves the arguments are unchanged, not that they are valid. `schedule.create` stores an already active schedule because the approval IS the activation; there is no model-reachable way to create one otherwise (the service is not exposed to the model except through these tools).
- **Privacy.** The reminder text is never logged, never in a job payload and never in an audit row or approval summary. Errors are closed codes with fixed text.

## Review hardening

- **Bounded work.** `dueSlots` walks at most 100 slots, then jumps to the latest slot with one backward parse (`hasPrev`), so a 3-year gap costs a handful of parses per schedule, not thousands. A tick handles at most 20 due schedules; the rest are picked up on the next tick. Tested by counting parser calls, not time.
- **Pause and resume.** `schedule.pause` and `schedule.resume` are medium risk with `schedule.write` and the same approval summary as cancel, so a schedule paused after 3 dead letters can be recovered. Resume clears the dead-letter counter, sets `resumed_at` and is refused when 50 active schedules exist. Paused schedules do not count toward the cap.
- **Stale slots.** A reminder job whose planned slot is before the schedule's `resumed_at` or `last_run_at` is skipped (closed code `stale_slot`, no message), so pause then resume cannot fire an old slot.
- **Time zones.** Only canonical names from `Intl.supportedValuesOf("timeZone")` plus `UTC`, case-sensitive. Offsets such as `+05:00`, `EST5EDT` and `europe/berlin` are refused.
- **One-offs.** Under `skip`, a one-off at most 24 hours late still fires once, because it has no next slot to move to. Later than that it is dropped. `runAt` more than 5 years ahead is refused.
- **Untrusted preview.** `schedule.list` returns `messagePreview`, text written by an earlier model request or the user. It is untrusted data: the tool description says so, and P7-05 and any UI must render it as plain text and never as an instruction.

## Alternatives

Implement cron arithmetic by hand with `Intl` (error prone around DST); a larger date library (more surface); a pending-activation state with a separate user step (the approval flow already is that step); put the message in the job payload (copies user text into the queue and its retries).

## Consequences

Adds one dependency. Reminders need P7-05 to reach the user: until then they succeed silently. A server that is down over a slot fires it late (`run_once`) or drops it (`skip`). `once` schedules keep their row after firing (`next_run_at` NULL) until deleted. No UI yet for pausing or resuming: the service supports it and a later PRD adds the route.
