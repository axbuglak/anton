import type { SseDeps } from "./types.js";

/** Three missed 15 s heartbeats. */
export const IDLE_TIMEOUT_MS = 45_000;

export interface IdleTimer {
  /** Starts (or restarts) the countdown. */
  arm(): void;
  clear(): void;
}

/** Uses the injected timers, never the global ones, so tests control the clock. */
export function createIdleTimer(deps: SseDeps, onIdle: () => void): IdleTimer {
  let handle: unknown;
  let armed = false;

  function clear(): void {
    if (armed) {
      deps.clearTimer(handle);
      armed = false;
    }
  }

  function arm(): void {
    clear();
    armed = true;
    handle = deps.setTimer(() => {
      armed = false;
      onIdle();
    }, IDLE_TIMEOUT_MS);
  }

  return { arm, clear };
}
