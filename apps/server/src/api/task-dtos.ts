import { cleanNotificationText } from "@anton/domain";
import { NOT_MANUALLY_RETRYABLE } from "@anton/jobs";
import type { Job, JobAttempt, Schedule } from "@anton/jobs";
import { SCHEDULE_PREVIEW_CHARS, TASKS_LINK } from "@anton/shared";
import type { JobAttemptDto, JobDto, ScheduleDto } from "@anton/shared";

const MAX_EXPRESSION_CHARS = 100;

/**
 * The read model of a job. Built field by field, so a new column can never reach a client by
 * accident. NEVER the payload, the idempotency key, the lease owner or an approval id.
 */
export function toJobDto(job: Job): JobDto {
  const failed = job.status === "failed";
  return {
    id: job.id,
    type: job.type,
    status: job.status,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    scheduledAt: job.scheduledAt,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    finishedAt: job.finishedAt,
    errorCode: job.lastErrorCode,
    replaySafe: job.replaySafe,
    cancelRequested: job.cancelRequested,
    retryable:
      failed && job.replaySafe && !NOT_MANUALLY_RETRYABLE.includes(job.lastErrorCode ?? ""),
    // The dead-letter notification (ADR-0054) points at the Tasks view: an in-app path, no ids.
    ...(failed ? { notificationLink: TASKS_LINK } : {}),
  };
}

export function toAttemptDto(attempt: JobAttempt): JobAttemptDto {
  return {
    attemptNumber: attempt.attemptNumber,
    startedAt: attempt.startedAt,
    finishedAt: attempt.finishedAt,
    outcome: attempt.outcome,
    errorCode: attempt.errorCode,
  };
}

/** A fixed-format line from validated fields. The time is shown in UTC. */
function summaryOf(schedule: Schedule): string {
  switch (schedule.kind) {
    case "once":
      return `Once at ${schedule.expression}`;
    case "interval":
      return `Every ${schedule.expression} minutes`;
    case "cron":
      return `Cron ${schedule.expression.slice(0, MAX_EXPRESSION_CHARS)}`;
  }
}

/**
 * The read model of a schedule. The reminder text is user or model authored: only a short
 * preview leaves, cleaned to one line of plain text (ADR-0053 allows exactly this much).
 */
export function toScheduleDto(schedule: Schedule): ScheduleDto {
  return {
    id: schedule.id,
    kind: schedule.kind,
    summary: summaryOf(schedule),
    timezone: schedule.timezone,
    enabled: schedule.enabled,
    pauseReason: schedule.pauseReason,
    nextRunAt: schedule.nextRunAt,
    lastRunAt: schedule.lastRunAt,
    catchUp: schedule.catchUp,
    deadLetterCount: schedule.consecutiveDeadLetters,
    messagePreview: cleanNotificationText(schedule.message, SCHEDULE_PREVIEW_CHARS),
    createdAt: schedule.createdAt,
  };
}
