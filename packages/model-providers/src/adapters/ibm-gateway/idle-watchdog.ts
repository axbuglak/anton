/** The timer functions, injectable so tests do not wait. The handle is opaque to the guard. */
export interface AttemptGuardTimers {
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

export interface AttemptGuard {
  /** Aborts on caller cancellation or when the timer runs out. Pass it to `fetch`. */
  readonly signal: AbortSignal;
  /** Restarts the idle timer. Call on every received byte. No-op once the guard has ended. */
  reset(): void;
  /**
   * Stops the idle timer without ending the guard, for a stretch where the gateway is not being
   * waited on (the consumer holds an event). `reset()` restarts it. The total limit and the
   * caller's abort keep working. Idempotent.
   */
  pause(): void;
  readonly timedOut: boolean;
  readonly callerAborted: boolean;
  /** Stops both timers and detaches from the caller signal. Idempotent. */
  dispose(): void;
}

/** Name of the abort reason on a timeout, so the abort can be told apart from a cancellation. */
export const TIMEOUT_ERROR_NAME = "TimeoutError";

export interface AttemptLimits {
  /** No activity (`reset()`) for this long aborts the attempt. */
  readonly idleMs: number;
  /** Aborts the attempt this long after it started, whatever the activity. Never reset or paused. */
  readonly totalMs: number;
}

const defaultTimers: AttemptGuardTimers = {
  setTimer(callback, delayMs) {
    const handle = setTimeout(callback, delayMs);
    // A pending guard must not keep the process alive on its own.
    handle.unref();
    return handle;
  },
  clearTimer(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * Per-attempt abort guard: one signal that fires when the caller cancels, when no activity
 * (`reset()`) happened for `idleMs`, or when `totalMs` have passed since the start. The total
 * limit stops a gateway that sends a keep-alive just often enough to defeat the idle limit. The
 * caller's abort wins over the timeouts, and the guard records which of them ended the attempt.
 */
export function createAttemptGuard(
  callerSignal: AbortSignal | undefined,
  limits: AttemptLimits,
  deps: Partial<AttemptGuardTimers> = {},
): AttemptGuard {
  const { setTimer, clearTimer } = { ...defaultTimers, ...deps };
  const controller = new AbortController();
  let idleHandle: unknown;
  let idleRunning = false;
  let totalHandle: unknown;
  let totalRunning = false;
  let released = false;
  let timedOut = false;
  let callerAborted = false;

  function startIdleTimer(): void {
    idleHandle = setTimer(onIdleTimeout, limits.idleMs);
    idleRunning = true;
  }

  function stopIdleTimer(): void {
    if (!idleRunning) {
      return;
    }
    clearTimer(idleHandle);
    idleRunning = false;
  }

  function stopTotalTimer(): void {
    if (!totalRunning) {
      return;
    }
    clearTimer(totalHandle);
    totalRunning = false;
  }

  function release(): void {
    released = true;
    stopIdleTimer();
    stopTotalTimer();
    callerSignal?.removeEventListener("abort", onCallerAbort);
  }

  function onIdleTimeout(): void {
    // The timer that fired must not be cleared again, the other one is cleared by release().
    idleRunning = false;
    abortWithTimeout();
  }

  function onTotalTimeout(): void {
    totalRunning = false;
    abortWithTimeout();
  }

  function abortWithTimeout(): void {
    timedOut = true;
    release();
    controller.abort(new DOMException("Request timed out", TIMEOUT_ERROR_NAME));
  }

  function onCallerAbort(): void {
    callerAborted = true;
    release();
    controller.abort(callerSignal?.reason);
  }

  if (callerSignal?.aborted === true) {
    onCallerAbort();
  } else {
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    startIdleTimer();
    totalHandle = setTimer(onTotalTimeout, limits.totalMs);
    totalRunning = true;
  }

  return {
    signal: controller.signal,
    reset() {
      if (released) {
        return;
      }
      stopIdleTimer();
      startIdleTimer();
    },
    pause() {
      stopIdleTimer();
    },
    get timedOut() {
      return timedOut;
    },
    get callerAborted() {
      return callerAborted;
    },
    dispose: release,
  };
}
