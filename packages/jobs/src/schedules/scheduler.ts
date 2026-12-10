import type { Clock } from "@anton/domain";
import { JobIdempotencyConflictError } from "../job.js";
import type { JobQueue } from "../job-queue.js";
import { dueSlots } from "./next-run.js";
import {
  ONCE_GRACE_MS,
  REMINDER_JOB_TYPE,
  slotKey,
  type ReminderJobPayload,
  type Schedule,
} from "./schedule.js";
import type { ScheduleStore } from "./schedule-store.js";

export const DEFAULT_TICK_INTERVAL_MS = 15_000;
/** A slot older than this when the tick sees it counts as missed (downtime), not as on time. */
export const DEFAULT_MISSED_AFTER_MS = 2 * 60_000;
/** Schedules handled per tick; the rest are due next tick, so a tick has bounded work. */
const MAX_DUE_PER_TICK = 20;
const REMINDER_MAX_ATTEMPTS = 3;

export interface TickResult {
  readonly enqueued: number;
  /** The slot already had its job (a restart or a second tick): nothing was queued again. */
  readonly duplicates: number;
  /** Missed slots dropped by the `skip` policy, and slots jumped over by `run_once`. */
  readonly skipped: number;
}

export interface Scheduler {
  /** One pass. Safe to call twice or after a restart: a slot is enqueued at most once. */
  tick(): TickResult;
  start(): void;
  stop(): void;
}

export interface SchedulerOptions {
  readonly store: ScheduleStore;
  readonly queue: JobQueue;
  readonly clock: Clock;
  readonly tickIntervalMs?: number;
  readonly missedAfterMs?: number;
  /** Closed codes only (never a message). */
  readonly onError?: (code: string) => void;
}

/**
 * The scheduler only enqueues (ADR-0053). The job's idempotency key is the schedule id plus the
 * planned slot, so enqueue-then-advance is safe to repeat: a crash between the two, a second
 * tick or a second process finds the job already there. Advancing is a compare-and-swap on the
 * planned time, so a schedule paused or deleted in between is left alone.
 */
export function createScheduler(options: SchedulerOptions): Scheduler {
  const { store, queue, clock } = options;
  const tickMs = options.tickIntervalMs ?? DEFAULT_TICK_INTERVAL_MS;
  const missedAfterMs = options.missedAfterMs ?? DEFAULT_MISSED_AFTER_MS;
  let timer: NodeJS.Timeout | undefined;

  function handle(
    schedule: Schedule,
    now: Date,
    totals: { -readonly [K in keyof TickResult]: TickResult[K] },
  ): void {
    if (schedule.nextRunAt === null) return;
    const planned = new Date(schedule.nextRunAt);
    const { latestDue, next, dueCount } = dueSlots(schedule, planned, now);
    const late = now.getTime() - latestDue.getTime() > missedAfterMs;
    // Slots before the latest one were passed over under both policies: one catch-up at most.
    totals.skipped += dueCount - 1;
    const nextRunAt = next === undefined ? null : next.toISOString();
    // A one-off has no next slot, so dropping it silently loses it: it still fires up to a day late.
    const onceWithinGrace =
      schedule.kind === "once" && now.getTime() - latestDue.getTime() <= ONCE_GRACE_MS;
    if (late && schedule.catchUp === "skip" && !onceWithinGrace) {
      totals.skipped += 1;
      store.advance(schedule.id, schedule.nextRunAt, { nextRunAt, lastRunAt: null });
      return;
    }
    const payload: ReminderJobPayload = {
      scheduleId: schedule.id,
      plannedAt: latestDue.toISOString(),
    };
    const result = queue.enqueue({
      type: REMINDER_JOB_TYPE,
      payload,
      idempotencyKey: slotKey(schedule.id, payload.plannedAt),
      maxAttempts: REMINDER_MAX_ATTEMPTS,
      replaySafe: true,
    });
    if (result.created) totals.enqueued += 1;
    else totals.duplicates += 1;
    store.advance(schedule.id, schedule.nextRunAt, { nextRunAt, lastRunAt: payload.plannedAt });
  }

  function tick(): TickResult {
    const now = clock.now();
    const totals = { enqueued: 0, duplicates: 0, skipped: 0 };
    for (const schedule of store.due(now, MAX_DUE_PER_TICK)) {
      try {
        handle(schedule, now, totals);
      } catch (error) {
        // One bad schedule must not stop the others. A conflict means the slot key was used with
        // another payload, which only a bug or a tampered row can cause: do not retry it forever.
        options.onError?.(
          error instanceof JobIdempotencyConflictError ? "slot_conflict" : "schedule_tick_failed",
        );
      }
    }
    return totals;
  }

  return {
    tick,
    start() {
      if (timer !== undefined) return;
      timer = setInterval(() => {
        try {
          tick();
        } catch {
          options.onError?.("scheduler_tick_failed");
        }
      }, tickMs);
      timer.unref();
      try {
        tick();
      } catch {
        options.onError?.("scheduler_tick_failed");
      }
    },
    stop() {
      if (timer !== undefined) clearInterval(timer);
      timer = undefined;
    },
  };
}
