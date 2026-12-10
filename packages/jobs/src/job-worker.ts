import type { JobClaim } from "./job.js";
import { JOB_ERROR_CODES } from "./job.js";
import type { JobQueue } from "./job-queue.js";
import { NO_BACKOFF, decideRetry, errorCodeOf, type BackoffPolicy } from "./retry-policy.js";
import {
  type JobHandlerRegistry,
  type JobHandlerOutcome,
  type JobToolCaller,
} from "./handler-registry.js";

/**
 * Told when a job is dead-lettered (final `failed` after a handler failure). A port with no
 * concrete notifier here: P7-05 supplies one. Closed codes and ids only, never a payload or a
 * message. `errorCodes` is the code of every attempt, oldest first.
 */
export interface JobDeadLetterNotice {
  readonly jobId: string;
  readonly type: string;
  readonly attempts: number;
  readonly errorCodes: readonly string[];
}

/** What a worker reports about a job: ids, a status and a closed code. Never the payload. */
export interface JobEvent {
  readonly jobId: string;
  readonly type: string;
  readonly attempt: number;
  readonly status:
    | "started"
    | "succeeded"
    | "failed"
    | "retrying"
    | "cancelled"
    | "awaiting_approval"
    | "lease_lost";
  readonly errorCode?: string;
}

export interface JobWorkerOptions {
  readonly queue: JobQueue;
  readonly handlers: JobHandlerRegistry;
  readonly tools: JobToolCaller;
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly pollIntervalMs?: number;
  /** How often expired leases are recovered while running. 0 turns it off. */
  readonly recoverIntervalMs?: number;
  /** Backoff and the unknown-error rule. Default: retry at once, one retry for unknown errors. */
  readonly backoff?: BackoffPolicy;
  readonly onDeadLetter?: (notice: JobDeadLetterNotice) => void;
  readonly onEvent?: (event: JobEvent) => void;
  /** Told the closed code of a worker-level failure (never a message). */
  readonly onError?: (code: string) => void;
}

export interface JobWorker {
  start(): void;
  /** Stops polling and aborts the running job. Resolves when the job's handler has returned. */
  stop(): Promise<void>;
  /** Claims and runs at most one job. For tests and for the poll loop. True when one ran. */
  runOnce(): Promise<boolean>;
}

export const DEFAULT_LEASE_MS = 30_000;
export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_RECOVER_INTERVAL_MS = 15_000;
const HEARTBEATS_PER_LEASE = 3;

