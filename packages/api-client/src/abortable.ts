/**
 * Rejects with a value that is not necessarily an Error: the reason of an aborted signal is
 * whatever the caller passed to `abort()`, and it must reach them unchanged.
 */
export function rejectWith(reject: (reason: unknown) => void, reason: unknown): void {
  reject(reason);
}

export function rejectWithReason(reject: (reason: unknown) => void, signal: AbortSignal): void {
  rejectWith(reject, signal.reason);
}

/**
 * Settles with the operation, or rejects with the signal's reason as soon as it aborts. This
 * keeps the reader responsive even when a fetch or stream implementation ignores its signal.
 * The listener is removed when the call settles, so a long stream does not accumulate them.
 */
export function abortable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      rejectWithReason(reject, signal);
      return;
    }
    const onAbort = (): void => {
      rejectWithReason(reject, signal);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const finish = (): void => {
      signal.removeEventListener("abort", onAbort);
    };
    let pending: Promise<T>;
    try {
      pending = operation();
    } catch (error) {
      finish();
      rejectWith(reject, error);
      return;
    }
    void pending.then(
      (value) => {
        finish();
        resolve(value);
      },
      (error: unknown) => {
        finish();
        rejectWith(reject, error);
      },
    );
  });
}
