import type { Clock } from "@anton/domain";

const MS_PER_SECOND = 1000;
// Far above any real use, and the cap on what a hostile client can make the process remember.
const MAX_KEYS = 16;

export interface LockoutOptions {
  readonly clock: Clock;
  /** Consecutive failures that start a lockout. */
  readonly maxFailures: number;
  /** The first lockout. It doubles with every further failure, up to `maxLockMs`. */
  readonly baseLockMs: number;
  readonly maxLockMs: number;
}

export type LockoutCheck =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

/**
 * In-memory failure lockout with exponential backoff (single process, ADR-0042). Keys are a few
 * fixed names ("pair", "auth"), never client-supplied values, so the state is bounded. A success
 * resets the key. State is lost on restart, which is fine: the setup token is regenerated then.
 */
export interface LockoutLimiter {
  check(key: string): LockoutCheck;
  recordFailure(key: string): void;
  recordSuccess(key: string): void;
}

interface KeyState {
  failures: number;
  lockedUntilMs: number;
}

export function createLockoutLimiter(options: LockoutOptions): LockoutLimiter {
  const states = new Map<string, KeyState>();

  function stateFor(key: string): KeyState | undefined {
    const known = states.get(key);
    if (known !== undefined) return known;
    // A key beyond the cap shares nothing and is simply not tracked: callers use fixed keys.
    if (states.size >= MAX_KEYS) return undefined;
    const fresh = { failures: 0, lockedUntilMs: 0 };
    states.set(key, fresh);
    return fresh;
  }

  return {
    check(key) {
      const state = states.get(key);
      const nowMs = options.clock.now().getTime();
      if (state === undefined || state.lockedUntilMs <= nowMs) return { allowed: true };
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((state.lockedUntilMs - nowMs) / MS_PER_SECOND)),
      };
    },
    recordFailure(key) {
      const state = stateFor(key);
      if (state === undefined) return;
      state.failures += 1;
      if (state.failures < options.maxFailures) return;
      const doublings = Math.min(state.failures - options.maxFailures, 30);
      const lockMs = Math.min(options.baseLockMs * 2 ** doublings, options.maxLockMs);
      state.lockedUntilMs = options.clock.now().getTime() + lockMs;
    },
    recordSuccess(key) {
      states.delete(key);
    },
  };
}

export interface WindowOptions {
  readonly clock: Clock;
  readonly maxRequests: number;
  readonly windowMs: number;
}

/** A fixed-window counter for one bucket: a generous brake on a runaway client, not a lockout. */
export function createWindowLimiter(options: WindowOptions): () => LockoutCheck {
  let windowStartMs = 0;
  let count = 0;
  return () => {
    const nowMs = options.clock.now().getTime();
    if (nowMs - windowStartMs >= options.windowMs || nowMs < windowStartMs) {
      windowStartMs = nowMs;
      count = 0;
    }
    count += 1;
    if (count <= options.maxRequests) return { allowed: true };
    return {
      allowed: false,
      retryAfterSeconds: Math.max(
        1,
        Math.ceil((windowStartMs + options.windowMs - nowMs) / MS_PER_SECOND),
      ),
    };
  };
}
