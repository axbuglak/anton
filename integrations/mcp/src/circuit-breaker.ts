export type CircuitState = "closed" | "open" | "half_open";

/** Opaque: the epoch the call was admitted in. */
export type CircuitTicket = number;

export interface CircuitBreaker {
  /**
   * Asks to make one call. `false` means fail fast without touching the server. In `half_open`
   * exactly one caller gets `true` (the probe) until it reports back.
   */
  tryAcquire(): CircuitTicket | undefined;
  /**
   * The call reached a working server (a tool-level error counts: the server answered). A ticket
   * from an earlier epoch (taken before the circuit last changed state) is ignored, so a late
   * result can neither close nor reopen it.
   */
  recordSuccess(ticket: CircuitTicket): void;
  /** The call timed out, the connection broke or the answer was malformed. */
  recordFailure(ticket: CircuitTicket): void;
  state(): CircuitState;
}

export interface CircuitBreakerOptions {
  /** Consecutive failures that open the circuit. */
  readonly failureThreshold: number;
  /** How long the circuit stays open before one probe is allowed. */
  readonly openMs: number;
  /** Injected so tests never sleep. */
  readonly now: () => number;
}

/**
 * A small closed / open / half-open state machine, one per MCP server (ADR-0046). It lives in the
 * manager so the pipeline needs no knowledge of it. Pure: no timers, no I/O; time comes from
 * `now`, and an open circuit becomes half-open lazily on the next `tryAcquire` after `openMs`.
 */
export function createCircuitBreaker(options: CircuitBreakerOptions): CircuitBreaker {
  const { failureThreshold, openMs, now } = options;
  if (!Number.isInteger(failureThreshold) || failureThreshold < 1 || !(openMs > 0)) {
    throw new RangeError("invalid circuit breaker options");
  }
  let state: CircuitState = "closed";
  let failures = 0;
  let openedAt = 0;
  let probeInFlight = false;
  // Bumped on every state change. A call carries the epoch it started in.
  let epoch = 0;

  function open(): void {
    state = "open";
    epoch += 1;
    openedAt = now();
    probeInFlight = false;
  }

  return {
    tryAcquire() {
      if (state === "closed") return epoch;
      if (state === "open") {
        const elapsed = now() - openedAt;
        // The clock went backwards: re-anchor, so a step back can delay the probe by at most one
        // window instead of keeping the circuit open until the old time is reached again.
        if (elapsed < 0) openedAt = now();
        if (elapsed < openMs) return undefined;
        state = "half_open";
        epoch += 1;
        probeInFlight = false;
      }
      if (probeInFlight) return undefined;
      probeInFlight = true;
      return epoch;
    },

    recordSuccess(ticket) {
      if (ticket !== epoch) return;
      if (state !== "closed") epoch += 1;
      state = "closed";
      failures = 0;
      probeInFlight = false;
    },

    recordFailure(ticket) {
      if (ticket !== epoch) return;
      if (state === "half_open") {
        open();
        return;
      }
      failures += 1;
      if (failures >= failureThreshold) open();
    },

    state: () => state,
  };
}
