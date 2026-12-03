import type { Scheduler } from "./contracts.js";

/** The production scheduler: `setTimeout` that never keeps the process alive. */
export function createRealScheduler(): Scheduler {
  return (callback, delayMs) => {
    const timer = setTimeout(callback, delayMs);
    timer.unref();
    return () => {
      clearTimeout(timer);
    };
  };
}
