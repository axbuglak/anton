import type {
  Job,
  JobAttempt,
  JobClaim,
  EnqueueInput,
  EnqueueResult,
  CancelOutcome,
  RetryFailedOutcome,
  JobListQuery,
  JobPage,
} from "./job.js";

export interface RecoveryResult {
  /** Back to queued: replay safe and attempts left. */
  readonly requeued: readonly string[];
  /** Not replayed: the job may already have acted, or its attempts are used up. */
  readonly failed: readonly string[];
  /** A cancel had been requested while it was running. */
  readonly cancelled: readonly string[];
}

/**
 * The durable queue. Every method is one atomic SQL step (a compare-and-swap on status and the
 * attempt id), so two workers, or a worker and a restart, can never both own a job.
 */
export interface JobQueue {
  enqueue(input: EnqueueInput): EnqueueResult;
  /** Takes the oldest due job, or returns undefined. Counts the attempt and records it. */
  claimNext(workerId: string, leaseMs: number): JobClaim | undefined;
  /** Extends the lease. False when the claim is no longer current (recovered or cancelled). */
  heartbeat(claim: JobClaim, leaseMs: number): boolean;
  complete(claim: JobClaim): boolean;
  /**
   * `retry` puts the job back in the queue when attempts are left and the job is replay safe.
   * `delayMs` parks it as `scheduled` until the backoff has passed.
   */
  fail(
    claim: JobClaim,
    errorCode: string,
    options?: { readonly retry?: boolean; readonly delayMs?: number },
  ): boolean;
  /**
   * User action on a dead-lettered job: gives it one more attempt (bounded by MAX_MANUAL_RETRIES),
   * keeping the attempt history and payload. Refuses rejected approvals and non-replayed crashes.
   * `inTransaction` runs inside the same transaction once the job was requeued: if it throws
   * (an audit write that failed), nothing changes.
   */
  retryFailed(jobId: string, inTransaction?: (job: Job) => void): RetryFailedOutcome;
  /** The job paused for a human decision: no lease, and the attempt does not count against the cap. */
  awaitApproval(claim: JobClaim, approvalId: string): boolean;
  /** An approval was decided: approved goes back to queued, rejected ends the job as failed. */
  /**
   * `approvalId` must equal the stored one, else nothing changes. This port does not know whether
   * the approval was really decided and consumed: the wiring must verify that first.
   */
  resolveApproval(jobId: string, approvalId: string, approved: boolean): boolean;
  /** Deletes final jobs finished before the cutoff, with their attempts. Returns the job count. */
  pruneFinished(olderThan: Date): number;
  /** The worker saw the cancel and stopped the handler: running becomes cancelled. */
  finishCancelled(claim: JobClaim): boolean;
  /**
   * Cancelling an awaiting_approval job does not touch its approval: the wiring must reject it.
   * `inTransaction` runs in the same transaction after a state change (fail closed, as above).
   * A job waiting for an approval is refused (`awaiting_approval`) unless `allowAwaitingApproval`
   * is set by a caller that also rejects the linked approval. A repeated cancel request on a
   * running job changes nothing and does not call the hook.
   */
  cancel(
    jobId: string,
    inTransaction?: (outcome: "cancelled" | "cancel_requested", job: Job) => void,
    options?: { readonly allowAwaitingApproval?: boolean },
  ): CancelOutcome;
  /** True once a cancel was asked for while the job runs (the worker polls this). */
  isCancelRequested(jobId: string): boolean;
  /**
   * Boot step, also safe to repeat. Only expired leases by default. At boot the caller passes
   * `ignoreLease`, because no worker of this process exists yet, so every running job is orphaned.
   * A job is requeued only when it is replay safe and has attempts left: never replayed blindly.
   */
  recoverExpired(options?: { readonly ignoreLease?: boolean }): RecoveryResult;
  get(jobId: string): Job | undefined;
  /** Read model for the dashboard. The caller must map rows to a DTO: `payload` never leaves as is. */
  list(query: JobListQuery): JobPage;
  listAttempts(jobId: string): readonly JobAttempt[];
}
