import type { Clock, IdGenerator, JsonValue } from "@anton/domain";
import { withTransaction, type SqliteDatabase } from "@anton/database";
import { z } from "zod";
import {
  ATTEMPT_OUTCOMES,
  DEFAULT_MAX_ATTEMPTS,
  JOB_ERROR_CODES,
  JOB_STATUSES,
  JobError,
  JobIdempotencyConflictError,
  MAX_APPROVAL_PAUSES,
  MAX_ATTEMPTS_LIMIT,
  MAX_IDEMPOTENCY_KEY_CHARS,
  MAX_JOB_LIST_LIMIT,
  MAX_MANUAL_RETRIES,
  MAX_PAYLOAD_CHARS,
  NOT_MANUALLY_RETRYABLE,
  errorCodeSchema,
  hashPayload,
  jobTypeSchema,
  type CancelOutcome,
  type EnqueueInput,
  type EnqueueResult,
  type Job,
  type JobAttempt,
  type JobClaim,
  type JobListQuery,
  type JobPage,
  type RetryFailedOutcome,
} from "./job.js";
import { MAX_RETRY_DELAY_LIMIT_MS } from "./retry-policy.js";
import type { JobQueue, RecoveryResult } from "./job-queue.js";

/**
 * Told once per job that ends `failed` by ANY path: a handler failure, no handler, a bad payload,
 * too many approval pauses, a rejected approval, recovery out of attempts or not replayable.
 * Ids, type, attempt count and closed codes only, never a payload or a message. The call is
 * detached (never awaited, errors caught), so an async or slow notifier cannot block the queue.
 * P7-02 and P7-05 build on this port.
 */
export interface JobDeadLetterNotice {
  readonly jobId: string;
  readonly type: string;
  readonly attempts: number;
  /** The code of every attempt that has one, oldest first. */
  readonly errorCodes: readonly string[];
}

export interface SqliteJobQueueDeps {
  readonly clock: Clock;
  readonly ids: IdGenerator;
  readonly onDeadLetter?: (notice: JobDeadLetterNotice) => void | Promise<void>;
  /** Told a closed code when the notifier itself fails. */
  readonly onError?: (code: string) => void;
}

const isoSchema = z.string().refine((v) => new Date(v).toISOString() === v);

const jobRowSchema = z.object({
  id: z.string(),
  type: z.string(),
  payload: z.string(),
  payload_hash: z.string(),
  status: z.enum(JOB_STATUSES),
  scheduled_at: isoSchema,
  attempts: z.number().int(),
  max_attempts: z.number().int(),
  replay_safe: z.number().int(),
  lease_owner: z.string().nullable(),
  lease_until: isoSchema.nullable(),
  cancel_requested: z.number().int(),
  approval_id: z.string().nullable(),
  idempotency_key: z.string().nullable(),
  last_error_code: z.string().nullable(),
  created_at: isoSchema,
  updated_at: isoSchema,
  finished_at: isoSchema.nullable(),
});

const attemptRowSchema = z.object({
  id: z.string(),
  job_id: z.string(),
  attempt_number: z.number().int(),
  worker_id: z.string(),
  started_at: isoSchema,
  finished_at: isoSchema.nullable(),
  outcome: z.enum(ATTEMPT_OUTCOMES),
  error_code: z.string().nullable(),
});

const workerIdSchema = z.string().min(1).max(64);

function corrupt(table: string): JobError {
  // Names the table only: a zod message would quote the stored value.
  return new JobError("corrupt_row", `A stored ${table} row is invalid`);
}

