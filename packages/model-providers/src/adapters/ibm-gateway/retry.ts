import { CancelledError, ProviderError, RateLimitError } from "../../contracts/index.js";
import type { ProviderErrorKind } from "../../contracts/index.js";
import type { RetryPolicy } from "./config.js";

/**
 * A timeout is not retried even though it is `retryable`: repeating a full deadline turns one
 * slow answer into minutes of waiting. The caller decides whether to try again.
 */
const RETRIED_KINDS: ReadonlySet<ProviderErrorKind> = new Set(["rate-limit", "unavailable"]);

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export interface RetryOptions {
  readonly signal?: AbortSignal;
  /** Injected so tests do not wait. Must reject with `CancelledError` when `signal` aborts. */
  readonly sleep?: Sleep;
  /** Injected for deterministic jitter. Returns a number in [0, 1). */
  readonly random?: () => number;
}

/**
 * Runs `operation`, repeating it after a rate-limit or unavailable error, up to
 * `policy.maxRetries` times. Waits with exponential full jitter, and never less than the
 * provider's `Retry-After`. A `Retry-After` above `policy.maxRetryAfterMs` ends the retrying:
 * the `RateLimitError` is thrown so the caller can decide.
 */
export async function withRetry<T>(
  operation: () => Promise<T>,
  policy: RetryPolicy,
  options: RetryOptions = {},
): Promise<T> {
  const { signal, sleep = abortableSleep, random = Math.random } = options;

  for (let retriesDone = 0; ; retriesDone += 1) {
    try {
      return await operation();
    } catch (error) {
      const delayMs = nextDelayMs(error, retriesDone, policy, random);
      if (delayMs === undefined) {
        throw error;
      }
      if (signal?.aborted === true) {
        throw new CancelledError("Request was cancelled before a retry");
      }
      await sleep(delayMs, signal);
    }
  }
}

/** The wait before the next attempt, or `undefined` when the error must not be retried. */
function nextDelayMs(
  error: unknown,
  retriesDone: number,
  policy: RetryPolicy,
  random: () => number,
): number | undefined {
  if (!(error instanceof ProviderError) || !error.retryable || !RETRIED_KINDS.has(error.kind)) {
    return undefined;
  }
  if (retriesDone >= policy.maxRetries) {
    return undefined;
  }
  const retryAfterMs = error instanceof RateLimitError ? error.retryAfterMs : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > policy.maxRetryAfterMs) {
    return undefined;
  }
  const backoffWindowMs = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** retriesDone);
  return Math.max(random() * backoffWindowMs, retryAfterMs ?? 0);
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      reject(new CancelledError("Request was cancelled while waiting to retry"));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new CancelledError("Request was cancelled while waiting to retry"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
