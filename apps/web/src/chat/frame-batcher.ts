/**
 * Schedules `callback` for the next frame and returns a function that cancels it.
 * The callback must not run synchronously inside the call.
 */
export type FrameScheduler = (callback: () => void) => () => void;

export interface FrameBatcher {
  /** Queues text. It reaches `flush` once per scheduled frame, joined in order. */
  push(text: string): void;
  /** Delivers any pending text now and cancels the scheduled frame. No-op when nothing is pending. */
  flushNow(): void;
  /** Drops pending text and the scheduled frame without delivering. */
  cancel(): void;
}

/** About one frame at 60 Hz, for environments without `requestAnimationFrame`. */
const FALLBACK_FRAME_MS = 16;

export const defaultFrameScheduler: FrameScheduler = (callback) => {
  if (typeof requestAnimationFrame === "function") {
    const handle = requestAnimationFrame(() => {
      callback();
    });
    return () => {
      cancelAnimationFrame(handle);
    };
  }
  const handle = setTimeout(callback, FALLBACK_FRAME_MS);
  return () => {
    clearTimeout(handle);
  };
};

/**
 * Collects streamed text so a burst of deltas costs one render per frame. Pending text lives
 * here, not in React state: state only ever sees whole batches.
 */
export function createFrameBatcher(
  flush: (text: string) => void,
  schedule: FrameScheduler,
): FrameBatcher {
  let pending = "";
  let cancelScheduledFrame: (() => void) | null = null;

  const deliver = (): void => {
    cancelScheduledFrame = null;
    if (pending === "") return;
    const text = pending;
    pending = "";
    flush(text);
  };

  return {
    push(text) {
      if (text === "") return;
      pending += text;
      cancelScheduledFrame ??= schedule(deliver);
    },
    flushNow() {
      cancelScheduledFrame?.();
      deliver();
    },
    cancel() {
      cancelScheduledFrame?.();
      cancelScheduledFrame = null;
      pending = "";
    },
  };
}
