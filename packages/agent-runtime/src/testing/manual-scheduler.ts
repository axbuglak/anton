import type { Scheduler } from "../tool-execution/contracts.js";

interface ScheduledTimer {
  readonly callback: () => void;
  readonly dueAtMs: number;
  cancelled: boolean;
  fired: boolean;
}

/** A scheduler driven by the test: nothing fires until `advance` or `fire` is called. */
export interface ManualScheduler {
  readonly schedule: Scheduler;
  /** Moves virtual time forward and fires every timer that became due, in due order. */
  advance(ms: number): void;
  /** Fires every pending timer now, whatever its delay. */
  fire(): void;
  /** Timers scheduled and not yet fired or cancelled. */
  pendingCount(): number;
  /** Delays passed to `schedule`, in call order. */
  readonly scheduledDelays: readonly number[];
  /** How many times a returned cancel function was called. */
  cancelCalls(): number;
}

export function createManualScheduler(): ManualScheduler {
  const timers: ScheduledTimer[] = [];
  const scheduledDelays: number[] = [];
  let nowMs = 0;
  let cancelCallCount = 0;

  const isPending = (timer: ScheduledTimer): boolean => !timer.cancelled && !timer.fired;

  const fireTimer = (timer: ScheduledTimer): void => {
    if (!isPending(timer)) return;
    timer.fired = true;
    timer.callback();
  };

  return {
    schedule: (callback, delayMs) => {
      const timer: ScheduledTimer = {
        callback,
        dueAtMs: nowMs + delayMs,
        cancelled: false,
        fired: false,
      };
      timers.push(timer);
      scheduledDelays.push(delayMs);
      return () => {
        cancelCallCount += 1;
        timer.cancelled = true;
      };
    },
    advance: (ms) => {
      nowMs += ms;
      const due = timers.filter((timer) => isPending(timer) && timer.dueAtMs <= nowMs);
      for (const timer of due.sort((a, b) => a.dueAtMs - b.dueAtMs)) fireTimer(timer);
    },
    fire: () => {
      for (const timer of timers.filter(isPending)) fireTimer(timer);
    },
    pendingCount: () => timers.filter(isPending).length,
    scheduledDelays,
    cancelCalls: () => cancelCallCount,
  };
}
