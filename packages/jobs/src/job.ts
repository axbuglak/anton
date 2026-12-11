import { canonicalJson, type JsonValue } from "@anton/domain";
import { createHash } from "node:crypto";
import { z } from "zod";

export const JOB_STATUSES = [
  "queued",
  "scheduled",
  "running",
  "awaiting_approval",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const FINAL_JOB_STATUSES: readonly JobStatus[] = ["succeeded", "failed", "cancelled"];

export const ATTEMPT_OUTCOMES = [
  "running",
  "succeeded",
  "failed",
  "cancelled",
  "lease_expired",
  "awaiting_approval",
] as const;
export type AttemptOutcome = (typeof ATTEMPT_OUTCOMES)[number];

export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS_LIMIT = 20;
export const MAX_PAYLOAD_CHARS = 16_384;
export const MAX_IDEMPOTENCY_KEY_CHARS = 128;
export const MAX_APPROVAL_PAUSES = 5;
export const MAX_MANUAL_RETRIES = 5;

/** Failed for a reason a person's "retry" button must not override. */
export const NOT_MANUALLY_RETRYABLE: readonly string[] = [
  "approval_rejected",
  "too_many_approval_pauses",
  "interrupted_not_replayed",
];

// Closed codes written to `last_error_code`. A handler exception message is never stored.
export const JOB_ERROR_CODES = {
  handlerError: "handler_error",
  handlerFailed: "handler_failed",
  noHandler: "no_handler",
  invalidPayload: "invalid_payload",
  leaseExpired: "lease_expired",
  interruptedNotReplayed: "interrupted_not_replayed",
  approvalRejected: "approval_rejected",
  tooManyPauses: "too_many_approval_pauses",
} as const;

export const jobTypeSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_.-]+$/);

export const errorCodeSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9_]+$/);

/** A job as stored. `payload` can hold user text: it must never reach a log or an audit row. */
export interface Job {
  readonly id: string;
  readonly type: string;
  readonly payload: JsonValue;
  readonly payloadHash: string;
  readonly status: JobStatus;
  readonly scheduledAt: string;
  readonly attempts: number;
  readonly maxAttempts: number;
  /** False: a run cut short by a crash is never started again, because it may have acted. */
  readonly replaySafe: boolean;
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly cancelRequested: boolean;
  readonly approvalId: string | null;
  readonly idempotencyKey: string | null;
  readonly lastErrorCode: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
}

export interface JobAttempt {
  readonly id: string;
  readonly jobId: string;
  readonly attemptNumber: number;
  readonly workerId: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly outcome: AttemptOutcome;
  readonly errorCode: string | null;
}

/** The proof of a claim. The attempt id is a fencing token: a stale holder cannot finish a job. */
export interface JobClaim {
  readonly job: Job;
  readonly attemptId: string;
  readonly workerId: string;
}

export interface EnqueueInput {
  readonly type: string;
  readonly payload: JsonValue;
  readonly scheduledAt?: Date;
  readonly maxAttempts?: number;
  readonly idempotencyKey?: string;
  /** Default false: replaying must be opted into by a job that cannot repeat a side effect. */
  readonly replaySafe?: boolean;
}

export interface EnqueueResult {
  readonly job: Job;
  /** False when the idempotency key matched an existing job, which is returned unchanged. */
  readonly created: boolean;
}

export type RetryFailedOutcome =
  "retried" | "not_found" | "not_failed" | "not_retryable" | "limit_reached";

/** A page request for the dashboard. Newest first by id (ULIDs are time ordered). */
export interface JobListQuery {
  /** Any of these statuses. Absent or empty: every status. */
  readonly statuses?: readonly JobStatus[];
  readonly type?: string;
  /** Rows with a smaller id only: the page after the one whose last id this is. */
  readonly beforeId?: string;
  /** 1..MAX_JOB_LIST_LIMIT. */
  readonly limit: number;
}

export interface JobPage {
  readonly items: readonly Job[];
  readonly hasMore: boolean;
}

export const MAX_JOB_LIST_LIMIT = 100;

export type CancelOutcome =
  | "cancelled"
  | "cancel_requested"
  | "already_final"
  | "not_found"
  /** An awaiting_approval job: refused unless the caller opts in (it must reject the approval itself). */
  | "awaiting_approval";

export type JobErrorCode = "invalid_input" | "payload_too_large" | "corrupt_row";

export class JobError extends Error {
  constructor(
    readonly code: JobErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "JobError";
  }
}

export function hashPayload(payload: JsonValue): string {
  return createHash("sha256").update(canonicalJson(payload)).digest("hex");
}

/** The same type and idempotency key was reused with a different payload. */
export class JobIdempotencyConflictError extends Error {
  constructor(readonly existingJobId: string) {
    super("Idempotency key already used with a different payload");
    this.name = "JobIdempotencyConflictError";
  }
}
