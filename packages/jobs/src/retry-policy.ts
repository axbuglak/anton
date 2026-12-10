import { z } from "zod";
import { JobPermanentError } from "./handler-registry.js";
import { JOB_ERROR_CODES, MAX_ATTEMPTS_LIMIT, errorCodeSchema } from "./job.js";

/** A failure that is worth trying again (a timeout, a busy service). Carries a closed code. */
export class TransientError extends Error {
  readonly code: string;
  constructor(code: string) {
    super("Job failed transiently");
    this.code = errorCodeSchema.safeParse(code).success ? code : JOB_ERROR_CODES.handlerError;
    this.name = "TransientError";
  }
}

/** Same class as `JobPermanentError`: the name the retry docs use. */
export { JobPermanentError as PermanentError };

export type ErrorClass = "transient" | "permanent" | "unknown";

export function classifyError(error: unknown): ErrorClass {
  if (error instanceof TransientError) return "transient";
  if (error instanceof JobPermanentError) return "permanent";
  return "unknown";
}

/** The closed code to store. An unknown exception never contributes its message. */
export function errorCodeOf(error: unknown): string {
  if (error instanceof TransientError || error instanceof JobPermanentError) return error.code;
  return JOB_ERROR_CODES.handlerError;
}

export const MAX_RETRY_DELAY_LIMIT_MS = 24 * 60 * 60 * 1000;

export const backoffSchema = z.object({
  baseDelayMs: z.number().int().min(0).max(MAX_RETRY_DELAY_LIMIT_MS),
  maxDelayMs: z.number().int().min(0).max(MAX_RETRY_DELAY_LIMIT_MS),
  factor: z.number().min(1).max(10),
  /** 0 to 1: the share of the delay that may be randomly taken off. 0 is deterministic. */
  jitter: z.number().min(0).max(1),
  /** Failures of unknown kind retried before they count as permanent. 0 = never retry them. */
  unknownRetries: z.number().int().min(0).max(MAX_ATTEMPTS_LIMIT),
});

export interface BackoffPolicy extends z.infer<typeof backoffSchema> {
  /** Injectable for tests. Must return a number in [0, 1). Default Math.random. */
  readonly random?: () => number;
}

export interface RetryPolicy extends BackoffPolicy {
  /** The job's cap: a failure on this attempt is the last. */
  readonly maxAttempts: number;
}

export interface RetryDecision {
  readonly retry: boolean;
  /** 0 when `retry` is false. */
  readonly delayMs: number;
}

export const DEFAULT_BACKOFF: BackoffPolicy = {
  baseDelayMs: 1_000,
  maxDelayMs: 5 * 60 * 1000,
  factor: 2,
  jitter: 0.2,
  unknownRetries: 1,
};

/** No waiting: what a worker uses unless a policy is given. */
export const NO_BACKOFF: BackoffPolicy = { ...DEFAULT_BACKOFF, baseDelayMs: 0, jitter: 0 };

/** Validated policy with defaults. Throws a ZodError on a bad value, at startup. */
export function createBackoffPolicy(
  overrides: Partial<BackoffPolicy> = {},
  base: BackoffPolicy = DEFAULT_BACKOFF,
): BackoffPolicy {
  const { random, ...numbers } = { ...base, ...overrides };
  const checked = backoffSchema.parse(numbers);
  return random === undefined ? checked : { ...checked, random };
}

/**
 * Pure: should a job that failed on `attempt` (1-based, the one that just ended) run again, and
 * after how long. Delay is baseDelay * factor^(attempt-1), capped, then reduced by up to
 * `jitter` of itself, so it never exceeds the cap.
 */
export function decideRetry(error: unknown, attempt: number, policy: RetryPolicy): RetryDecision {
  const stop: RetryDecision = { retry: false, delayMs: 0 };
  if (!Number.isInteger(attempt) || attempt < 1) return stop;
  if (attempt >= policy.maxAttempts) return stop;
  const kind = classifyError(error);
  if (kind === "permanent") return stop;
  if (kind === "unknown" && attempt > policy.unknownRetries) return stop;
  const exponential = policy.baseDelayMs * policy.factor ** (attempt - 1);
  const capped = Math.min(policy.maxDelayMs, exponential);
  const roll = Math.min(Math.max((policy.random ?? Math.random)(), 0), 1);
  const delayMs = Math.max(0, Math.floor(capped * (1 - policy.jitter * roll)));
  return { retry: true, delayMs };
}
