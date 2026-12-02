export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 15_000;
export const MIN_SERVER_RETRY_MS = 250;
export const MAX_SERVER_RETRY_MS = 30_000;

export interface BackoffOptions {
  readonly baseMs: number;
  readonly maxMs: number;
  /** Source of jitter in [0, 1). */
  readonly random: () => number;
}

/**
 * Full jitter: a uniform delay between 0 and the capped exponential. Clients that lose the
 * server at the same moment then spread their reconnects instead of arriving together.
 * `attempt` is zero-based.
 */
export function computeBackoffMs(attempt: number, options: BackoffOptions): number {
  const ceiling = Math.min(options.maxMs, options.baseMs * 2 ** attempt);
  return options.random() * ceiling;
}

/** The server's `retry:` hint is advice, so it is clamped: neither a reconnect storm nor a stall. */
export function clampServerRetryMs(retryMs: number): number {
  return Math.min(MAX_SERVER_RETRY_MS, Math.max(MIN_SERVER_RETRY_MS, retryMs));
}
