import type { ScheduleTimeout } from "./chat-service.js";

/** The real timer. It is unref'd so a pending deadline never keeps the process alive. */
export const scheduleRealTimeout: ScheduleTimeout = (callback, delayMs) => {
  const timer = setTimeout(callback, delayMs);
  timer.unref();
  return () => {
    clearTimeout(timer);
  };
};
