import { z } from "zod";
import { cleanNotificationLink } from "@anton/domain";

// The jobs dashboard over HTTP (P7-09, ADR-0059). Read models are separate from the stored rows:
// a job's payload, its idempotency key, worker ids and any error message never appear here. The
// only free-ish text is the reminder preview, which was written by the user or an earlier model
// request: it is untrusted data and clients show it as plain text only.

export const JOB_STATUS_VALUES = [
  "queued",
  "scheduled",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export const JOB_ATTEMPT_OUTCOME_VALUES = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "lease_expired",
  "awaiting_approval",
] as const;
export const SCHEDULE_KIND_VALUES = ["once", "cron", "interval"] as const;
export const SCHEDULE_CATCH_UP_VALUES = ["run_once", "skip"] as const;
export const SCHEDULE_PAUSE_REASON_VALUES = ["user", "dead_letters"] as const;

export const MAX_TASK_LIST_LIMIT = 100;
export const DEFAULT_TASK_LIST_LIMIT = 30;
export const MAX_SCHEDULE_LIST = 200;
export const SCHEDULE_PREVIEW_CHARS = 80;

const JOB_ID_PATTERN = /^job_[A-Za-z0-9]{1,64}$/;
const SCHEDULE_ID_PATTERN = /^sch_[A-Za-z0-9]{1,64}$/;
const JOB_TYPE_PATTERN = /^[a-z0-9_.-]{1,64}$/;
const ERROR_CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

export const jobIdSchema = z.string().regex(JOB_ID_PATTERN);
export const scheduleIdSchema = z.string().regex(SCHEDULE_ID_PATTERN);
export const jobTypeValueSchema = z.string().regex(JOB_TYPE_PATTERN);

const isoSchema = z.string().max(40);

/** The notification a failed job raised points here: the in-app Tasks view. */
export const TASKS_LINK = "/tasks";

export const jobDtoSchema = z.strictObject({
  id: jobIdSchema,
  type: jobTypeValueSchema,
  status: z.enum(JOB_STATUS_VALUES),
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().min(1),
  scheduledAt: isoSchema,
  createdAt: isoSchema,
  updatedAt: isoSchema,
  finishedAt: isoSchema.nullable(),
  /** A closed code (`handler_failed`, ...). Never a message. */
  errorCode: z.string().regex(ERROR_CODE_PATTERN).nullable(),
  /** False: a crash never runs it again, because it may have acted. */
  replaySafe: z.boolean(),
  cancelRequested: z.boolean(),
  /** The server's verdict: whether Retry would be accepted now (it can still refuse). */
  retryable: z.boolean(),
  /** An in-app path of the notification a failed job raised. Absent for other jobs. */
  notificationLink: z
    .string()
    .refine((link) => cleanNotificationLink(link) === link)
    .optional(),
});
export type JobDto = z.infer<typeof jobDtoSchema>;

export const jobAttemptDtoSchema = z.strictObject({
  attemptNumber: z.number().int().min(1),
  startedAt: isoSchema,
  finishedAt: isoSchema.nullable(),
  outcome: z.enum(JOB_ATTEMPT_OUTCOME_VALUES),
  errorCode: z.string().regex(ERROR_CODE_PATTERN).nullable(),
});
export type JobAttemptDto = z.infer<typeof jobAttemptDtoSchema>;

export const jobDetailDtoSchema = z.strictObject({
  job: jobDtoSchema,
  attempts: z.array(jobAttemptDtoSchema).max(50),
});
export type JobDetailDto = z.infer<typeof jobDetailDtoSchema>;

export const jobListSchema = z.strictObject({
  items: z.array(jobDtoSchema),
  hasMore: z.boolean(),
  /** The id to pass as `before` for the next page, or null at the end. */
  nextBefore: jobIdSchema.nullable(),
});
export type JobList = z.infer<typeof jobListSchema>;

const STATUS_LIST = z
  .string()
  .max(120)
  .transform((text) => text.split(","))
  .pipe(z.array(z.enum(JOB_STATUS_VALUES)).min(1).max(JOB_STATUS_VALUES.length));

export const jobListQuerySchema = z.strictObject({
  /** One status or a comma separated list. */
  status: STATUS_LIST.optional(),
  type: jobTypeValueSchema.optional(),
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(MAX_TASK_LIST_LIMIT))
    .optional(),
  before: jobIdSchema.optional(),
});
export type JobListQuery = z.input<typeof jobListQuerySchema>;

export const jobParamsSchema = z.strictObject({ id: jobIdSchema });
export const scheduleParamsSchema = z.strictObject({ id: scheduleIdSchema });

export const taskActionRequestSchema = z.strictObject({});

export const jobActionResponseSchema = z.strictObject({
  outcome: z.enum(["cancelled", "cancel_requested", "retried"]),
  job: jobDtoSchema,
});
export type JobActionResponse = z.infer<typeof jobActionResponseSchema>;

export const scheduleDtoSchema = z.strictObject({
  id: scheduleIdSchema,
  kind: z.enum(SCHEDULE_KIND_VALUES),
  /** Fixed format, plain: "Once at <UTC time>", "Every N minutes" or "Cron <5 fields>". */
  summary: z.string().max(160),
  timezone: z.string().max(64),
  enabled: z.boolean(),
  pauseReason: z.enum(SCHEDULE_PAUSE_REASON_VALUES).nullable(),
  nextRunAt: isoSchema.nullable(),
  lastRunAt: isoSchema.nullable(),
  catchUp: z.enum(SCHEDULE_CATCH_UP_VALUES),
  deadLetterCount: z.number().int().min(0),
  /** The first 80 characters of the reminder text. UNTRUSTED: plain text only. */
  messagePreview: z.string().max(SCHEDULE_PREVIEW_CHARS + 1),
  createdAt: isoSchema,
});
export type ScheduleDto = z.infer<typeof scheduleDtoSchema>;

export const scheduleListSchema = z.strictObject({
  items: z.array(scheduleDtoSchema).max(MAX_SCHEDULE_LIST),
});
export type ScheduleList = z.infer<typeof scheduleListSchema>;

export const scheduleActionResponseSchema = z.strictObject({
  outcome: z.enum(["paused", "resumed", "unchanged"]),
  schedule: scheduleDtoSchema,
});
export type ScheduleActionResponse = z.infer<typeof scheduleActionResponseSchema>;
