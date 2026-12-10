import type { EffectGuard } from "../idempotency.js";
import { effectKey } from "../idempotency.js";
import type { JobHandler } from "../handler-registry.js";
import type { JobDeadLetterNotice } from "../sqlite-job-queue.js";
import type { JobQueue } from "../job-queue.js";
import {
  REMINDER_JOB_TYPE,
  reminderJobPayloadSchema,
  type ReminderJobPayload,
} from "./schedule.js";
import type { ScheduleService } from "./schedule-service.js";
import type { ScheduleStore } from "./schedule-store.js";

/** What the notification sink receives. `message` is user text: a sink must not log it. */
export interface Reminder {
  readonly scheduleId: string;
  readonly plannedAt: string;
  readonly message: string;
}

/**
 * The port P7-05 implements (Telegram, push). The default is a no-op: a reminder that fires
 * with no sink configured is a quiet success, and nothing about its text is logged.
 */
export interface ReminderNotifier {
  notify(reminder: Reminder): Promise<void>;
}

export const NOOP_REMINDER_NOTIFIER: ReminderNotifier = { notify: () => Promise.resolve() };

export function createReminderHandler(deps: {
  readonly store: ScheduleStore;
  readonly service: Pick<ScheduleService, "recordSuccess">;
  readonly notifier: ReminderNotifier;
  readonly guard: EffectGuard;
  /** Told a closed code when a job is dropped as stale. Never the message. */
  readonly onSkip?: (code: "stale_slot", scheduleId: string) => void;
}): JobHandler<ReminderJobPayload> {
  return {
    type: REMINDER_JOB_TYPE,
    payloadSchema: reminderJobPayloadSchema,
    async run(payload, context) {
      // Deleted or paused since the slot was queued: the user's latest word wins, quietly.
      const schedule = deps.store.get(payload.scheduleId);
      if (schedule === undefined || !schedule.enabled) return undefined;
      // A slot older than the last resume or the last fired slot belongs to an earlier run of the
      // schedule (paused and resumed while this job waited): it must not notify.
      const stale =
        (schedule.kind !== "once" &&
          schedule.resumedAt !== null &&
          payload.plannedAt < schedule.resumedAt) ||
        (schedule.lastRunAt !== null && payload.plannedAt < schedule.lastRunAt);
      if (stale) {
        deps.onSkip?.("stale_slot", schedule.id);
        return undefined;
      }
      // Notification only, never a tool call. The guard stops a replayed job from notifying twice
      // when the first delivery completed before the crash.
      await deps.guard.runChecked(REMINDER_JOB_TYPE, effectKey(context.job), () =>
        deps.notifier.notify({
          scheduleId: schedule.id,
          plannedAt: payload.plannedAt,
          message: schedule.message,
        }),
      );
      deps.service.recordSuccess(schedule.id);
      return undefined;
    },
  };
}

/**
 * For the worker's `onDeadLetter`: a dead-lettered reminder counts against its schedule, and the
 * schedule pauses at the threshold. Reads only the schedule id from the stored payload.
 */
export function createScheduleDeadLetterHook(deps: {
  readonly queue: Pick<JobQueue, "get">;
  readonly service: Pick<ScheduleService, "recordDeadLetter">;
  /** Closed ids only. */
  readonly onPaused?: (scheduleId: string) => void;
}): (notice: JobDeadLetterNotice) => void {
  return (notice) => {
    if (notice.type !== REMINDER_JOB_TYPE) return;
    const parsed = reminderJobPayloadSchema.safeParse(deps.queue.get(notice.jobId)?.payload);
    if (!parsed.success) return;
    if (deps.service.recordDeadLetter(parsed.data.scheduleId)) {
      deps.onPaused?.(parsed.data.scheduleId);
    }
  };
}