function toJob(row: unknown): Job {
  const parsed = jobRowSchema.safeParse(row);
  if (!parsed.success) throw corrupt("job");
  const r = parsed.data;
  let payload: JsonValue;
  try {
    payload = JSON.parse(r.payload) as JsonValue;
  } catch {
    throw corrupt("job");
  }
  return {
    id: r.id,
    type: r.type,
    payload,
    payloadHash: r.payload_hash,
    status: r.status,
    scheduledAt: r.scheduled_at,
    attempts: r.attempts,
    maxAttempts: r.max_attempts,
    replaySafe: r.replay_safe === 1,
    leaseOwner: r.lease_owner,
    leaseUntil: r.lease_until,
    cancelRequested: r.cancel_requested === 1,
    approvalId: r.approval_id,
    idempotencyKey: r.idempotency_key,
    lastErrorCode: r.last_error_code,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    finishedAt: r.finished_at,
  };
}

function toAttempt(row: unknown): JobAttempt {
  const parsed = attemptRowSchema.safeParse(row);
  if (!parsed.success) throw corrupt("job attempt");
  const r = parsed.data;
  return {
    id: r.id,
    jobId: r.job_id,
    attemptNumber: r.attempt_number,
    workerId: r.worker_id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    outcome: r.outcome,
    errorCode: r.error_code,
  };
}

function invalid(message: string): JobError {
  return new JobError("invalid_input", message);
}

function validateEnqueue(input: EnqueueInput): { payloadText: string; maxAttempts: number } {
  if (!jobTypeSchema.safeParse(input.type).success) throw invalid("Invalid job type");
  const maxAttempts = input.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
    throw invalid("Invalid max attempts");
  }
  const key = input.idempotencyKey;
  if (key !== undefined && (key.length < 1 || key.length > MAX_IDEMPOTENCY_KEY_CHARS)) {
    throw invalid("Invalid idempotency key");
  }
  if (input.scheduledAt !== undefined && Number.isNaN(input.scheduledAt.getTime())) {
    throw invalid("Invalid schedule time");
  }
  const payloadText = JSON.stringify(input.payload);
  if (payloadText.length > MAX_PAYLOAD_CHARS) {
    throw new JobError("payload_too_large", "Job payload is too large");
  }
  return { payloadText, maxAttempts };
}

function validateClaimArgs(workerId: string, leaseMs: number): void {
  if (!workerIdSchema.safeParse(workerId).success) throw invalid("Invalid worker id");
  if (!Number.isInteger(leaseMs) || leaseMs < 1) throw invalid("Invalid lease length");
}

