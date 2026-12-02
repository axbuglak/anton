import { StreamAbandonedError } from "../errors.js";
import type { StreamOptions } from "../types.js";
import { rejectWithReason } from "../abortable.js";
import { BACKOFF_MAX_MS, computeBackoffMs } from "./backoff.js";
import type { StreamState } from "./stream-state.js";
import type { SseDeps } from "./types.js";

/** The eighth failure in a row ends the stream. */
export const MAX_CONSECUTIVE_FAILURES = 8;

/** Resolves after `delayMs`, or rejects with the signal's reason if it aborts first. */
function wait(deps: SseDeps, delayMs: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted === true) {
      rejectWithReason(reject, signal);
      return;
    }
    const onAbort = (): void => {
      deps.clearTimer(handle);
      if (signal !== undefined) {
        rejectWithReason(reject, signal);
      }
    };
    const handle = deps.setTimer(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Counts one failure and waits before the next attempt. Throws `StreamAbandonedError` when the
 * limit is reached. `onReconnect` runs before the wait. It is a UI hint: if it throws, that is
 * the caller's bug and the error propagates out of the stream instead of being hidden.
 */
export async function backOffBeforeReconnect(
  deps: SseDeps,
  state: StreamState,
  options: StreamOptions,
  cause: unknown,
): Promise<void> {
  state.failures += 1;
  if (state.failures >= MAX_CONSECUTIVE_FAILURES) {
    throw new StreamAbandonedError({ cause });
  }
  const delayMs = computeBackoffMs(state.failures - 1, {
    baseMs: state.retryBaseMs,
    maxMs: BACKOFF_MAX_MS,
    random: deps.random,
  });
  options.onReconnect?.({ attempt: state.failures, delayMs, lastSeq: state.lastSeq });
  await wait(deps, delayMs, options.signal);
}