export function createJobWorker(options: JobWorkerOptions): JobWorker {
  const { queue, handlers, tools, workerId } = options;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const pollMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const recoverMs = options.recoverIntervalMs ?? DEFAULT_RECOVER_INTERVAL_MS;
  const backoff = options.backoff ?? NO_BACKOFF;
  let recoverTimer: NodeJS.Timeout | undefined;
  const emit = (event: JobEvent): void => {
    try {
      options.onEvent?.(event);
    } catch {
      // A broken observer must never change what happens to a job.
    }
  };

  let timer: NodeJS.Timeout | undefined;
  let running = false;
  let stopped = true;
  let current:
    { readonly controller: AbortController; readonly done: Promise<boolean> } | undefined;

  const finish = (claim: JobClaim, status: JobEvent["status"], errorCode?: string): void => {
    emit({
      jobId: claim.job.id,
      type: claim.job.type,
      attempt: claim.job.attempts,
      status,
      ...(errorCode === undefined ? {} : { errorCode }),
    });
  };

  async function execute(claim: JobClaim, controller: AbortController): Promise<void> {
    const registered = handlers.get(claim.job.type);
    if (registered === undefined) {
      queue.fail(claim, JOB_ERROR_CODES.noHandler);
      finish(claim, "failed", JOB_ERROR_CODES.noHandler);
      return;
    }
    const parsed = registered.parse(claim.job.payload);
    if (!parsed.ok) {
      queue.fail(claim, JOB_ERROR_CODES.invalidPayload);
      finish(claim, "failed", JOB_ERROR_CODES.invalidPayload);
      return;
    }
    const lease = { lost: false };
    const beat = setInterval(
      () => {
        try {
          if (!queue.heartbeat(claim, leaseMs)) {
            lease.lost = true;
            controller.abort();
          } else if (queue.isCancelRequested(claim.job.id)) {
            controller.abort();
          }
        } catch {
          options.onError?.("heartbeat_failed");
        }
      },
      Math.max(1, Math.floor(leaseMs / HEARTBEATS_PER_LEASE)),
    );
    finish(claim, "started");
    let outcome: JobHandlerOutcome | undefined;
    let thrown: unknown;
    let didThrow = false;
    let abortedAtReturn = false;
    try {
      outcome = await parsed.run({ job: claim.job, signal: controller.signal, tools });
      abortedAtReturn = controller.signal.aborted;
    } catch (error) {
      didThrow = true;
      thrown = error;
    } finally {
      clearInterval(beat);
    }
    if (lease.lost) {
      // Recovery owns the job now. Writing anything would race it.
      finish(claim, "lease_lost");
      return;
    }
    if (controller.signal.aborted && !queue.isCancelRequested(claim.job.id)) {
      // Shutdown: the lease expires or boot recovery decides. Replaying here could repeat an effect.
      finish(claim, "lease_lost");
      return;
    }
    try {
      settle(claim, outcome, didThrow, thrown, abortedAtReturn);
    } catch {
      options.onError?.("settle_failed");
      forceFail(claim);
    }
  }

  function notifyDeadLetter(jobId: string, type: string, attempts: number): void {
    if (options.onDeadLetter === undefined) return;
    try {
      const errorCodes = queue
        .listAttempts(jobId)
        .flatMap((attempt) => (attempt.errorCode === null ? [] : [attempt.errorCode]));
      options.onDeadLetter({ jobId, type, attempts, errorCodes });
    } catch {
      // A broken notifier must never change what happens to a job.
      options.onError?.("dead_letter_notify_failed");
    }
  }

  // Never leave a job running with no heartbeat: fall back to a fixed, valid code.
  function forceFail(claim: JobClaim): void {
    try {
      queue.fail(claim, JOB_ERROR_CODES.handlerFailed);
    } catch {
      options.onError?.("fail_fallback_failed");
    }
  }

  function settle(
    claim: JobClaim,
    outcome: JobHandlerOutcome | undefined,
    didThrow: boolean,
    thrown: unknown,
    abortedAtReturn: boolean,
  ): void {
    if (!didThrow && outcome?.status === "awaiting_approval") {
      if (queue.awaitApproval(claim, outcome.approvalId)) {
        const status = queue.get(claim.job.id)?.status;
        finish(
          claim,
          status === "cancelled"
            ? "cancelled"
            : status === "failed"
              ? "failed"
              : "awaiting_approval",
          status === "failed" ? JOB_ERROR_CODES.tooManyPauses : undefined,
        );
      }
      return;
    }
    // A handler that returned normally before any abort already did its work: record that, not a
    // cancel. A handler stopped by the cancel signal is cancelled.
    if (queue.isCancelRequested(claim.job.id) && (didThrow || abortedAtReturn)) {
      if (queue.finishCancelled(claim)) finish(claim, "cancelled");
      return;
    }
    if (!didThrow) {
      if (queue.complete(claim)) finish(claim, "succeeded");
      return;
    }
    const code = errorCodeOf(thrown);
    const decision = decideRetry(thrown, claim.job.attempts, {
      ...backoff,
      maxAttempts: claim.job.maxAttempts,
    });
    const wrote = queue.fail(
      claim,
      code,
      decision.retry ? { retry: true, delayMs: decision.delayMs } : {},
    );
    if (!wrote) return;
    const after = queue.get(claim.job.id);
    const retrying = after?.status === "queued" || after?.status === "scheduled";
    finish(claim, retrying ? "retrying" : "failed", code);
    if (after?.status === "failed") notifyDeadLetter(after.id, after.type, after.attempts);
  }

  async function runOnce(): Promise<boolean> {
    if (running) return false;
    running = true;
    try {
      const claim = queue.claimNext(workerId, leaseMs);
      if (claim === undefined) return false;
      const controller = new AbortController();
      const done = execute(claim, controller).then(() => true);
      current = { controller, done };
      return await done;
    } finally {
      current = undefined;
      running = false;
    }
  }

  function schedule(): void {
    if (stopped) return;
    timer = setTimeout(() => {
      void tick();
    }, pollMs);
    timer.unref();
  }

  async function tick(): Promise<void> {
    try {
      // Drain what is due, then wait: a busy queue does not sleep between jobs.
      while (!stopped && (await runOnce())) {
        // keep going
      }
    } catch {
      options.onError?.("worker_tick_failed");
    }
    schedule();
  }

  return {
    start() {
      if (!stopped) return;
      stopped = false;
      if (recoverMs > 0) {
        recoverTimer = setInterval(() => {
          try {
            queue.recoverExpired();
          } catch {
            options.onError?.("recover_failed");
          }
        }, recoverMs);
        recoverTimer.unref();
      }
      void tick();
    },
    async stop() {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      if (recoverTimer !== undefined) clearInterval(recoverTimer);
      const active = current;
      active?.controller.abort();
      await active?.done.catch(() => undefined);
    },
    runOnce,
  };
}