export function createSqliteJobQueue(db: SqliteDatabase, deps: SqliteJobQueueDeps): JobQueue {
  const now = (): string => deps.clock.now().toISOString();
  const later = (ms: number): string => new Date(deps.clock.now().getTime() + ms).toISOString();

  const readJob = (id: string): Job | undefined => {
    const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(id);
    return row === undefined ? undefined : toJob(row);
  };

  /** Ends the claim's attempt row. Same transaction as the job change that justifies it. */
  const closeAttempt = (attemptId: string, outcome: string, errorCode: string | null): void => {
    db.prepare(
      "UPDATE job_attempts SET finished_at = ?, outcome = ?, error_code = ? WHERE id = ? AND outcome = 'running'",
    ).run(now(), outcome, errorCode, attemptId);
  };

  /**
   * The compare-and-swap: the claim must still be the current attempt of a running job. Callers
   * run it inside a transaction, so the job change and its attempt row commit together.
   */
  const leaveRunning = (
    claim: JobClaim,
    set: string,
    params: readonly (string | number | null)[],
    attemptOutcome: string,
    errorCode: string | null,
  ): boolean => {
    const changed = db
      .prepare(
        `UPDATE jobs SET ${set}, lease_owner = NULL, lease_until = NULL, current_attempt_id = NULL,
           updated_at = ? WHERE id = ? AND status = 'running' AND current_attempt_id = ?`,
      )
      .run(...params, now(), claim.job.id, claim.attemptId).changes;
    if (Number(changed) === 0) return false;
    closeAttempt(claim.attemptId, attemptOutcome, errorCode);
    return true;
  };

  /** After commit. Never throws and never waits for the notifier. */
  const notifyFailed = (jobIds: readonly string[]): void => {
    const notify = deps.onDeadLetter;
    if (notify === undefined) return;
    for (const jobId of jobIds) {
      try {
        const job = readJob(jobId);
        if (job === undefined || job.status !== "failed") continue;
        const errorCodes = db
          .prepare("SELECT error_code FROM job_attempts WHERE job_id = ? ORDER BY attempt_number")
          .all(jobId)
          .flatMap((row) => (typeof row["error_code"] === "string" ? [row["error_code"]] : []));
        const notice = { jobId, type: job.type, attempts: job.attempts, errorCodes };
        void Promise.resolve()
          .then(() => notify(notice))
          .catch(() => {
            deps.onError?.("dead_letter_notify_failed");
          });
      } catch {
        deps.onError?.("dead_letter_notify_failed");
      }
    }
  };
  /** Runs the caller's hook inside the open transaction: a throw rolls the change back. */
  const notifyChanged = (
    jobId: string,
    outcome: "cancelled" | "cancel_requested",
    hook: ((outcome: "cancelled" | "cancel_requested", job: Job) => void) | undefined,
  ): void => {
    if (hook === undefined) return;
    const job = readJob(jobId);
    if (job !== undefined) hook(outcome, job);
  };
  const settledFailed = (jobId: string, wrote: boolean): boolean => {
    if (wrote) notifyFailed([jobId]);
    return wrote;
  };

  return {
    enqueue(input) {
      const { payloadText, maxAttempts } = validateEnqueue(input);
      return withTransaction(db, (): EnqueueResult => {
        const key = input.idempotencyKey ?? null;
        if (key !== null) {
          const existing = db
            .prepare("SELECT * FROM jobs WHERE type = ? AND idempotency_key = ?")
            .get(input.type, key);
          if (existing !== undefined) {
            const job = toJob(existing);
            if (job.payloadHash !== hashPayload(input.payload)) {
              throw new JobIdempotencyConflictError(job.id);
            }
            return { job, created: false };
          }
        }
        const stamp = now();
        const scheduledAt = (input.scheduledAt ?? deps.clock.now()).toISOString();
        const id = deps.ids.next("job");
        db.prepare(
          `INSERT INTO jobs (id, type, payload, payload_hash, status, scheduled_at, attempts,
             max_attempts, replay_safe, idempotency_key, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        ).run(
          id,
          input.type,
          payloadText,
          hashPayload(input.payload),
          scheduledAt > stamp ? "scheduled" : "queued",
          scheduledAt,
          maxAttempts,
          input.replaySafe === true ? 1 : 0,
          key,
          stamp,
          stamp,
        );
        const created = readJob(id);
        if (created === undefined) throw corrupt("job");
        return { job: created, created: true };
      });
    },

    claimNext(workerId, leaseMs) {
      validateClaimArgs(workerId, leaseMs);
      return withTransaction(db, (): JobClaim | undefined => {
        const stamp = now();
        const candidate = db
          .prepare(
            `SELECT id FROM jobs WHERE status IN ('queued', 'scheduled') AND scheduled_at <= ?
             ORDER BY scheduled_at, id LIMIT 1`,
          )
          .get(stamp);
        if (candidate === undefined) return undefined;
        const jobId = z.string().parse(candidate["id"]);
        const attemptId = deps.ids.next("jat");
        const changed = db
          .prepare(
            `UPDATE jobs SET status = 'running', attempts = attempts + 1, lease_owner = ?,
               lease_until = ?, current_attempt_id = ?, updated_at = ?
             WHERE id = ? AND status IN ('queued', 'scheduled')`,
          )
          .run(workerId, later(leaseMs), attemptId, stamp, jobId).changes;
        if (Number(changed) === 0) return undefined;
        db.prepare(
          `INSERT INTO job_attempts (id, job_id, attempt_number, worker_id, started_at, outcome)
           VALUES (?, ?, (SELECT COALESCE(MAX(attempt_number), 0) + 1 FROM job_attempts
                          WHERE job_id = ?), ?, ?, 'running')`,
        ).run(attemptId, jobId, jobId, workerId, stamp);
        const job = readJob(jobId);
        if (job === undefined) throw corrupt("job");
        return { job, attemptId, workerId };
      });
    },

    heartbeat(claim, leaseMs) {
      validateClaimArgs(claim.workerId, leaseMs);
      const changed = db
        .prepare(
          `UPDATE jobs SET lease_until = ?, updated_at = ?
           WHERE id = ? AND status = 'running' AND current_attempt_id = ?`,
        )
        .run(later(leaseMs), now(), claim.job.id, claim.attemptId).changes;
      return Number(changed) > 0;
    },

    complete(claim) {
      return withTransaction(db, () =>
        leaveRunning(
          claim,
          "status = 'succeeded', finished_at = ?, last_error_code = NULL",
          [now()],
          "succeeded",
          null,
        ),
      );
    },

    fail(claim, errorCode, options) {
      if (!errorCodeSchema.safeParse(errorCode).success) throw invalid("Invalid error code");
      const delay = options?.delayMs;
      if (
        delay !== undefined &&
        (!Number.isInteger(delay) || delay < 0 || delay > MAX_RETRY_DELAY_LIMIT_MS)
      ) {
        throw invalid("Invalid retry delay");
      }
      const wrote = withTransaction(db, () => {
        const row = db
          .prepare(
            `SELECT attempts, max_attempts, replay_safe, cancel_requested FROM jobs
             WHERE id = ? AND status = 'running' AND current_attempt_id = ?`,
          )
          .get(claim.job.id, claim.attemptId);
        if (row === undefined) return false;
        const requeue =
          options?.retry === true &&
          row["replay_safe"] === 1 &&
          row["cancel_requested"] === 0 &&
          Number(row["attempts"]) < Number(row["max_attempts"]);
        if (requeue) {
          // A backoff delay parks the job as scheduled: not claimable until scheduled_at.
          const delayMs = options.delayMs ?? 0;
          return leaveRunning(
            claim,
            "status = ?, scheduled_at = ?, last_error_code = ?",
            [delayMs > 0 ? "scheduled" : "queued", later(delayMs), errorCode],
            "failed",
            errorCode,
          );
        }
        const final = row["cancel_requested"] === 1 ? "cancelled" : "failed";
        return leaveRunning(
          claim,
          `status = '${final}', finished_at = ?, last_error_code = ?`,
          [now(), errorCode],
          final,
          errorCode,
        );
      });
      return settledFailed(claim.job.id, wrote);
    },

    awaitApproval(claim, approvalId) {
      if (!/^apr_[A-Za-z0-9_]{1,64}$/.test(approvalId)) throw invalid("Invalid approval id");
      const wrote = withTransaction(db, () => {
        const row = db
          .prepare(
            `SELECT pauses, cancel_requested FROM jobs
             WHERE id = ? AND status = 'running' AND current_attempt_id = ?`,
          )
          .get(claim.job.id, claim.attemptId);
        if (row === undefined) return false;
        // A cancel wins over a pause: no stale flag may cancel the job after the approval.
        if (row["cancel_requested"] === 1) {
          return leaveRunning(
            claim,
            "status = 'cancelled', finished_at = ?",
            [now()],
            "cancelled",
            null,
          );
        }
        if (Number(row["pauses"]) >= MAX_APPROVAL_PAUSES) {
          const code = JOB_ERROR_CODES.tooManyPauses;
          return leaveRunning(
            claim,
            "status = 'failed', finished_at = ?, last_error_code = ?",
            [now(), code],
            "failed",
            code,
          );
        }
        return leaveRunning(
          claim,
          // The pause is not a failed try, so it does not use up the attempt cap; `pauses` bounds it.
          "status = 'awaiting_approval', approval_id = ?, pauses = pauses + 1, attempts = attempts - 1",
          [approvalId],
          "awaiting_approval",
          null,
        );
      });
      return settledFailed(claim.job.id, wrote);
    },

    resolveApproval(jobId, approvalId, approved) {
      const wrote = withTransaction(db, () => {
        const stamp = now();
        const sql = approved
          ? `UPDATE jobs SET status = 'queued', scheduled_at = ?, updated_at = ?
             WHERE id = ? AND approval_id = ? AND status = 'awaiting_approval'`
          : `UPDATE jobs SET status = 'failed', last_error_code = '${JOB_ERROR_CODES.approvalRejected}',
               finished_at = ?, updated_at = ?
             WHERE id = ? AND approval_id = ? AND status = 'awaiting_approval'`;
        return Number(db.prepare(sql).run(stamp, stamp, jobId, approvalId).changes) > 0;
      });
      return settledFailed(jobId, wrote);
    },

    pruneFinished(olderThan) {
      const cutoff = olderThan.toISOString();
      return withTransaction(db, () => {
        const final = "status IN ('succeeded', 'failed', 'cancelled') AND finished_at < ?";
        // Markers go with their jobs. They are keyed by the effect key: the job's idempotency
        // key, else its id (see effectKey).
        db.prepare(
          `DELETE FROM job_effect_markers WHERE idempotency_key IN
             (SELECT COALESCE(idempotency_key, id) FROM jobs WHERE ${final})`,
        ).run(cutoff);
        db.prepare(
          `DELETE FROM job_attempts WHERE job_id IN (SELECT id FROM jobs WHERE ${final})`,
        ).run(cutoff);
        return Number(db.prepare(`DELETE FROM jobs WHERE ${final}`).run(cutoff).changes);
      });
    },

    retryFailed(jobId, inTransaction): RetryFailedOutcome {
      return withTransaction(db, (): RetryFailedOutcome => {
        const row = db.prepare("SELECT * FROM jobs WHERE id = ?").get(jobId);
        if (row === undefined) return "not_found";
        const job = toJob(row);
        if (job.status !== "failed") return "not_failed";
        // A job that may have acted is never run again by a button, whatever its failure code.
        if (!job.replaySafe) return "not_retryable";
        // A rejected approval, a paused-too-often job and a crashed non-replayable job are not
        // reopened by a button: a person must decide again through the proper path.
        if (NOT_MANUALLY_RETRYABLE.includes(job.lastErrorCode ?? "")) return "not_retryable";
        const retries = Number(row["manual_retries"]);
        if (retries >= MAX_MANUAL_RETRIES || job.attempts >= MAX_ATTEMPTS_LIMIT) {
          return "limit_reached";
        }
        const stamp = now();
        // One more attempt on top of those used. History and last_error_code stay for the UI.
        const changed = db
          .prepare(
            `UPDATE jobs SET status = 'queued', scheduled_at = ?, max_attempts = ?, finished_at = NULL,
               cancel_requested = 0, manual_retries = manual_retries + 1, updated_at = ?
             WHERE id = ? AND status = 'failed'`,
          )
          .run(stamp, job.attempts + 1, stamp, jobId).changes;
        if (Number(changed) === 0) return "not_failed";
        const requeued = readJob(jobId);
        if (requeued !== undefined) inTransaction?.(requeued);
        return "retried";
      });
    },

    finishCancelled(claim) {
      return withTransaction(db, () =>
        leaveRunning(claim, "status = 'cancelled', finished_at = ?", [now()], "cancelled", null),
      );
    },

    cancel(jobId, inTransaction, options): CancelOutcome {
      return withTransaction(db, (): CancelOutcome => {
        const stamp = now();
        const cancellable =
          options?.allowAwaitingApproval === true
            ? "'queued', 'scheduled', 'awaiting_approval'"
            : "'queued', 'scheduled'";
        const toCancelled = db
          .prepare(
            `UPDATE jobs SET status = 'cancelled', finished_at = ?, updated_at = ?
             WHERE id = ? AND status IN (${cancellable})`,
          )
          .run(stamp, stamp, jobId).changes;
        if (Number(toCancelled) > 0) {
          notifyChanged(jobId, "cancelled", inTransaction);
          return "cancelled";
        }
        const flagged = db
          .prepare(
            "UPDATE jobs SET cancel_requested = 1, updated_at = ? WHERE id = ? AND status = 'running' AND cancel_requested = 0",
          )
          .run(stamp, jobId).changes;
        if (Number(flagged) > 0) {
          notifyChanged(jobId, "cancel_requested", inTransaction);
          return "cancel_requested";
        }
        const current = readJob(jobId);
        if (current === undefined) return "not_found";
        // Already asked for: idempotent, no second state change and no second audit row.
        if (current.status === "running") return "cancel_requested";
        if (current.status === "awaiting_approval") return "awaiting_approval";
        return "already_final";
      });
    },

    isCancelRequested(jobId) {
      const row = db
        .prepare("SELECT cancel_requested FROM jobs WHERE id = ? AND status = 'running'")
        .get(jobId);
      return row !== undefined && row["cancel_requested"] === 1;
    },

    recoverExpired(options): RecoveryResult {
      const requeued: string[] = [];
      const failed: string[] = [];
      const cancelled: string[] = [];
      withTransaction(db, () => {
        const stamp = now();
        // Two statements, so each can use the partial index on running rows.
        const rows =
          options?.ignoreLease === true
            ? db.prepare("SELECT * FROM jobs WHERE status = 'running' ORDER BY id").all()
            : db
                .prepare("SELECT * FROM jobs WHERE status = 'running' AND lease_until <= ?")
                .all(stamp);
        for (const row of rows) {
          const job = toJob(row);
          const attemptId = z.string().parse(row["current_attempt_id"]);
          let status: "queued" | "failed" | "cancelled";
          let code: string | null = JOB_ERROR_CODES.leaseExpired;
          if (job.cancelRequested) {
            status = "cancelled";
            code = null;
          } else if (!job.replaySafe) {
            status = "failed";
            code = JOB_ERROR_CODES.interruptedNotReplayed;
          } else {
            status = job.attempts < job.maxAttempts ? "queued" : "failed";
          }
          const finished = status === "queued" ? null : stamp;
          // CAS on the attempt id: a worker that finished in the meantime wins.
          const changed = db
            .prepare(
              `UPDATE jobs SET status = ?, last_error_code = ?, finished_at = ?, lease_owner = NULL,
                 lease_until = NULL, current_attempt_id = NULL, updated_at = ?
               WHERE id = ? AND status = 'running' AND current_attempt_id = ?`,
            )
            .run(status, code, finished, stamp, job.id, attemptId).changes;
          if (Number(changed) === 0) continue;
          closeAttempt(attemptId, "lease_expired", code);
          (status === "queued" ? requeued : status === "failed" ? failed : cancelled).push(job.id);
        }
      });
      notifyFailed(failed);
      return { requeued, failed, cancelled };
    },

    get: readJob,

    list(query: JobListQuery): JobPage {
      const where: string[] = [];
      const params: (string | number)[] = [];
      const statuses = query.statuses ?? [];
      if (statuses.length > 0) {
        where.push(`status IN (${statuses.map(() => "?").join(", ")})`);
        params.push(...statuses);
      }
      if (query.type !== undefined) {
        where.push("type = ?");
        params.push(query.type);
      }
      if (query.beforeId !== undefined) {
        where.push("id < ?");
        params.push(query.beforeId);
      }
      const limit = Math.max(1, Math.min(query.limit, MAX_JOB_LIST_LIMIT));
      const rows = db
        .prepare(
          `SELECT * FROM jobs ${where.length === 0 ? "" : `WHERE ${where.join(" AND ")}`}
           ORDER BY id DESC LIMIT ?`,
        )
        .all(...params, limit + 1)
        .map((row) => toJob(row));
      return { items: rows.slice(0, limit), hasMore: rows.length > limit };
    },
    listAttempts(jobId) {
      return db
        .prepare("SELECT * FROM job_attempts WHERE job_id = ? ORDER BY attempt_number")
        .all(jobId)
        .map(toAttempt);
    },
  };
}
