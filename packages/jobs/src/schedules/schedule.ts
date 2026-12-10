import { z } from "zod";

export const SCHEDULE_KINDS = ["once", "cron", "interval"] as const;
export type ScheduleKind = (typeof SCHEDULE_KINDS)[number];

export const CATCH_UP_POLICIES = ["run_once", "skip"] as const;
export type CatchUpPolicy = (typeof CATCH_UP_POLICIES)[number];

export const PAUSE_REASONS = ["user", "dead_letters"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];

/** The only handler type of this PRD: a reminder notification and nothing else. */
export const REMINDER_JOB_TYPE = "schedule.reminder";

export const MAX_REMINDER_MESSAGE_CHARS = 500;
export const MAX_CRON_CHARS = 100;
export const MAX_TIMEZONE_CHARS = 64;
/** Bounds how often a schedule can fire, so a mistake or an injected request cannot flood. */
export const MIN_INTERVAL_MINUTES = 5;
export const MAX_INTERVAL_MINUTES = 525_600;
export const MAX_ACTIVE_SCHEDULES = 50;
/** A one-off further ahead than this is almost certainly a mistake. */
export const MAX_RUN_AT_AHEAD_DAYS = 5 * 365;
/** A one-off that is at most this late still fires under the `skip` policy. */
export const ONCE_GRACE_MS = 24 * 60 * 60 * 1000;
/** Consecutive dead-lettered jobs after which a schedule pauses itself. */
export const DEFAULT_PAUSE_AFTER_DEAD_LETTERS = 3;

export type ScheduleErrorCode =
  | "invalid_input"
  | "invalid_cron"
  | "invalid_timezone"
  | "interval_too_short"
  | "run_at_in_past"
  | "run_at_too_far"
  | "limit_reached"
  | "not_found"
  | "nothing_to_resume"
  | "corrupt_row";

/** A closed code and a fixed message. Never carries the reminder text or an expression. */
export class ScheduleError extends Error {
  constructor(
    readonly code: ScheduleErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ScheduleError";
  }
}

// Newline and tab are fine in a reminder; other control characters are not.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u2028\u2029]/;

export const reminderMessageSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_REMINDER_MESSAGE_CHARS)
  .refine((text) => !CONTROL_CHARS.test(text));

/** What a schedule is, as stored. `message` is user text: never log it or write it to an audit row. */
export interface Schedule {
  readonly id: string;
  readonly kind: ScheduleKind;
  /** The ISO instant (once), the 5-field cron text (cron) or the minutes (interval). */
  readonly expression: string;
  readonly timezone: string;
  readonly message: string;
  readonly enabled: boolean;
  readonly catchUp: CatchUpPolicy;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  /** When the schedule was last resumed: reminder jobs for slots before it are stale. */
  readonly resumedAt: string | null;
  readonly consecutiveDeadLetters: number;
  readonly pauseReason: PauseReason | null;
  readonly createdByRunId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface NewSchedule {
  readonly kind: ScheduleKind;
  readonly expression: string;
  readonly timezone: string;
  readonly message: string;
  readonly catchUp: CatchUpPolicy;
  readonly nextRunAt: string;
  readonly createdByRunId: string | null;
}

/** The payload of a reminder job: ids and a time only. The text is read from the schedule. */
export const reminderJobPayloadSchema = z.strictObject({
  scheduleId: z.string().min(1).max(64),
  plannedAt: z.iso.datetime(),
});
export type ReminderJobPayload = z.infer<typeof reminderJobPayloadSchema>;

/** One idempotency key per schedule slot: a restart or a second tick cannot queue it twice. */
export function slotKey(scheduleId: string, plannedAt: string): string {
  return `${scheduleId}:${plannedAt}`;
}
