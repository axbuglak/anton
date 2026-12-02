/** Returns the cancel function. Injected so tests can tick by hand. */
export type IntervalScheduler = (tick: () => void, milliseconds: number) => () => void;

export function createIntervalScheduler(): IntervalScheduler {
  return (tick, milliseconds) => {
    const timer = setInterval(tick, milliseconds);
    // A heartbeat must never be the thing that keeps the process alive.
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  };
}
